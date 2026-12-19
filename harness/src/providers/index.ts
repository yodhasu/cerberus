import { anthropicAdapter } from './anthropic.ts'
import { geminiAdapter } from './gemini.ts'
import { openAiChatAdapter } from './openai-chat.ts'
import { openAiResponsesAdapter } from './openai-responses.ts'
import {
  classifyHttpError,
  ProviderError,
  sanitizeMessagesForProvider,
  type ProviderAdapter,
  type ProviderKind,
  type ProviderRequest,
  type StreamEvent,
} from './types.ts'

const ADAPTERS: Record<ProviderKind, ProviderAdapter> = {
  'openai-responses': openAiResponsesAdapter,
  'openai-chat': openAiChatAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
}

export function getAdapter(kind: ProviderKind): ProviderAdapter {
  return ADAPTERS[kind] ?? openAiChatAdapter
}

export function defaultBaseUrlFor(kind: ProviderKind): string {
  switch (kind) {
    case 'openai-responses':
    case 'openai-chat':
      return 'https://api.openai.com/v1'
    case 'anthropic':
      return 'https://api.anthropic.com'
    case 'gemini':
      return 'https://generativelanguage.googleapis.com'
  }
}

export function resolveApiKeyForProvider(kind: ProviderKind): string | undefined {
  if (process.env.LLM_API_KEY?.trim()) return process.env.LLM_API_KEY.trim()
  switch (kind) {
    case 'anthropic':
      return process.env.ANTHROPIC_API_KEY?.trim()
    case 'gemini':
      return process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim()
    case 'openai-responses':
    case 'openai-chat':
      return process.env.OPENAI_API_KEY?.trim()
  }
}

function sanitizeSurrogates(str: string): string {
  // Node 20+ has String.prototype.toWellFormed; fallback regex guards older runtimes
  if (typeof (str as unknown as { toWellFormed?: () => string }).toWellFormed === 'function') {
    return (str as unknown as { toWellFormed: () => string }).toWellFormed()
  }
  return str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

function sanitizeJsonValue(val: unknown): unknown {
  if (typeof val === 'string') return sanitizeSurrogates(val)
  if (Array.isArray(val)) return val.map(sanitizeJsonValue)
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) out[sanitizeSurrogates(k)] = sanitizeJsonValue(v)
    }
    return out
  }
  return val
}

export async function* streamProvider(
  kind: ProviderKind,
  req: ProviderRequest,
  signal: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const adapter = getAdapter(kind)
  const sanitized: ProviderRequest = {
    ...req,
    messages: sanitizeMessagesForProvider(req.messages, kind),
  }
  const built = adapter.buildRequest(sanitized)

  let res: Response
  try {
    res = await fetch(built.url, {
      method: built.method,
      headers: built.headers,
      body: JSON.stringify(sanitizeJsonValue(built.body)),
      signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    })
  } catch (e) {
    if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw new ProviderError('Request aborted', { kind: 'aborted', provider: kind, retryable: false, cause: e })
    }
    throw new ProviderError(`Network error calling ${kind}: ${e instanceof Error ? e.message : String(e)}`, {
      kind: 'network_error',
      provider: kind,
      retryable: true,
      cause: e,
    })
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    throw classifyHttpError(kind, res.status, bodyText, res.headers)
  }

  for await (const ev of adapter.parseStream(res, signal)) {
    yield ev
  }
}
