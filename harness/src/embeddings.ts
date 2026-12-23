import type { EmbeddingConfig } from './relay-config.ts'
import { resolveEmbeddingApiKey } from './relay-config.ts'

export type EmbeddingTask = 'search result' | 'question answering' | 'fact checking' | 'code retrieval'

export type EmbeddingResult = {
  vector: number[]
  model: string
  dimensions: number
  latencyMs: number
}

export type EmbeddingTestResult = {
  ok: boolean
  provider: string
  model: string
  dimensions?: number
  latencyMs: number
  error?: string
}

const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com'
const EMBED_TIMEOUT_MS = 20_000
const MAX_CONCURRENT_EMBEDS = 2
const MAX_RETRY_ATTEMPTS = 3

// Simple in-process concurrency + interval gate so backfills never burst 429s.
let activeEmbeds = 0
let lastEmbedStartMs = 0
const waitQueue: Array<() => void> = []

async function withEmbedRateLimit<T>(minIntervalMs: number, fn: () => Promise<T>): Promise<T> {
  while (activeEmbeds >= MAX_CONCURRENT_EMBEDS) {
    await new Promise<void>((resolve) => waitQueue.push(resolve))
  }
  activeEmbeds++
  try {
    if (minIntervalMs > 0) {
      const wait = lastEmbedStartMs + minIntervalMs - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    }
    lastEmbedStartMs = Date.now()
    return await fn()
  } finally {
    activeEmbeds--
    const next = waitQueue.shift()
    if (next) next()
  }
}

async function fetchWithBackoff(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  let lastErr: Error | undefined
  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: signal ?? AbortSignal.timeout(EMBED_TIMEOUT_MS),
      })
      if ((res.status === 429 || res.status === 503 || res.status === 500) && attempt < MAX_RETRY_ATTEMPTS) {
        const retryAfter = Number(res.headers.get('retry-after') || '0')
        const delayMs = retryAfter > 0 ? Math.min(retryAfter * 1000, 15_000) : Math.min(800 * Math.pow(2, attempt), 8_000)
        await new Promise((r) => setTimeout(r, delayMs))
        continue
      }
      return res
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e))
      if (signal?.aborted || attempt >= MAX_RETRY_ATTEMPTS) throw lastErr
      await new Promise((r) => setTimeout(r, Math.min(600 * Math.pow(2, attempt), 6_000)))
    }
  }
  throw lastErr ?? new Error('Embedding request failed')
}

/** L2-normalizes a vector in place / returns a unit-length copy. */
export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) sumSq += vec[i]! * vec[i]!
  const norm = Math.sqrt(sumSq)
  if (!norm || !Number.isFinite(norm)) return vec
  return vec.map((v) => v / norm)
}

/** Cosine similarity (equals dot product for unit-normalized vectors). */
export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  if (!n) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i++) {
    const x = a[i]!
    const y = b[i]!
    dot += x * y
    na += x * x
    nb += y * y
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom > 0 ? dot / denom : 0
}

function isGeminiEmbedding2(model: string): boolean {
  return /gemini-embedding-2/i.test(model)
}

function formatGemini2Query(text: string, task: EmbeddingTask = 'search result'): string {
  return `task: ${task} | query: ${text}`
}

function formatGemini2Document(text: string, title?: string): string {
  return title?.trim() ? `title: ${title.trim()} | text: ${text}` : `title: none | text: ${text}`
}

function mapGemini1TaskType(role: 'query' | 'document', task?: EmbeddingTask): string {
  if (role === 'document') return 'RETRIEVAL_DOCUMENT'
  if (task === 'question answering') return 'QUESTION_ANSWERING'
  if (task === 'fact checking') return 'FACT_VERIFICATION'
  if (task === 'code retrieval') return 'CODE_RETRIEVAL_QUERY'
  return 'RETRIEVAL_QUERY'
}

/**
 * Generates a single embedding vector using the configured embedding provider.
 * Follows Gemini Embedding 2 semantics:
 * - Embeds one logical unit per call (never batches multiple items into one content list)
 * - Uses `task: ... | query: ...` and `title: ... | text: ...` prompt formatting for gemini-embedding-2
 * - Uses `outputDimensionality` (768 / 1536 / 3072) and normalizes gemini-embedding-001 < 3072d
 */
export async function embedText(
  cfg: EmbeddingConfig,
  input: {
    text: string
    role: 'query' | 'document'
    title?: string
    task?: EmbeddingTask
    apiKeyOverride?: string
    minIntervalMs?: number
    signal?: AbortSignal
  },
): Promise<EmbeddingResult> {
  return withEmbedRateLimit(input.minIntervalMs ?? 0, async () => {
  const apiKey = input.apiKeyOverride?.trim() || resolveEmbeddingApiKey(cfg)
  if (!apiKey) {
    throw new Error(`No API key configured for embedding provider (${cfg.provider}).`)
  }
  const model = (cfg.model || 'gemini-embedding-2').trim().replace(/^models\//, '')
  const dims = cfg.dimensions || 1536
  const startedAt = Date.now()

  if (cfg.provider === 'gemini') {
    const base = (cfg.baseUrl || DEFAULT_GEMINI_BASE).trim().replace(/\/+$/, '')
    const url = `${base}/v1beta/models/${encodeURIComponent(model)}:embedContent`
    const isV2 = isGeminiEmbedding2(model)
    const contentText = isV2
      ? input.role === 'query'
        ? formatGemini2Query(input.text, input.task ?? 'search result')
        : formatGemini2Document(input.text, input.title)
      : input.text

    const payload: Record<string, unknown> = {
      model: `models/${model}`,
      content: { parts: [{ text: contentText }] },
      outputDimensionality: dims,
      ...(!isV2
        ? {
            taskType: mapGemini1TaskType(input.role, input.task),
            ...(input.role === 'document' && input.title?.trim() ? { title: input.title.trim() } : {}),
          }
        : {}),
    }

    const res = await fetchWithBackoff(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      },
      input.signal,
    )
    if (!res.ok) {
      const errText = (await res.text().catch(() => '')).slice(0, 300)
      throw new Error(`Gemini embedding HTTP ${res.status}: ${errText}`)
    }
    const data = (await res.json()) as { embedding?: { values?: number[] } }
    const raw = data.embedding?.values
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('Gemini embedding response contained no vector values.')
    }
    // gemini-embedding-2 API-requested MRL dimensions are already unit-normalized;
    // gemini-embedding-001 < 3072 requires manual L2 normalization.
    const vector = !isV2 && raw.length < 3072 ? l2Normalize(raw) : raw
    return {
      vector,
      model,
      dimensions: vector.length,
      latencyMs: Date.now() - startedAt,
    }
  }

  // OpenAI-compatible /embeddings fallback
  const base = (cfg.baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '')
  const url = `${base}/embeddings`
  const res = await fetchWithBackoff(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, input: input.text, dimensions: dims }),
    },
    input.signal,
  )
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 300)
    throw new Error(`Embedding HTTP ${res.status}: ${errText}`)
  }
  const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> }
  const raw = data.data?.[0]?.embedding
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Embedding response contained no vector values.')
  }
  return {
    vector: raw,
    model,
    dimensions: raw.length,
    latencyMs: Date.now() - startedAt,
  }
  })
}

export function embedQuery(
  cfg: EmbeddingConfig,
  query: string,
  task: EmbeddingTask = 'search result',
  signal?: AbortSignal,
): Promise<EmbeddingResult> {
  return embedText(cfg, { text: query, role: 'query', task, signal })
}

export function embedDocument(
  cfg: EmbeddingConfig,
  text: string,
  title?: string,
  signal?: AbortSignal,
): Promise<EmbeddingResult> {
  return embedText(cfg, { text, role: 'document', title, signal })
}

/** Verifies the configured embedding model & API key with a minimal probe. */
export async function testEmbeddingConnection(
  cfg: EmbeddingConfig,
  apiKeyOverride?: string,
): Promise<EmbeddingTestResult> {
  const startedAt = Date.now()
  try {
    const res = await embedText(cfg, {
      text: 'Cerberus RAG-ontology embedding connectivity probe',
      role: 'query',
      task: 'search result',
      apiKeyOverride,
    })
    return {
      ok: true,
      provider: cfg.provider,
      model: res.model,
      dimensions: res.dimensions,
      latencyMs: res.latencyMs,
    }
  } catch (e) {
    return {
      ok: false,
      provider: cfg.provider,
      model: cfg.model || 'gemini-embedding-2',
      latencyMs: Date.now() - startedAt,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}
