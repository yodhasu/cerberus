import { query } from '@anthropic-ai/claude-agent-sdk'
import { mkdir } from 'node:fs/promises'
import { resolveClaudeExecutable } from './claude-auth.ts'
import { MODEL_CATALOG } from './providers/catalog.ts'
import { defaultBaseUrlFor, resolveApiKeyForProvider } from './providers/index.ts'
import type { ProviderKind } from './providers/types.ts'

export type DetectedModel = {
  id: string
  displayName: string
  description?: string
  provider: string
}

export type ProviderCredits = {
  available: boolean
  provider: string
  remainingUsd?: number
  usedUsd?: number
  limitUsd?: number
  note?: string
}

const LIST_TIMEOUT_MS = 15_000
const ANTHROPIC_VERSION = '2023-06-01'

type ModelRow = { id?: unknown; name?: unknown; display_name?: unknown; supportedGenerationMethods?: unknown }

/**
 * Queries the provider's /models endpoint with the active API key (ported from waifufy-code/link/src/harness/providers/models.ts).
 */
const EMBEDDING_CATALOG_FALLBACK: Record<string, DetectedModel[]> = {
  gemini: [
    { id: 'gemini-embedding-2', displayName: 'Gemini Embedding 2 (Multimodal)', description: 'Unified text/multimodal embedding (768/1536/3072d)', provider: 'gemini' },
    { id: 'gemini-embedding-001', displayName: 'Gemini Embedding 001 (Text)', description: 'Text-only embedding model', provider: 'gemini' },
  ],
  'openai-chat': [
    { id: 'text-embedding-3-small', displayName: 'text-embedding-3-small', provider: 'openai-chat' },
    { id: 'text-embedding-3-large', displayName: 'text-embedding-3-large', provider: 'openai-chat' },
  ],
}

export async function detectApiModels(opts: {
  provider: ProviderKind
  baseUrl?: string
  apiKey?: string
  kind?: 'chat' | 'embedding'
}): Promise<{ ok: boolean; models: DetectedModel[]; source: 'live' | 'catalog'; error?: string }> {
  const kind = opts.kind ?? 'chat'
  const fallbackList = () =>
    kind === 'embedding'
      ? (EMBEDDING_CATALOG_FALLBACK[opts.provider] ?? EMBEDDING_CATALOG_FALLBACK['openai-chat']!)
      : MODEL_CATALOG.filter((m) => m.provider === opts.provider).map((m) => ({
          id: m.id,
          displayName: m.displayName,
          description: m.description,
          provider: opts.provider,
        }))

  const apiKey = opts.apiKey || resolveApiKeyForProvider(opts.provider)
  if (!apiKey) {
    return { ok: false, models: fallbackList(), source: 'catalog', error: `No API key configured for ${opts.provider}.` }
  }

  const base = (opts.baseUrl || defaultBaseUrlFor(opts.provider)).trim().replace(/\/+$/, '')
  const [url, headers]: [string, Record<string, string>] =
    opts.provider === 'anthropic'
      ? [`${base}/v1/models?limit=1000`, { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }]
      : opts.provider === 'gemini'
        ? [`${base}/v1beta/models?pageSize=1000`, { 'x-goog-api-key': apiKey }]
        : [`${base}/models`, { Authorization: `Bearer ${apiKey}` }]

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })
    if (!res.ok) {
      const txt = (await res.text().catch(() => '')).slice(0, 200)
      throw new Error(`${opts.provider} HTTP ${res.status}: ${txt}`)
    }
    const body = (await res.json()) as { data?: ModelRow[]; models?: ModelRow[] }
    const rows: DetectedModel[] =
      opts.provider === 'gemini'
        ? (body.models ?? [])
            .filter((m) => {
              const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : []
              if (kind === 'embedding') return methods.includes('embedContent') || /embedding/i.test(String(m.name ?? ''))
              return !methods.length || methods.includes('generateContent')
            })
            .map((m) => {
              const id = String(m.name ?? '').replace(/^models\//, '')
              return { id, displayName: String(m.display_name || id), provider: opts.provider }
            })
        : (body.data ?? [])
            .filter((m) => typeof m.id === 'string' && m.id.trim())
            .filter((m) => (kind === 'embedding' ? /embed/i.test(String(m.id)) : true))
            .map((m) => ({
              id: String(m.id),
              displayName: typeof m.display_name === 'string' && m.display_name ? m.display_name : String(m.id),
              provider: opts.provider,
            }))

    const dedup = new Map<string, DetectedModel>()
    for (const r of rows) {
      if (r.id && !dedup.has(r.id)) dedup.set(r.id, r)
    }
    const models = [...dedup.values()].sort((a, b) => a.id.localeCompare(b.id))
    return { ok: true, models: models.length ? models : fallbackList(), source: models.length ? 'live' : 'catalog' }
  } catch (e) {
    return {
      ok: false,
      models: fallbackList(),
      source: 'catalog',
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

let cachedClaudeModels: DetectedModel[] | null = null

/**
 * Probes Claude Agent SDK's initializationResult().models so the dropdown lists every model
 * available to the logged-in Claude subscription (same mechanism as waifufy-code/link/src/session.ts).
 */
export async function detectClaudeSdkModels(
  claudeCwd: string,
  forceRefresh = false,
): Promise<{ ok: boolean; models: DetectedModel[]; source: 'live' | 'catalog'; error?: string }> {
  if (cachedClaudeModels && !forceRefresh) {
    return { ok: true, models: cachedClaudeModels, source: 'live' }
  }

  const fallback = MODEL_CATALOG.filter((m) => m.provider === 'anthropic').map((m) => ({
    id: m.id,
    displayName: m.displayName,
    description: m.description,
    provider: 'claude-code',
  }))

  await mkdir(claudeCwd, { recursive: true })
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 12_000)

  try {
    // Async generator that stays open only until initializationResult() resolves, then closes cleanly.
    async function* emptyPrompt() {
      await new Promise<void>((resolve) => {
        ac.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      if (false) yield { type: 'user', message: { role: 'user', content: '' } } as never
    }

    const q = query({
      prompt: emptyPrompt(),
      options: {
        cwd: claudeCwd,
        pathToClaudeCodeExecutable: resolveClaudeExecutable(),
        disallowedTools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        abortController: ac,
      },
    })

    const init = await q.initializationResult()
    ac.abort()

    const models: DetectedModel[] = (init.models ?? []).map((m) => ({
      id: m.value,
      displayName: m.displayName || m.value,
      description: m.description,
      provider: 'claude-code',
    }))

    if (models.length) {
      cachedClaudeModels = models
      return { ok: true, models, source: 'live' }
    }
    return { ok: false, models: fallback, source: 'catalog', error: 'Claude SDK returned no models.' }
  } catch (e) {
    ac.abort()
    return {
      ok: false,
      models: fallback,
      source: 'catalog',
      error: e instanceof Error ? e.message : String(e),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Probes remaining API credits for providers that expose a balance endpoint (OpenRouter, DeepSeek).
 * Anthropic, OpenAI, and Gemini do not expose remaining account credit balances via API key.
 */
export async function probeProviderCredits(opts: {
  provider: ProviderKind
  baseUrl?: string
  apiKey?: string
}): Promise<ProviderCredits> {
  const apiKey = opts.apiKey || resolveApiKeyForProvider(opts.provider)
  const base = (opts.baseUrl || defaultBaseUrlFor(opts.provider)).trim().replace(/\/+$/, '')

  if (!apiKey) {
    return { available: false, provider: opts.provider, note: 'No API key configured' }
  }

  // OpenRouter credits endpoint
  if (/openrouter\.ai/i.test(base)) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/credits', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8_000),
      })
      if (res.ok) {
        const json = (await res.json()) as { data?: { total_credits?: number; total_usage?: number } }
        const total = json.data?.total_credits
        const used = json.data?.total_usage
        if (typeof total === 'number' && typeof used === 'number') {
          return {
            available: true,
            provider: 'openrouter',
            limitUsd: total,
            usedUsd: used,
            remainingUsd: Math.max(0, total - used),
          }
        }
      }
    } catch {
      // fall through
    }
  }

  // DeepSeek balance endpoint
  if (/api\.deepseek\.com/i.test(base)) {
    try {
      const res = await fetch('https://api.deepseek.com/user/balance', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8_000),
      })
      if (res.ok) {
        const json = (await res.json()) as { balance_infos?: Array<{ currency?: string; total_balance?: string }> }
        const usd = json.balance_infos?.find((b) => b.currency === 'USD') ?? json.balance_infos?.[0]
        if (usd?.total_balance) {
          return {
            available: true,
            provider: 'deepseek',
            remainingUsd: Number(usd.total_balance),
          }
        }
      }
    } catch {
      // fall through
    }
  }

  return {
    available: false,
    provider: opts.provider,
    note: 'Provider API does not expose credit balance',
  }
}
