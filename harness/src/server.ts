import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import { getClaudeAuthStatus, startClaudeLogin } from './claude-auth.ts'
import { runClaudeSdkTurn } from './claude-engine.ts'
import { buildWorkspaceSystemPrompt, runAgentTurn, type HarnessConfig } from './loop.ts'
import { McpHub } from './mcp-hub.ts'
import { detectApiModels, detectClaudeSdkModels, probeProviderCredits } from './models.ts'
import { WorkspaceClient, type PodHealth } from './pod-client.ts'
import { defaultBaseUrlFor, resolveApiKeyForProvider } from './providers/index.ts'
import type { ProviderKind } from './providers/types.ts'
import { createMinimalTools, ToolRegistry, type HarnessEvent, type SessionStats } from './tools.ts'
import { SharedTranscriptStore } from './transcript.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT_ENV = resolve(__dirname, '../../.env')
if (existsSync(ROOT_ENV) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(ROOT_ENV)
  } catch {
    // ignore
  }
}

const PORT = Number(process.env.HARNESS_PORT || 4100)
const HOST = process.env.HARNESS_HOST || '0.0.0.0'
const POD_URL = process.env.POD_URL || 'http://127.0.0.1:4101'
const POD_TOKEN = process.env.POD_TOKEN || 'dev-pod-token'
const HARNESS_DATA_DIR = resolve(process.env.HARNESS_DATA_DIR || './data/harness')
const HARNESS_INTERNAL_URL = process.env.HARNESS_INTERNAL_URL || `http://127.0.0.1:${PORT}`
const CLAUDE_CWD = join(HARNESS_DATA_DIR, 'claude-cwd')
const PUBLIC_DIR = resolve(__dirname, '../public')
const MAX_UPLOAD_BYTES = 150 * 1024 * 1024
const MCP_BRIDGE_TOKEN = randomBytes(24).toString('hex')

await mkdir(HARNESS_DATA_DIR, { recursive: true })
await mkdir(CLAUDE_CWD, { recursive: true })

const pod = new WorkspaceClient(POD_URL, POD_TOKEN)
const mcpHub = new McpHub(HARNESS_DATA_DIR)
const transcript = new SharedTranscriptStore(HARNESS_DATA_DIR)

type EngineMode = 'claude-code' | 'custom'

function freshStats(): SessionStats {
  return {
    tokensIn: 0,
    tokensOut: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheHitPct: 0,
    costUsd: 0,
    turns: 0,
    apiMs: 0,
    limits: {},
  }
}

let engine: EngineMode = process.env.HARNESS_ENGINE === 'custom' ? 'custom' : 'claude-code'
// Separate model selections so switching engines never sends e.g. deepseek-flash to Claude SDK
let claudeModel: string = process.env.CLAUDE_MODEL || ''
let config: HarnessConfig = {
  provider: (process.env.LLM_PROVIDER as ProviderKind) || 'anthropic',
  model: process.env.LLM_MODEL || 'claude-sonnet-4-5',
  baseUrl: process.env.LLM_BASE_URL || undefined,
  reasoningEffort: process.env.LLM_REASONING_EFFORT || 'medium',
  maxTurns: Number(process.env.HARNESS_MAX_TURNS || 25),
}

const STATE_FILE = join(HARNESS_DATA_DIR, 'active-session.json')
let sessionId: string = randomUUID()
if (existsSync(STATE_FILE)) {
  try {
    const saved = JSON.parse(await readFile(STATE_FILE, 'utf8')) as { sessionId?: string }
    if (saved.sessionId) sessionId = saved.sessionId
  } catch {
    // ignore
  }
}
await writeFile(STATE_FILE, JSON.stringify({ sessionId }), 'utf8')

const statsBySession = new Map<string, SessionStats>()
function getStats(sid: string): SessionStats {
  let s = statsBySession.get(sid)
  if (!s) {
    s = freshStats()
    statsBySession.set(sid, s)
  }
  return s
}

let activeAbort: AbortController | null = null
let running = false

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_UPLOAD_BYTES) throw Object.assign(new Error('Payload too large'), { status: 413 })
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function getPodHealthSafe(): Promise<PodHealth | null> {
  try {
    return await pod.health()
  } catch {
    return null
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = await readFile(join(PUBLIC_DIR, 'index.html'), 'utf8')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }

    // Internal MCP HTTP bridge for sandbox_run scripts executing inside the pod
    if (req.method === 'POST' && path === '/internal/mcp-bridge') {
      if (req.headers.authorization !== `Bearer ${MCP_BRIDGE_TOKEN}`) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized MCP bridge token' })
      }
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as {
        server?: string
        tool?: string
        args?: Record<string, unknown>
        timeout_ms?: number
      }
      if (!body.server || !body.tool) return sendJson(res, 400, { ok: false, error: 'server and tool are required' })
      const result = await mcpHub.callDirect({
        server: body.server,
        tool: body.tool,
        args: body.args ?? {},
        timeoutMs: body.timeout_ms,
      })
      return sendJson(res, result.ok ? 200 : 500, result)
    }

    if (req.method === 'GET' && path === '/api/status') {
      const [podHealth, claudeAuth, records, skills] = await Promise.all([
        getPodHealthSafe(),
        getClaudeAuthStatus(),
        transcript.read(sessionId),
        pod.skills().catch(() => []),
      ])
      const hasApiKey = Boolean(config.apiKey || resolveApiKeyForProvider(config.provider))
      return sendJson(res, 200, {
        ok: true,
        sessionId,
        engine,
        claudeModel,
        claudeAuth,
        stats: getStats(sessionId),
        harness: {
          provider: config.provider,
          model: config.model,
          baseUrl: config.baseUrl || defaultBaseUrlFor(config.provider),
          hasApiKey,
          running,
          recordCount: records.length,
          skillsCount: skills.length,
          mcpServers: mcpHub.listConfigured(),
        },
        pod: podHealth ? { connected: true, url: POD_URL, ...podHealth } : { connected: false, url: POD_URL },
      })
    }

    // Auto-detect available models for either Claude SDK or the active API provider
    if (req.method === 'GET' && path === '/api/models') {
      const targetEngine = (url.searchParams.get('engine') as EngineMode) || engine
      const forceRefresh = url.searchParams.get('refresh') === '1'
      if (targetEngine === 'claude-code') {
        const result = await detectClaudeSdkModels(CLAUDE_CWD, forceRefresh)
        return sendJson(res, 200, { ...result, engine: 'claude-code', activeModel: claudeModel })
      }
      const targetProvider = (url.searchParams.get('provider') as ProviderKind) || config.provider
      const targetBaseUrl = url.searchParams.get('baseUrl') || (targetProvider === config.provider ? config.baseUrl : undefined)
      const result = await detectApiModels({
        provider: targetProvider,
        baseUrl: targetBaseUrl,
        apiKey: targetProvider === config.provider ? config.apiKey : undefined,
      })
      return sendJson(res, 200, { ...result, engine: 'custom', provider: targetProvider, activeModel: config.model })
    }

    // Probe provider credit balance (OpenRouter / DeepSeek) + Claude plan limits
    if (req.method === 'GET' && path === '/api/credits') {
      const credits = await probeProviderCredits({
        provider: config.provider,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
      })
      return sendJson(res, 200, { ok: true, credits, limits: getStats(sessionId).limits })
    }

    if (req.method === 'GET' && path === '/api/session/history') {
      await transcript.syncFromClaude(sessionId, CLAUDE_CWD).catch(() => 0)
      const records = await transcript.read(sessionId)
      return sendJson(res, 200, { ok: true, sessionId, records, stats: getStats(sessionId) })
    }

    if (req.method === 'GET' && path === '/api/sessions') {
      const sessions = await transcript.listSessions()
      return sendJson(res, 200, { ok: true, activeSessionId: sessionId, sessions })
    }

    if (req.method === 'POST' && path === '/api/session/switch') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as { sessionId?: string }
      if (!body.sessionId || !/^[\w-]{4,80}$/.test(body.sessionId)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid sessionId' })
      }
      activeAbort?.abort()
      sessionId = body.sessionId
      await writeFile(STATE_FILE, JSON.stringify({ sessionId }), 'utf8')
      await transcript.syncFromClaude(sessionId, CLAUDE_CWD).catch(() => 0)
      const records = await transcript.read(sessionId)
      return sendJson(res, 200, { ok: true, sessionId, records, stats: getStats(sessionId) })
    }

    if (req.method === 'POST' && path === '/api/claude/login') {
      return sendJson(res, 200, startClaudeLogin())
    }

    if (req.method === 'POST' && path === '/api/config') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as Partial<HarnessConfig> & {
        engine?: EngineMode
        claudeModel?: string
      }
      if (body.engine === 'claude-code' || body.engine === 'custom') {
        engine = body.engine
      }
      if (typeof body.claudeModel === 'string') {
        claudeModel = body.claudeModel.trim()
      }
      if (body.provider) config.provider = body.provider
      if (typeof body.model === 'string' && body.model.trim()) {
        if (engine === 'claude-code' && body.claudeModel === undefined) {
          claudeModel = body.model.trim()
        } else {
          config.model = body.model.trim()
        }
      }
      if (typeof body.baseUrl === 'string') config.baseUrl = body.baseUrl.trim() || undefined
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) config.apiKey = body.apiKey.trim()
      if (typeof body.reasoningEffort === 'string') config.reasoningEffort = body.reasoningEffort
      return sendJson(res, 200, {
        ok: true,
        engine,
        claudeModel,
        provider: config.provider,
        model: config.model,
        baseUrl: config.baseUrl || defaultBaseUrlFor(config.provider),
        hasApiKey: Boolean(config.apiKey || resolveApiKeyForProvider(config.provider)),
      })
    }

    if (req.method === 'GET' && path === '/api/files/tree') {
      return sendJson(res, 200, await pod.tree(4))
    }

    if (req.method === 'POST' && path === '/api/files/read') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as Record<string, unknown>
      return sendJson(res, 200, await pod.readFile(body))
    }

    if (req.method === 'POST' && path === '/api/files/write') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as Record<string, unknown>
      return sendJson(res, 200, await pod.writeFile(body))
    }

    if (req.method === 'POST' && path === '/api/exec') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as Record<string, unknown>
      return sendJson(res, 200, await pod.exec(body))
    }

    if (req.method === 'POST' && path === '/api/workspace/upload-zip') {
      const subdir = url.searchParams.get('subdir') || '.'
      const buf = await readBody(req)
      return sendJson(res, 200, await pod.uploadZip(buf, subdir))
    }

    if (req.method === 'POST' && path === '/api/workspace/upload-file') {
      const relPath = url.searchParams.get('path') || ''
      if (!relPath) return sendJson(res, 400, { ok: false, error: 'Missing ?path= query param' })
      const buf = await readBody(req)
      return sendJson(res, 200, await pod.uploadFile(relPath, buf))
    }

    if (req.method === 'GET' && path === '/api/workspace/export') {
      const zipBuf = await pod.exportZip()
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="project-cerberus-workspace.zip"',
        'Content-Length': String(zipBuf.byteLength),
      })
      res.end(zipBuf)
      return
    }

    if (req.method === 'POST' && path === '/api/session/reset') {
      activeAbort?.abort()
      sessionId = randomUUID()
      await writeFile(STATE_FILE, JSON.stringify({ sessionId }), 'utf8')
      statsBySession.set(sessionId, freshStats())
      return sendJson(res, 200, { ok: true, sessionId, stats: getStats(sessionId) })
    }

    return sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${path}` })
  } catch (e) {
    const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : 500
    const msg = e instanceof Error ? e.message : String(e)
    sendJson(res, status, { ok: false, error: msg })
  }
})

const wss = new WebSocketServer({ server, path: '/ws' })

function broadcast(ev: HarnessEvent | Record<string, unknown>): void {
  const payload = JSON.stringify(ev)
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload)
  }
}

wss.on('connection', (ws: WebSocket) => {
  ws.send(JSON.stringify({ t: 'hello', running, sessionId, engine, stats: getStats(sessionId) }))

  ws.on('message', async (raw) => {
    let msg: { t?: string; text?: string }
    try {
      msg = JSON.parse(raw.toString('utf8')) as { t?: string; text?: string }
    } catch {
      return
    }

    if (msg.t === 'abort') {
      activeAbort?.abort()
      return
    }

    if (msg.t === 'reset') {
      activeAbort?.abort()
      sessionId = randomUUID()
      await writeFile(STATE_FILE, JSON.stringify({ sessionId }), 'utf8')
      statsBySession.set(sessionId, freshStats())
      broadcast({ t: 'stats', stats: getStats(sessionId) })
      broadcast({ t: 'status', message: `New session started (${sessionId.slice(0, 8)}).` })
      return
    }

    if (msg.t === 'chat' && typeof msg.text === 'string' && msg.text.trim()) {
      if (running) {
        ws.send(JSON.stringify({ t: 'status', message: 'Agent is already running a turn. Stop it first.' }))
        return
      }
      const health = await getPodHealthSafe()
      if (!health) {
        ws.send(
          JSON.stringify({
            t: 'turn_done',
            ok: false,
            error: `Cannot reach workspace pod at ${POD_URL}. Make sure pod-agent is running.`,
            turns: 0,
            costUsd: 0,
          }),
        )
        return
      }

      running = true
      activeAbort = new AbortController()
      const userText = msg.text.trim()
      const skills = await pod.skills().catch(() => [])
      const system = buildWorkspaceSystemPrompt(health.platform, health.isolationMode, skills)
      const getMcpBridge = () => ({ url: `${HARNESS_INTERNAL_URL}/internal/mcp-bridge`, token: MCP_BRIDGE_TOKEN })
      const stats = getStats(sessionId)

      try {
        if (engine === 'claude-code') {
          await transcript.syncToClaude(sessionId, CLAUDE_CWD)
          await runClaudeSdkTurn({
            sessionId,
            claudeCwd: CLAUDE_CWD,
            prompt: userText,
            model: claudeModel || undefined,
            systemPrompt: system.full,
            pod,
            mcpHub,
            skills,
            stats,
            getMcpBridge,
            signal: activeAbort.signal,
            emit: (ev) => broadcast(ev),
          })
          await transcript.syncFromClaude(sessionId, CLAUDE_CWD)
        } else {
          await transcript.syncFromClaude(sessionId, CLAUDE_CWD)
          await transcript.append(sessionId, [{ type: 'user', uuid: randomUUID(), ts: Date.now(), text: userText }])
          const records = await transcript.read(sessionId)
          const canonical = transcript.toCanonicalMessages(records, config.provider)

          const registry = new ToolRegistry(
            createMinimalTools(health.platform, {
              mcpHub,
              getSkills: () => skills,
              getMcpBridge,
            }),
          )

          await runAgentTurn({
            config,
            system,
            messages: canonical,
            registry,
            pod,
            stats,
            signal: activeAbort.signal,
            emit: (ev) => broadcast(ev),
            onRecord: (rec) => transcript.append(sessionId, [rec]),
          })
        }
      } finally {
        running = false
        activeAbort = null
      }
    }
  })
})

server.listen(PORT, HOST, () => {
  console.log(`[harness] listening=http://${HOST}:${PORT} pod=${POD_URL} engine=${engine} session=${sessionId.slice(0, 8)}`)
})
