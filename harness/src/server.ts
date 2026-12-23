import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { WebSocket, WebSocketServer } from 'ws'
import { BrainCapabilityRegistry } from './capabilities.ts'
import { getClaudeAuthStatus, startClaudeLogin } from './claude-auth.ts'
import { ensureClaudeUpdated, resolveInitialClaudePath } from './claude-updater.ts'
import {
  formatClaudeInstructionsBlock,
  loadClaudeInstructions,
  mergeSkillsWithClaudeCatalog,
} from './claude-catalog.ts'
import { runClaudeSdkTurn } from './claude-engine.ts'
import { discoverClaudePlugins } from './claude-plugins.ts'
import { ClaudeStandbyPool } from './claude-pool.ts'
import { buildWorkspaceSystemPrompt, runAgentTurn, type HarnessConfig } from './loop.ts'
import { McpHub, type McpServerConfig } from './mcp-hub.ts'
import { detectApiModels, detectClaudeSdkModels, probeProviderCredits } from './models.ts'
import { testEmbeddingConnection } from './embeddings.ts'
import { HistoryGraphStore } from './history-graph.ts'
import { scoreCerberusTurn, toYaml, TrajectoryScorerStore } from './trajectory-scorer.ts'
import { WorkspaceClient, type PodHealth } from './pod-client.ts'
import { generateProtocolWithModel, ProtocolStore, type ProtocolDef } from './protocols.ts'
import { defaultBaseUrlFor, resolveApiKeyForProvider } from './providers/index.ts'
import type { ProviderKind } from './providers/types.ts'
import {
  buildTierSystemPrompt,
  createDefaultRelayConfig,
  ensureOutputPersonaFile,
  loadPersistedRelaySettings,
  maskApiKey,
  readOutputPersona,
  resolveEmbeddingApiKey,
  resolveUnitApiKey,
  savePersistedRelaySettings,
  writeOutputPersona,
  type RelayUnitId,
} from './relay-config.ts'
import { RelayLogStore } from './relay-log.ts'
import { runRelayTurn } from './relay-loop.ts'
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
const MAX_UPLOAD_BYTES = Math.max(50, Number(process.env.MAX_UPLOAD_MB || 512)) * 1024 * 1024
const MCP_BRIDGE_TOKEN = randomBytes(24).toString('hex')

await mkdir(HARNESS_DATA_DIR, { recursive: true })
await mkdir(CLAUDE_CWD, { recursive: true })
resolveInitialClaudePath(HARNESS_DATA_DIR)

const pod = new WorkspaceClient(POD_URL, POD_TOKEN)
const mcpHub = new McpHub(HARNESS_DATA_DIR)
const capabilityRegistry = new BrainCapabilityRegistry()
const transcript = new SharedTranscriptStore(HARNESS_DATA_DIR)
const relayConfig = createDefaultRelayConfig(HARNESS_DATA_DIR)
const relayLog = new RelayLogStore(HARNESS_DATA_DIR)
const historyGraph = new HistoryGraphStore(HARNESS_DATA_DIR)
const trajectoryScorer = new TrajectoryScorerStore(HARNESS_DATA_DIR)
const protocolStore = new ProtocolStore(HARNESS_DATA_DIR)
let latestClaudeLimits: SessionStats['limits'] = {}

const claudePool = new ClaudeStandbyPool(
  CLAUDE_CWD,
  (tier, statuses) => {
    const connectedShared = new Set(
      mcpHub
        .listConfigured()
        .filter((s) => s.status === 'connected')
        .map((s) => s.name.toLowerCase()),
    )
    capabilityRegistry.updateFromClaudeSdk(tier, statuses, connectedShared)
  },
  (limits) => {
    latestClaudeLimits = { ...latestClaudeLimits, ...limits }
    const active = statsBySession.get(sessionId)
    if (active) {
      active.limits = { ...active.limits, ...latestClaudeLimits }
      broadcast({ t: 'stats', stats: active })
      void saveStats(sessionId)
    }
  },
)
await ensureOutputPersonaFile(relayConfig.personaFile)
const persistedRelay = await loadPersistedRelaySettings(HARNESS_DATA_DIR, relayConfig)

type EngineMode = 'claude-code' | 'custom' | 'relay'

function freshStats(): SessionStats {
  return {
    tokensIn: 0,
    tokensOut: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheHitPct: 0,
    costUsd: 0,
    apiCostUsd: 0,
    claudeSubCostUsd: 0,
    turns: 0,
    apiMs: 0,
    limits: { ...latestClaudeLimits },
  }
}

let engine: EngineMode =
  process.env.HARNESS_ENGINE === 'custom'
    ? 'custom'
    : process.env.HARNESS_ENGINE === 'relay'
      ? 'relay'
      : persistedRelay.engine ?? 'claude-code'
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

const STATS_DIR = join(HARNESS_DATA_DIR, 'stats')
await mkdir(STATS_DIR, { recursive: true })
const statsBySession = new Map<string, SessionStats>()

function statsFilePath(sid: string): string {
  return join(STATS_DIR, `${sid}.json`)
}

function getStats(sid: string): SessionStats {
  let s = statsBySession.get(sid)
  if (!s) {
    const file = statsFilePath(sid)
    let raw: Partial<SessionStats> = {}
    if (existsSync(file)) {
      try {
        raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionStats>
      } catch {
        raw = {}
      }
    }
    s = { ...freshStats(), ...raw }
    // Backfill apiCostUsd / claudeSubCostUsd for legacy sessions that predate split tracking
    if (
      typeof raw.apiCostUsd !== 'number' ||
      typeof raw.claudeSubCostUsd !== 'number' ||
      ((s.apiCostUsd ?? 0) === 0 && (s.claudeSubCostUsd ?? 0) === 0 && (s.costUsd || 0) > 0)
    ) {
      const logFile = join(HARNESS_DATA_DIR, 'relay-logs', `${sid}.jsonl`)
      let apiSum = 0
      let subSum = 0
      if (existsSync(logFile)) {
        try {
          for (const line of readFileSync(logFile, 'utf8').split(/\r?\n/)) {
            if (!line.trim()) continue
            const row = JSON.parse(line) as { kind?: string; tier?: string; costUsd?: number }
            if (row.kind === 'unit_done' && typeof row.costUsd === 'number') {
              const tierKey = row.tier === 'tier1' || row.tier === 'tier2' || row.tier === 'tier3' ? row.tier : undefined
              const isClaudeSub = tierKey ? relayConfig.units[tierKey].backend === 'claude-sdk' : false
              if (isClaudeSub) subSum += row.costUsd
              else apiSum += row.costUsd
            }
          }
        } catch {
          // ignore
        }
      }
      const residual = Math.max(0, (s.costUsd || 0) - (apiSum + subSum))
      s.apiCostUsd = apiSum + residual
      s.claudeSubCostUsd = subSum
    }
    statsBySession.set(sid, s)
  }
  if (Object.keys(latestClaudeLimits).length > 0) {
    s.limits = { ...s.limits, ...latestClaudeLimits }
  }
  return s
}

async function saveStats(sid: string): Promise<void> {
  const s = statsBySession.get(sid)
  if (!s) return
  await writeFile(statsFilePath(sid), JSON.stringify(s, null, 2), 'utf8').catch(() => {})
}

let activeAbort: AbortController | null = null
let running = false

type BootLogLevel = 'info' | 'ok' | 'warn' | 'err'
type BootCheckStatus = 'pending' | 'running' | 'ok' | 'warn' | 'err'

type BootLogLine = {
  seq: number
  ts: string
  tag: string
  level: BootLogLevel
  message: string
}

type BootCheckItem = {
  id: 'pod' | 'workspace' | 'skills' | 'auth' | 'standby' | 'mcp'
  label: string
  status: BootCheckStatus
  detail: string
}

const bootState: {
  bootId: string
  startedAt: number
  finishedAt?: number
  ready: boolean
  allGreen: boolean
  checks: BootCheckItem[]
  logs: BootLogLine[]
} = {
  bootId: randomUUID(),
  startedAt: Date.now(),
  ready: false,
  allGreen: false,
  checks: [
    { id: 'pod', label: 'POD AGENT', status: 'pending', detail: 'Waiting...' },
    { id: 'workspace', label: 'WORKSPACE', status: 'pending', detail: 'Waiting...' },
    { id: 'skills', label: 'SKILLS', status: 'pending', detail: 'Waiting...' },
    { id: 'auth', label: 'AUTH & KEYS', status: 'pending', detail: 'Waiting...' },
    { id: 'standby', label: 'CLAUDE POOL', status: 'pending', detail: 'Waiting...' },
    { id: 'mcp', label: 'MCP HUB', status: 'pending', detail: 'Waiting...' },
  ],
  logs: [],
}

function bootStamp(): string {
  const d = new Date()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function pushBootLog(tag: string, level: BootLogLevel, message: string): void {
  bootState.logs.push({
    seq: bootState.logs.length + 1,
    ts: bootStamp(),
    tag,
    level,
    message,
  })
  if (bootState.logs.length > 200) bootState.logs.shift()
  broadcast({ t: 'boot_update', boot: bootState })
}

function setBootCheck(id: BootCheckItem['id'], status: BootCheckStatus, detail: string): void {
  const item = bootState.checks.find((c) => c.id === id)
  if (item) {
    item.status = status
    item.detail = detail
  }
  broadcast({ t: 'boot_update', boot: bootState })
}

async function runStartupSystemCheck(): Promise<void> {
  bootState.ready = false
  bootState.allGreen = false
  bootState.finishedAt = undefined
  bootState.logs = []
  for (const c of bootState.checks) {
    c.status = 'pending'
    c.detail = 'Waiting...'
  }

  pushBootLog('KERNEL', 'info', `CERBERUS SYSTEM v0.2.0 // HARNESS CONTROL PLANE (engine=${engine}, sid=${sessionId.slice(0, 8)})`)
  pushBootLog('NET', 'ok', `Control plane bound to http://${HOST}:${PORT} · pod target ${POD_URL}`)

  // 1. POD AGENT CHECK
  setBootCheck('pod', 'running', `Connecting to ${POD_URL}...`)
  pushBootLog('POD', 'info', `Handshaking with isolated workspace pod at ${POD_URL}...`)
  let health: PodHealth | null = null
  for (let i = 0; i < 20; i++) {
    health = await getPodHealthSafe()
    if (health) break
    await new Promise((r) => setTimeout(r, 250))
  }
  if (!health) {
    setBootCheck('pod', 'err', 'Pod unreachable')
    pushBootLog('POD', 'err', `FATAL: Cannot reach pod-agent at ${POD_URL}`)
    bootState.ready = true
    bootState.allGreen = false
    bootState.finishedAt = Date.now()
    broadcast({ t: 'boot_update', boot: bootState })
    return
  }
  setBootCheck('pod', 'ok', `${health.platform}/${health.arch} · ${health.isolationMode}`)
  pushBootLog('POD', 'ok', `Pod online (id=${health.podId}, os=${health.platform}/${health.arch}, mode=${health.isolationMode})`)

  // 2. WORKSPACE MOUNT & TREE INDEX
  setBootCheck('workspace', 'running', 'Mounting workspace...')
  await syncSavedLocalWorkspace()
  health = (await getPodHealthSafe()) ?? health
  syncMcpContext(health)
  const treeRes = await pod.tree().catch(() => null)
  const fileCount = treeRes?.fileCount ?? 0
  setBootCheck('workspace', 'ok', `${fileCount} files`)
  pushBootLog('FS', 'ok', `Workspace mounted: ${health.workspaceRoot} (${fileCount.toLocaleString()} files indexed)`)

  // 3. SKILLS DISCOVERY
  setBootCheck('skills', 'running', 'Scanning skill trees...')
  pushBootLog('SKILLS', 'info', 'Scanning workspace root, nested repo skills, and user global skills...')
  const skills = await pod.skills().catch(() => [])
  const wsSkills = skills.filter((s) => s.scope === 'workspace').length
  const glSkills = skills.length - wsSkills
  setBootCheck('skills', 'ok', `${skills.length} skills`)
  pushBootLog('SKILLS', 'ok', `Indexed ${skills.length} skills (${wsSkills} workspace/nested, ${glSkills} global)`)

  // 4. AUTH & ENGINE CREDENTIALS
  setBootCheck('auth', 'running', 'Verifying credentials...')
  pushBootLog('AUTH', 'info', 'Checking Claude CLI updates & verifying credentials...')
  const upd = await ensureClaudeUpdated({
    dataDir: HARNESS_DATA_DIR,
    disabled: process.env.CLAUDE_AUTO_UPDATE === '0',
    log: (msg) => console.log(`[claude-updater] ${msg}`),
  })
  if (upd.updated) {
    pushBootLog('AUTH', 'ok', `Claude CLI auto-updated to ${upd.version}`)
  } else if (upd.error) {
    pushBootLog('AUTH', 'warn', `Claude CLI update failed (${upd.error}); reusing ${upd.version ?? 'bundled'}`)
  } else {
    pushBootLog('AUTH', 'info', `Claude CLI version ${upd.version ?? 'bundled'}`)
  }
  const claudeAuth = await getClaudeAuthStatus()
  const tier2Key = Boolean(resolveUnitApiKey(relayConfig.units.tier2))
  const outKey = Boolean(resolveUnitApiKey(relayConfig.units.output))
  if (claudeAuth.loggedIn) {
    pushBootLog('AUTH', 'ok', `Claude OAuth verified (${claudeAuth.email || 'signed in'}, plan=${claudeAuth.subscription || 'active'})`)
  } else {
    pushBootLog('AUTH', 'warn', `Claude CLI not logged in (${claudeAuth.error || 'run claude auth login'})`)
  }
  pushBootLog(
    'AUTH',
    tier2Key ? 'ok' : 'warn',
    `CERBERUS-2 (${relayConfig.units.tier2.model}): ${tier2Key ? 'API key present' : 'API key missing'}`,
  )
  pushBootLog(
    'AUTH',
    outKey ? 'ok' : 'warn',
    `OUTPUT UNIT (${relayConfig.units.output.model}): ${outKey ? 'API key present' : 'fallback mode (no key)'}`,
  )
  setBootCheck('auth', claudeAuth.loggedIn && tier2Key ? 'ok' : 'warn', claudeAuth.loggedIn ? 'Verified' : 'Partial')

  // 5 & 6. CLAUDE STANDBY POOL + SHARED MCP AUTO-CONNECT IN PARALLEL
  const standbyTask = (async () => {
    if (engine !== 'relay' || !relayConfig.prewarmClaudePool) {
      setBootCheck('standby', 'ok', 'On-demand')
      pushBootLog('POOL', 'info', 'Claude standby prewarm disabled (on-demand spawn mode)')
      return
    }
    setBootCheck('standby', 'running', 'Pre-warming slots...')
    pushBootLog('POOL', 'info', 'Booting stateless Claude standby slots (CERBERUS-1, CERBERUS-3)...')
    await prewarmRelayStandbys()
    await claudePool.waitAllReady(15_000)
    await claudePool.probeMcpStatuses()
    const limits = await claudePool.queryUsageLimits(true)
    const poolSt = claudePool.status()
    const readyCnt = Object.values(poolSt).filter((p) => p.ready).length
    const cfgCnt = Object.values(poolSt).filter((p) => p.configured).length
    const connectors = capabilityRegistry.listEngineConnectors(relayConfig)
    const connReady = connectors.filter((c) => c.status === 'connected').length
    const connAuth = connectors.filter((c) => c.status === 'needs-auth').length
    const quotaText = limits.fiveHour || limits.weekly
      ? ` · quotas 5h=${limits.fiveHour?.pct ?? '—'}% 7d=${limits.weekly?.pct ?? '—'}%`
      : ''
    setBootCheck('standby', readyCnt === cfgCnt ? 'ok' : 'warn', `${readyCnt}/${cfgCnt} ready`)
    pushBootLog(
      'POOL',
      readyCnt > 0 ? 'ok' : 'warn',
      `Standby pool ${readyCnt}/${cfgCnt} ready${quotaText} · ${connectors.length} engine connectors (${connReady} connected, ${connAuth} needs-auth)`,
    )
  })()

  const mcpTask = (async () => {
    const configured = mcpHub.listConfigured()
    if (!configured.length || process.env.CERBERUS_AUTO_CONNECT_MCP === '0') {
      setBootCheck('mcp', 'ok', configured.length ? `${configured.length} deferred` : '0 configured')
      pushBootLog('MCP', 'info', configured.length ? `${configured.length} MCP servers configured (auto-connect skipped)` : 'No shared MCP servers configured')
      return
    }
    setBootCheck('mcp', 'running', `Connecting ${configured.length} servers...`)
    pushBootLog('MCP', 'info', `Auto-connecting ${configured.length} shared MCP servers in parallel...`)
    await Promise.allSettled(
      configured
        .filter((s) => !s.disabled)
        .map(async (s) => {
          try {
            const slot = await mcpHub.ensureConnected(s.name)
            pushBootLog('MCP', 'ok', `+ ${s.name} connected (${slot.tools.length} tools)`)
          } catch (e) {
            const latest = mcpHub.listConfigured().find((x) => x.name === s.name)
            const msg = e instanceof Error ? e.message : String(e)
            if (latest?.status === 'needs-auth') {
              pushBootLog('MCP', 'warn', `~ ${s.name} needs-auth (${msg.slice(0, 90)})`)
            } else {
              pushBootLog('MCP', 'warn', `! ${s.name} failed (${msg.slice(0, 90)})`)
            }
          }
        }),
    )
    const after = mcpHub.listConfigured()
    const okCnt = after.filter((s) => s.status === 'connected').length
    const authCnt = after.filter((s) => s.status === 'needs-auth').length
    const failCnt = after.filter((s) => s.status === 'failed').length
    setBootCheck('mcp', failCnt === 0 && authCnt === 0 ? 'ok' : 'warn', `${okCnt}/${after.length} online`)
    pushBootLog(
      'MCP',
      okCnt > 0 || after.length === 0 ? 'ok' : 'warn',
      `MCP hub synced: ${okCnt} connected, ${authCnt} needs-auth, ${failCnt} failed`,
    )
  })()

  await Promise.allSettled([standbyTask, mcpTask])

  const hasFatal = bootState.checks.some((c) => c.status === 'err')
  bootState.allGreen = !hasFatal
  bootState.ready = true
  bootState.finishedAt = Date.now()
  const elapsed = ((bootState.finishedAt - bootState.startedAt) / 1000).toFixed(2)
  pushBootLog(
    'SYS',
    hasFatal ? 'err' : 'ok',
    hasFatal
      ? `BOOT COMPLETED WITH ERRORS (${elapsed}s)`
      : `ALL CORE SUBSYSTEMS ONLINE (${elapsed}s) — LAUNCHING CERBERUS CONSOLE`,
  )
}

function sendJson(res: ServerResponse, status: number, body: unknown, req?: IncomingMessage): void {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const acceptEnc = String(req?.headers['accept-encoding'] ?? '')
  if (raw.byteLength > 1024 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = gzipSync(raw, { level: 6 })
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Content-Length': String(gz.byteLength),
    })
    res.end(gz)
    return
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(raw.byteLength),
  })
  res.end(raw)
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

function syncMcpContext(health: PodHealth | null): void {
  if (!health) return
  mcpHub.setWorkspaceContext({
    workspaceRoot: health.workspaceRoot,
    includeUserMcp: true,
  })
}

async function syncSavedLocalWorkspace(): Promise<void> {
  for (let i = 0; i < 15; i++) {
    const health = await getPodHealthSafe()
    if (health) {
      if (relayConfig.localWorkspacePath && health.allowWorkspaceSwitch) {
        try {
          const res = await pod.selectWorkspace({ path: relayConfig.localWorkspacePath })
          if (res.ok) {
            console.log(`[harness] restored local workspace -> ${res.workspaceRoot}`)
            mcpHub.setWorkspaceContext({
              workspaceRoot: res.workspaceRoot,
              includeUserMcp: health.isolationMode === 'local-process',
            })
            return
          }
        } catch (e) {
          console.warn(`[harness] could not restore local workspace "${relayConfig.localWorkspacePath}":`, e instanceof Error ? e.message : e)
        }
      }
      syncMcpContext(health)
      return
    }
    await new Promise((r) => setTimeout(r, 250))
  }
}

async function getMergedSkills(health: PodHealth | null) {
  const podSkills = await pod.skills().catch(() => [])
  const localRoot = health?.isolationMode === 'local-process' ? health.workspaceRoot : undefined
  return mergeSkillsWithClaudeCatalog(podSkills, {
    workspaceRoot: localRoot,
    includeUserGlobal: health ? health.isolationMode === 'local-process' : true,
  })
}

async function getProjectContext(health: PodHealth | null): Promise<string> {
  const isLocal = health?.isolationMode === 'local-process'
  const localRoot = isLocal ? health?.workspaceRoot : undefined
  const files = loadClaudeInstructions(localRoot, true)
  if (!isLocal && health) {
    // In docker/gvisor mode /workspace lives only in pod-agent; fetch top-level instruction files over HTTP
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md']) {
      try {
        const res = await pod.readFile({ file_path: name, raw: true })
        if (!res.isError && res.output?.trim()) {
          files.push({ path: `/workspace/${name}`, content: res.output.trim().slice(0, 16_000) })
        }
      } catch {
        // file not present in workspace
      }
    }
  }
  return formatClaudeInstructionsBlock(files)
}

async function prewarmRelayStandbys(): Promise<void> {
  if (!relayConfig.prewarmClaudePool) return
  const health = await getPodHealthSafe()
  const [skills, projectContext] = await Promise.all([getMergedSkills(health), getProjectContext(health)])
  syncMcpContext(health)
  const platform = health?.platform ?? process.platform
  const podShell = health?.shell
  const isolation = health?.isolationMode ?? 'pod'
  const workspaceCwd = health?.isolationMode === 'local-process' ? health.workspaceRoot : undefined
  const mcpNames = mcpHub.getConfiguredNames()
  const warmPromises: Promise<void>[] = []
  for (const tier of ['tier1', 'tier2', 'tier3'] as const) {
    const unit = relayConfig.units[tier]
    if (unit.backend !== 'claude-sdk') continue
    const sysPrompt = buildTierSystemPrompt(tier, platform, isolation, skills, unit.customPolicy, mcpNames, {
      podShell,
      nativeClaudeSkills: Boolean(workspaceCwd),
      projectContext: workspaceCwd ? undefined : projectContext,
    })
    claudePool.configureTier(tier, unit, sysPrompt, platform, { podShell, workspaceCwd })
    warmPromises.push(claudePool.warmTier(tier))
  }
  await Promise.allSettled(warmPromises)
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

async function tryServePublicStatic(reqPath: string, res: ServerResponse, req?: IncomingMessage): Promise<boolean> {
  const cleanRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '')
  if (cleanRel.startsWith('api/') || cleanRel.startsWith('internal/') || cleanRel === 'ws' || cleanRel === 'ws/terminal') return false
  const full = resolve(PUBLIC_DIR, cleanRel)
  if (!full.startsWith(PUBLIC_DIR) || !existsSync(full)) return false
  const ext = extname(full).toLowerCase()
  const mime = STATIC_MIME[ext] || 'application/octet-stream'
  const buf = await readFile(full)
  const cacheControl = cleanRel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
  const compressible = ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css' || ext === '.json' || ext === '.svg'
  const acceptEnc = String(req?.headers['accept-encoding'] ?? '')
  if (compressible && buf.byteLength > 1024 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = gzipSync(buf, { level: 6 })
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Cache-Control': cacheControl,
      'Content-Length': String(gz.byteLength),
    })
    res.end(gz)
    return true
  }
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cacheControl, 'Content-Length': String(buf.byteLength) })
  res.end(buf)
  return true
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname

    if (req.method === 'GET' && (await tryServePublicStatic(path, res, req))) {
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

    if (req.method === 'GET' && path === '/api/boot') {
      return sendJson(res, 200, { ok: true, boot: bootState })
    }

    if (req.method === 'POST' && path === '/api/boot/recheck') {
      void runStartupSystemCheck()
      return sendJson(res, 200, { ok: true, boot: bootState })
    }

    if (req.method === 'GET' && path === '/api/status') {
      const [podHealth, claudeAuth, records] = await Promise.all([
        getPodHealthSafe(),
        getClaudeAuthStatus(),
        transcript.read(sessionId),
      ])
      const skills = await getMergedSkills(podHealth)
      syncMcpContext(podHealth)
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
          engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
        },
        relay: {
          maxHandoversPerTurn: relayConfig.maxHandoversPerTurn,
          personaFile: relayConfig.personaFile,
          prewarmClaudePool: relayConfig.prewarmClaudePool,
          pool: claudePool.status(),
          units: Object.fromEntries(
            Object.entries(relayConfig.units).map(([id, u]) => [
              id,
              {
                id: u.id,
                label: u.label,
                backend: u.backend,
                provider: u.provider,
                model: u.model,
                baseUrl: u.baseUrl,
                reasoningEffort: u.reasoningEffort,
                maxSteps: u.maxSteps,
                hasApiKey: u.backend === 'claude-sdk' ? true : Boolean(resolveUnitApiKey(u)),
              },
            ]),
          ),
        },
        pod: podHealth ? { connected: true, url: POD_URL, ...podHealth } : { connected: false, url: POD_URL },
      })
    }

    // Auto-detect available models for either Claude SDK or the active API provider
    if (req.method === 'GET' && path === '/api/models') {
      const targetEngine = (url.searchParams.get('engine') as EngineMode) || engine
      const forceRefresh = url.searchParams.get('refresh') === '1'
      const kind = url.searchParams.get('kind') === 'embedding' ? 'embedding' : 'chat'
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
        kind,
      })
      return sendJson(res, 200, { ...result, engine: 'custom', provider: targetProvider, activeModel: config.model })
    }

    // Per-unit / embedding model auto-detection (accepts draft key/baseUrl or falls back to saved unit/embedding key)
    if (req.method === 'POST' && path === '/api/models/detect') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as {
        unitId?: RelayUnitId | 'embedding'
        backend?: 'claude-sdk' | 'provider-api'
        provider?: ProviderKind | 'openai-compatible'
        baseUrl?: string
        apiKey?: string
        kind?: 'chat' | 'embedding'
        refresh?: boolean
      }
      if (body.backend === 'claude-sdk') {
        const result = await detectClaudeSdkModels(CLAUDE_CWD, body.refresh === true)
        return sendJson(res, 200, { ...result, backend: 'claude-sdk' })
      }
      const kind: 'chat' | 'embedding' = body.kind === 'embedding' || body.unitId === 'embedding' ? 'embedding' : 'chat'
      let resolvedKey = body.apiKey?.trim() || undefined
      let resolvedBase = body.baseUrl?.trim() || undefined
      let resolvedProvider: ProviderKind =
        body.provider === 'openai-compatible'
          ? 'openai-chat'
          : (body.provider as ProviderKind | undefined) || 'openai-chat'

      if (body.unitId === 'embedding') {
        if (!resolvedKey) resolvedKey = resolveEmbeddingApiKey(relayConfig.embedding)
        if (!resolvedBase) resolvedBase = relayConfig.embedding.baseUrl
        if (!body.provider) {
          resolvedProvider = relayConfig.embedding.provider === 'gemini' ? 'gemini' : 'openai-chat'
        }
      } else if (body.unitId && body.unitId in relayConfig.units) {
        const u = relayConfig.units[body.unitId]
        if (!resolvedKey) resolvedKey = resolveUnitApiKey(u)
        if (!resolvedBase) resolvedBase = u.baseUrl
        if (!body.provider && u.provider) resolvedProvider = u.provider
      }

      const result = await detectApiModels({
        provider: resolvedProvider,
        baseUrl: resolvedBase,
        apiKey: resolvedKey,
        kind,
      })
      return sendJson(res, 200, { ...result, backend: 'provider-api', provider: resolvedProvider, kind })
    }

    // Live connectivity probe for the configured (or draft) embedding model
    if (req.method === 'POST' && path === '/api/embedding/test') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as {
        provider?: 'gemini' | 'openai-compatible'
        model?: string
        dimensions?: 768 | 1536 | 3072
        baseUrl?: string
        apiKey?: string
      }
      const probeCfg = {
        ...relayConfig.embedding,
        ...(body.provider ? { provider: body.provider } : {}),
        ...(body.model?.trim() ? { model: body.model.trim() } : {}),
        ...(body.dimensions === 768 || body.dimensions === 1536 || body.dimensions === 3072 ? { dimensions: body.dimensions } : {}),
        ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl.trim() || undefined } : {}),
      }
      const result = await testEmbeddingConnection(probeCfg, body.apiKey?.trim() || undefined)
      return sendJson(res, 200, result)
    }

    // History Graph & Paginated RAG-Ontology endpoints
    if (req.method === 'GET' && path === '/api/history-graph/stats') {
      return sendJson(res, 200, { ok: true, ...historyGraph.getStats() }, req)
    }

    if (req.method === 'POST' && path === '/api/history-graph/search') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as {
        query?: string
        sessionId?: string
        before?: number
        after?: number
        hops?: number
        topK?: number
      }
      if (!body.query?.trim()) return sendJson(res, 400, { ok: false, error: 'query is required' }, req)
      const resSearch = await historyGraph.search({
        query: body.query,
        sessionId: body.sessionId,
        before: body.before,
        after: body.after,
        hops: body.hops,
        topK: body.topK,
        embeddingCfg: relayConfig.embedding,
      })
      return sendJson(res, 200, { ok: true, ...resSearch }, req)
    }

    if (req.method === 'POST' && path === '/api/history-graph/traverse') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as {
        nodeId?: string
        hops?: number
        before?: number
        after?: number
      }
      if (!body.nodeId?.trim()) return sendJson(res, 400, { ok: false, error: 'nodeId is required' }, req)
      const trav = historyGraph.traverse({
        nodeId: body.nodeId,
        hops: body.hops,
        before: body.before,
        after: body.after,
      })
      return sendJson(res, 200, { ok: true, ...trav }, req)
    }

    if (req.method === 'POST' && path === '/api/history-graph/backfill') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { skipEmbedding?: boolean }
      const r = await historyGraph.backfillFromRelayLog(relayLog, relayConfig.embedding, {
        skipEmbedding: body.skipEmbedding === true,
      })
      return sendJson(res, 200, { ok: true, ...r, stats: historyGraph.getStats() }, req)
    }

    // Trajectory Scorer (/score-action) & Skill Candidate Lifecycle endpoints
    if (req.method === 'POST' && path === '/api/score-action') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as {
        sessionId?: string
        turnId?: string
        format?: 'json' | 'yaml'
      }
      const sid = body.sessionId || sessionId
      const entries = await relayLog.read(sid)
      const targetTurnId = body.turnId || [...entries].reverse().find((e) => e.kind === 'finish' || e.kind === 'output')?.turnId || entries.at(-1)?.turnId
      if (!targetTurnId) return sendJson(res, 404, { ok: false, error: 'No turns found in session' }, req)
      const health = await getPodHealthSafe()
      const workspaceCwd = health?.isolationMode === 'local-process' ? health.workspaceRoot : undefined
      const report = scoreCerberusTurn({ sessionId: sid, turnId: targetTurnId, entries, workspaceRoot: workspaceCwd })
      trajectoryScorer.saveReport(report)
      if (body.format === 'yaml') {
        res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' })
        res.end(toYaml(report))
        return
      }
      return sendJson(res, 200, { ok: true, report }, req)
    }

    if (req.method === 'GET' && path === '/api/score-reports') {
      const id = url.searchParams.get('id')
      if (id) {
        const report = trajectoryScorer.getReport(id)
        if (!report) return sendJson(res, 404, { ok: false, error: 'Report not found' }, req)
        return sendJson(res, 200, { ok: true, report }, req)
      }
      return sendJson(res, 200, { ok: true, reports: trajectoryScorer.listReports() }, req)
    }

    if (req.method === 'POST' && path === '/api/score-action/all') {
      const sessions = await relayLog.listSessions()
      const health = await getPodHealthSafe()
      const workspaceCwd = health?.isolationMode === 'local-process' ? health.workspaceRoot : undefined
      let scored = 0
      for (const sid of sessions) {
        const entries = await relayLog.read(sid)
        const turnIds = [...new Set(entries.map((e) => e.turnId))]
        for (const tid of turnIds) {
          const rep = scoreCerberusTurn({ sessionId: sid, turnId: tid, entries, workspaceRoot: workspaceCwd })
          trajectoryScorer.saveReport(rep)
          scored++
        }
      }
      return sendJson(res, 200, { ok: true, sessions: sessions.length, scored, candidates: trajectoryScorer.listCandidates(false) }, req)
    }

    if (req.method === 'GET' && path === '/api/skill-candidates') {
      const includeArchived = url.searchParams.get('includeArchived') === '1'
      return sendJson(res, 200, { ok: true, candidates: trajectoryScorer.listCandidates(includeArchived) }, req)
    }

    if (req.method === 'POST' && path === '/api/skill-candidates/mark-optimized') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { candidateId?: string }
      if (!body.candidateId) return sendJson(res, 400, { ok: false, error: 'candidateId is required' }, req)
      return sendJson(res, 200, trajectoryScorer.markOptimized(body.candidateId), req)
    }

    if (req.method === 'POST' && path === '/api/skill-candidates/validate') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as {
        candidateId?: string
        passed?: boolean
        candidateQuality?: number
        baselineQuality?: number
        candidateCost?: number
        baselineCost?: number
        riskScore?: number
        notes?: string
      }
      if (!body.candidateId) return sendJson(res, 400, { ok: false, error: 'candidateId is required' }, req)
      const result = trajectoryScorer.recordValidation({
        candidateId: body.candidateId,
        passed: body.passed === true,
        candidateQuality: body.candidateQuality ?? 0.9,
        baselineQuality: body.baselineQuality ?? 0.85,
        candidateCost: body.candidateCost ?? 1,
        baselineCost: body.baselineCost ?? 2,
        riskScore: body.riskScore ?? 0.2,
        notes: body.notes,
      })
      return sendJson(res, 200, result, req)
    }

    if (req.method === 'POST' && path === '/api/skill-candidates/promote') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { candidateId?: string }
      if (!body.candidateId) return sendJson(res, 400, { ok: false, error: 'candidateId is required' }, req)
      return sendJson(res, 200, trajectoryScorer.promoteCandidate(body.candidateId), req)
    }

    if (req.method === 'POST' && path === '/api/skill-candidates/deprecate') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { candidateId?: string }
      if (!body.candidateId) return sendJson(res, 400, { ok: false, error: 'candidateId is required' }, req)
      return sendJson(res, 200, trajectoryScorer.deprecateCandidate(body.candidateId), req)
    }

    // Probe provider credit balance (OpenRouter / DeepSeek) + live Claude subscription quotas
    if (req.method === 'GET' && path === '/api/credits') {
      const creditTarget =
        engine === 'relay' && relayConfig.units.tier2.backend === 'provider-api'
          ? {
              provider: relayConfig.units.tier2.provider ?? 'openai-chat',
              baseUrl: relayConfig.units.tier2.baseUrl,
              apiKey: resolveUnitApiKey(relayConfig.units.tier2),
            }
          : {
              provider: config.provider,
              baseUrl: config.baseUrl,
              apiKey: config.apiKey,
            }
      const [credits, liveLimits] = await Promise.all([
        probeProviderCredits(creditTarget),
        claudePool.queryUsageLimits(false),
      ])
      if (Object.keys(liveLimits).length > 0) {
        latestClaudeLimits = { ...latestClaudeLimits, ...liveLimits }
      }
      const curStats = getStats(sessionId)
      return sendJson(res, 200, { ok: true, credits, limits: curStats.limits })
    }

    if (req.method === 'GET' && path === '/api/session/history') {
      await transcript.syncFromClaude(sessionId, CLAUDE_CWD).catch(() => 0)
      const records = await transcript.read(sessionId)
      return sendJson(res, 200, { ok: true, sessionId, records, stats: getStats(sessionId) })
    }

    if (req.method === 'GET' && path === '/api/sessions') {
      const sessions = await transcript.listSessions()
      return sendJson(res, 200, { ok: true, activeSessionId: sessionId, sessions }, req)
    }

    if (req.method === 'DELETE' && path === '/api/sessions') {
      const targetId = (url.searchParams.get('id') || '').trim()
      if (!targetId || !/^[\w-]{4,80}$/.test(targetId)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid session id' })
      }
      if (running && targetId === sessionId) {
        return sendJson(res, 409, { ok: false, error: 'Cannot delete the active session while a turn is running. Stop it first.' })
      }
      await transcript.deleteSession(targetId)
      statsBySession.delete(targetId)
      await rm(join(STATS_DIR, `${targetId}.json`), { force: true }).catch(() => undefined)
      await rm(relayLog.filePath(targetId), { force: true }).catch(() => undefined)
      const remaining = await transcript.listSessions()
      let switched = false
      if (targetId === sessionId) {
        sessionId = remaining[0]?.id || randomUUID()
        await writeFile(STATE_FILE, JSON.stringify({ sessionId }), 'utf8')
        switched = true
      }
      const records = switched ? await transcript.read(sessionId) : undefined
      return sendJson(res, 200, {
        ok: true,
        deletedId: targetId,
        activeSessionId: sessionId,
        switched,
        sessions: remaining,
        ...(records ? { records, stats: getStats(sessionId) } : {}),
      }, req)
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
      if (body.engine === 'claude-code' || body.engine === 'custom' || body.engine === 'relay') {
        engine = body.engine
        await savePersistedRelaySettings(HARNESS_DATA_DIR, relayConfig, engine)
        if (engine === 'relay') void prewarmRelayStandbys()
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

    if (req.method === 'GET' && path === '/api/relay/log') {
      const sid = url.searchParams.get('sessionId') || sessionId
      const limitParam = url.searchParams.get('limit')
      const limit = limitParam !== null ? Number(limitParam) : 300
      const allEntries = await relayLog.read(sid)
      const total = allEntries.length
      const entries = Number.isFinite(limit) && limit > 0 && total > limit ? allEntries.slice(-limit) : allEntries
      return sendJson(res, 200, {
        ok: true,
        sessionId: sid,
        file: relayLog.filePath(sid),
        entries,
        total,
        hasMore: entries.length < total,
      }, req)
    }

    if (req.method === 'GET' && path === '/api/relay/settings') {
      const persona = await readOutputPersona(relayConfig.personaFile)
      const embKey = resolveEmbeddingApiKey(relayConfig.embedding)
      return sendJson(res, 200, {
        ok: true,
        engine,
        maxHandoversPerTurn: relayConfig.maxHandoversPerTurn,
        prewarmClaudePool: relayConfig.prewarmClaudePool,
        personaFile: relayConfig.personaFile,
        persona,
        pool: claudePool.status(),
        embedding: {
          enabled: relayConfig.embedding.enabled,
          provider: relayConfig.embedding.provider,
          model: relayConfig.embedding.model,
          dimensions: relayConfig.embedding.dimensions,
          baseUrl: relayConfig.embedding.baseUrl ?? '',
          hasApiKey: Boolean(embKey),
          apiKeyPreview: maskApiKey(embKey),
          apiKeySource: relayConfig.embedding.apiKey ? 'settings' : embKey ? 'env' : 'none',
        },
        units: Object.fromEntries(
          Object.entries(relayConfig.units).map(([id, u]) => {
            const resolvedKey = resolveUnitApiKey(u)
            return [
              id,
              {
                id: u.id,
                label: u.label,
                backend: u.backend,
                provider: u.provider ?? 'openai-chat',
                model: u.model,
                baseUrl: u.baseUrl ?? '',
                reasoningEffort: u.reasoningEffort ?? 'medium',
                maxSteps: u.maxSteps,
                customPolicy: u.customPolicy ?? '',
                customCapabilities: u.customCapabilities ?? '',
                hasApiKey: u.backend === 'claude-sdk' ? true : Boolean(resolvedKey),
                apiKeyPreview: u.backend === 'claude-sdk' ? 'Claude Subscription' : maskApiKey(resolvedKey),
                apiKeySource: u.backend === 'claude-sdk' ? 'claude-sdk' : u.apiKey ? 'settings' : resolvedKey ? 'env' : 'none',
              },
            ]
          }),
        ),
      })
    }

    if (req.method === 'POST' && (path === '/api/relay/settings' || path === '/api/relay/config')) {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as {
        engine?: EngineMode
        maxHandoversPerTurn?: number
        prewarmClaudePool?: boolean
        persona?: string
        embedding?: {
          enabled?: boolean
          provider?: 'gemini' | 'openai-compatible'
          model?: string
          dimensions?: 768 | 1536 | 3072
          baseUrl?: string
          apiKey?: string
          clearApiKey?: boolean
        }
        units?: Partial<
          Record<
            RelayUnitId,
            {
              backend?: 'claude-sdk' | 'provider-api'
              provider?: ProviderKind
              model?: string
              reasoningEffort?: string
              baseUrl?: string
              apiKey?: string
              clearApiKey?: boolean
              maxSteps?: number
              customPolicy?: string
              customCapabilities?: string
            }
          >
        >
      }
      if (body.engine === 'claude-code' || body.engine === 'custom' || body.engine === 'relay') {
        engine = body.engine
      }
      if (typeof body.maxHandoversPerTurn === 'number' && body.maxHandoversPerTurn >= 0) {
        relayConfig.maxHandoversPerTurn = body.maxHandoversPerTurn === 0 ? 0 : Math.min(200, Math.round(body.maxHandoversPerTurn))
      }
      if (typeof body.prewarmClaudePool === 'boolean') {
        relayConfig.prewarmClaudePool = body.prewarmClaudePool
      }
      if (body.embedding && typeof body.embedding === 'object') {
        const emb = body.embedding
        if (typeof emb.enabled === 'boolean') relayConfig.embedding.enabled = emb.enabled
        if (emb.provider === 'gemini' || emb.provider === 'openai-compatible') relayConfig.embedding.provider = emb.provider
        if (typeof emb.model === 'string' && emb.model.trim()) relayConfig.embedding.model = emb.model.trim()
        if (emb.dimensions === 768 || emb.dimensions === 1536 || emb.dimensions === 3072) {
          relayConfig.embedding.dimensions = emb.dimensions
        }
        if (typeof emb.baseUrl === 'string') relayConfig.embedding.baseUrl = emb.baseUrl.trim() || undefined
        if (emb.clearApiKey === true) {
          relayConfig.embedding.apiKey = undefined
        } else if (typeof emb.apiKey === 'string' && emb.apiKey.trim()) {
          relayConfig.embedding.apiKey = emb.apiKey.trim()
        }
      }
      if (body.units && typeof body.units === 'object') {
        for (const id of ['tier1', 'tier2', 'tier3', 'output'] as const) {
          const patch = body.units[id]
          if (!patch) continue
          const target = relayConfig.units[id]
          if (patch.backend === 'claude-sdk' || patch.backend === 'provider-api') {
            target.backend = patch.backend
          }
          if (patch.provider) target.provider = patch.provider
          if (typeof patch.model === 'string' && patch.model.trim()) target.model = patch.model.trim()
          if (typeof patch.reasoningEffort === 'string' && patch.reasoningEffort.trim()) {
            target.reasoningEffort = patch.reasoningEffort.trim() as typeof target.reasoningEffort
          }
          if (typeof patch.baseUrl === 'string') target.baseUrl = patch.baseUrl.trim() || undefined
          if (patch.clearApiKey === true) {
            target.apiKey = undefined
          } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
            target.apiKey = patch.apiKey.trim()
          }
          if (typeof patch.maxSteps === 'number' && patch.maxSteps >= 1) target.maxSteps = Math.round(patch.maxSteps)
          if (typeof patch.customPolicy === 'string') target.customPolicy = patch.customPolicy.trim() || undefined
          if (typeof patch.customCapabilities === 'string') target.customCapabilities = patch.customCapabilities.trim() || undefined
        }
      }
      if (typeof body.persona === 'string') {
        await writeOutputPersona(relayConfig.personaFile, body.persona)
      }
      await savePersistedRelaySettings(HARNESS_DATA_DIR, relayConfig, engine)
      syncMcpContext(await getPodHealthSafe())
      if (engine === 'relay') void prewarmRelayStandbys()
      return sendJson(res, 200, {
        ok: true,
        engine,
        maxHandoversPerTurn: relayConfig.maxHandoversPerTurn,
        prewarmClaudePool: relayConfig.prewarmClaudePool,
        personaFile: relayConfig.personaFile,
        pool: claudePool.status(),
      })
    }

    if (req.method === 'POST' && path === '/api/relay/prewarm') {
      await prewarmRelayStandbys()
      return sendJson(res, 200, { ok: true, pool: claudePool.status() })
    }

    if (req.method === 'GET' && path === '/api/workspace/config') {
      const wsCfg = await pod.workspaceConfig()
      return sendJson(res, 200, {
        ...wsCfg,
        recentWorkspaces: relayConfig.recentWorkspaces,
      })
    }

    if (req.method === 'POST' && path === '/api/workspace/select') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as { path?: string; reset?: boolean }
      const result = await pod.selectWorkspace(body)
      if (!result.ok) {
        return sendJson(res, 400, result)
      }
      if (body.reset || result.isDefault) {
        relayConfig.localWorkspacePath = undefined
      } else if (result.workspaceRoot) {
        relayConfig.localWorkspacePath = result.workspaceRoot
        relayConfig.recentWorkspaces = [
          result.workspaceRoot,
          ...relayConfig.recentWorkspaces.filter((p) => p.toLowerCase() !== result.workspaceRoot!.toLowerCase()),
        ].slice(0, 8)
      }
      await savePersistedRelaySettings(HARNESS_DATA_DIR, relayConfig, engine)
      syncMcpContext(await getPodHealthSafe())
      if (engine === 'relay') void prewarmRelayStandbys()
      return sendJson(res, 200, {
        ...result,
        recentWorkspaces: relayConfig.recentWorkspaces,
      })
    }

    if (req.method === 'POST' && path === '/api/workspace/browse') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as { dir?: string }
      return sendJson(res, 200, await pod.browseDirs(body.dir))
    }

    if (req.method === 'GET' && path === '/api/files/raw') {
      const relPath = url.searchParams.get('path') || ''
      if (!relPath) return sendJson(res, 400, { ok: false, error: 'Missing ?path= query param' })
      const raw = await pod.readRaw(relPath)
      res.writeHead(raw.status, {
        'Content-Type': raw.contentType,
        'Content-Length': String(raw.body.byteLength),
        ...(raw.disposition ? { 'Content-Disposition': raw.disposition } : {}),
      })
      res.end(raw.body)
      return
    }

    if (req.method === 'GET' && path === '/api/skills') {
      const health = await getPodHealthSafe()
      const skills = await getMergedSkills(health)
      const metaOnly = url.searchParams.get('metaOnly') === '1'
      const out = metaOnly
        ? skills.map((s) => ({ name: s.name, description: s.description, path: s.path, scope: s.scope, content: '' }))
        : skills
      return sendJson(res, 200, { ok: true, skills: out }, req)
    }

    if (req.method === 'GET' && path === '/api/skills/content') {
      const name = (url.searchParams.get('name') || '').trim()
      const skillPath = (url.searchParams.get('path') || '').trim()
      const health = await getPodHealthSafe()
      const skills = await getMergedSkills(health)
      const found = skills.find((s) => (skillPath && s.path === skillPath) || (name && s.name === name))
      if (!found) return sendJson(res, 404, { ok: false, error: 'Skill not found' })
      return sendJson(res, 200, { ok: true, skill: found }, req)
    }

    if (req.method === 'GET' && path === '/api/plugins') {
      const plugins = discoverClaudePlugins()
      return sendJson(res, 200, { ok: true, plugins })
    }

    if (req.method === 'GET' && path === '/api/mcp') {
      syncMcpContext(await getPodHealthSafe())
      return sendJson(res, 200, {
        ok: true,
        configPath: mcpHub.getConfigPath(),
        servers: mcpHub.listConfigured(),
        engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
        raw: mcpHub.readRawConfig(),
      })
    }

    if (req.method === 'POST' && path === '/api/mcp') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as { name?: string; config?: McpServerConfig }
      if (!body.name || !body.config) {
        return sendJson(res, 400, { ok: false, error: 'name and config are required' })
      }
      mcpHub.upsertServer(body.name, body.config)
      return sendJson(res, 200, {
        ok: true,
        servers: mcpHub.listConfigured(),
        engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
        raw: mcpHub.readRawConfig(),
      })
    }

    if (req.method === 'DELETE' && path === '/api/mcp') {
      const name = url.searchParams.get('name') || ''
      if (!name) return sendJson(res, 400, { ok: false, error: 'Missing ?name=' })
      mcpHub.removeServer(name)
      return sendJson(res, 200, {
        ok: true,
        servers: mcpHub.listConfigured(),
        engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
        raw: mcpHub.readRawConfig(),
      })
    }

    if (req.method === 'POST' && path === '/api/mcp/connect') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as { name?: string }
      if (!body.name) return sendJson(res, 400, { ok: false, error: 'name is required' })
      try {
        await mcpHub.ensureConnected(body.name)
        return sendJson(res, 200, {
          ok: true,
          servers: mcpHub.listConfigured(),
          engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
        })
      } catch (e) {
        return sendJson(res, 200, {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
          servers: mcpHub.listConfigured(),
          engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
        })
      }
    }

    if (req.method === 'POST' && path === '/api/mcp/connect-all') {
      syncMcpContext(await getPodHealthSafe())
      await Promise.allSettled([mcpHub.connectAll(true), claudePool.probeMcpStatuses()])
      return sendJson(res, 200, {
        ok: true,
        servers: mcpHub.listConfigured(),
        engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
      })
    }

    if (req.method === 'POST' && path === '/api/mcp/connect-connector') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as { name?: string }
      if (!body.name) return sendJson(res, 400, { ok: false, error: 'name is required' })
      capabilityRegistry.setConnectorStatus(body.name, 'connecting')
      const result = await claudePool.reconnectConnector(body.name)
      return sendJson(res, 200, {
        ...result,
        servers: mcpHub.listConfigured(),
        engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
      })
    }

    if (req.method === 'GET' && path === '/api/protocols') {
      const protocols = await protocolStore.list()
      return sendJson(res, 200, { ok: true, dir: protocolStore.dir, protocols })
    }

    if (req.method === 'POST' && path === '/api/protocols') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as Partial<ProtocolDef> & { name?: string; promptTemplate?: string }
      if (!body.name || !body.promptTemplate) {
        return sendJson(res, 400, { ok: false, error: 'name and promptTemplate are required' })
      }
      const saved = await protocolStore.save({ ...body, name: body.name, promptTemplate: body.promptTemplate })
      return sendJson(res, 200, { ok: true, protocol: saved, protocols: await protocolStore.list() })
    }

    if (req.method === 'DELETE' && path === '/api/protocols') {
      const id = url.searchParams.get('id') || ''
      if (!id) return sendJson(res, 400, { ok: false, error: 'Missing ?id=' })
      await protocolStore.remove(id)
      return sendJson(res, 200, { ok: true, protocols: await protocolStore.list() })
    }

    if (req.method === 'POST' && path === '/api/protocols/generate') {
      const buf = await readBody(req)
      const body = JSON.parse(buf.toString('utf8') || '{}') as {
        description?: string
        fromSession?: boolean
        sessionId?: string
      }
      const health = await getPodHealthSafe()
      const skills = await getMergedSkills(health)
      const trace = body.fromSession
        ? await relayLog.queryFormatted(body.sessionId || sessionId, { tail: 60, maxEntryChars: 400 })
        : undefined
      const draft = await generateProtocolWithModel({
        relayConfig,
        description: body.description,
        sessionTrace: trace,
        availableSkills: skills.map((s) => ({ name: s.name, description: s.description, content: s.content })),
      })
      const saved = await protocolStore.save(draft)
      return sendJson(res, 200, { ok: true, protocol: saved, protocols: await protocolStore.list() })
    }

    if (req.method === 'GET' && path === '/api/files/tree') {
      const depth = Number(url.searchParams.get('depth') || 2)
      const subPath = url.searchParams.get('path') || undefined
      return sendJson(res, 200, await pod.tree(Number.isFinite(depth) ? depth : 2, subPath), req)
    }

    if (req.method === 'GET' && path === '/api/reports') {
      return sendJson(res, 200, await pod.reports(), req)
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

type LiveVisualState = {
  relayPhase: 'idle' | 'brains_running' | 'output_rendering'
  activeBusEdge: string | null
  activeBrain: 'cerberus-1' | 'cerberus-2' | 'cerberus-3' | 'output' | null
  activeAction: string
  currentToolCall: string | null
  turnId: string | null
  updatedAt: number
}

const liveVisualState: LiveVisualState = {
  relayPhase: 'idle',
  activeBusEdge: null,
  activeBrain: null,
  activeAction: 'Standing by',
  currentToolCall: null,
  turnId: null,
  updatedAt: Date.now(),
}

function tierToBrainId(tier?: unknown): 'cerberus-1' | 'cerberus-2' | 'cerberus-3' | null {
  if (tier === 'tier1') return 'cerberus-1'
  if (tier === 'tier2') return 'cerberus-2'
  if (tier === 'tier3') return 'cerberus-3'
  return null
}

function trackLiveVisualEvent(ev: Record<string, unknown>): void {
  const t = ev.t
  const now = Date.now()
  if (t === 'relay_turn_start' || t === 'turn_start') {
    liveVisualState.relayPhase = 'brains_running'
    liveVisualState.activeBusEdge = null
    liveVisualState.activeBrain = 'cerberus-1'
    liveVisualState.activeAction = 'Triage & routing...'
    liveVisualState.currentToolCall = null
    liveVisualState.turnId = typeof ev.turnId === 'string' ? ev.turnId : liveVisualState.turnId
    liveVisualState.updatedAt = now
  } else if (t === 'relay_unit_start') {
    const brain = tierToBrainId(ev.tier)
    if (brain) {
      liveVisualState.relayPhase = 'brains_running'
      liveVisualState.activeBusEdge = null
      liveVisualState.activeBrain = brain
      liveVisualState.activeAction = `Active (${String(ev.model || brain)})`
      liveVisualState.currentToolCall = null
      liveVisualState.updatedAt = now
    }
  } else if (t === 'relay_handover') {
    const fromB = tierToBrainId(ev.from)
    const toB = tierToBrainId(ev.to)
    liveVisualState.relayPhase = 'brains_running'
    liveVisualState.activeBusEdge = fromB && toB ? `${fromB}->${toB}` : null
    liveVisualState.activeBrain = toB ?? liveVisualState.activeBrain
    liveVisualState.activeAction = `Handover ${fromB ?? ''} -> ${toB ?? ''}`.trim()
    liveVisualState.currentToolCall = null
    liveVisualState.updatedAt = now
  } else if (t === 'relay_output_start') {
    const fromB = tierToBrainId(ev.from)
    liveVisualState.relayPhase = 'output_rendering'
    liveVisualState.activeBusEdge = fromB ? `${fromB}->output` : 'cerberus-1->output'
    liveVisualState.activeBrain = 'output'
    liveVisualState.activeAction = 'Synthesizing final response...'
    liveVisualState.currentToolCall = null
    liveVisualState.updatedAt = now
  } else if (t === 'tool_start') {
    const brain = tierToBrainId(ev.tier)
    if (brain) liveVisualState.activeBrain = brain
    const toolName = String(ev.name || 'tool')
    liveVisualState.activeAction = `Running ${toolName}()`
    liveVisualState.currentToolCall = `${toolName}()`
    liveVisualState.updatedAt = now
  } else if (t === 'tool_done' || t === 'tool_result') {
    liveVisualState.currentToolCall = null
    liveVisualState.updatedAt = now
  } else if (t === 'turn_done') {
    liveVisualState.relayPhase = 'idle'
    liveVisualState.activeBusEdge = null
    liveVisualState.activeBrain = null
    liveVisualState.activeAction = 'Standing by'
    liveVisualState.currentToolCall = null
    liveVisualState.updatedAt = now
  }
}

const wss = new WebSocketServer({ noServer: true })
const termWss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (url.pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
    return
  }
  if (url.pathname === '/ws/terminal') {
    termWss.handleUpgrade(req, socket, head, (clientWs) => {
      const podWsUrl = `${POD_URL.replace(/^http/i, 'ws').replace(/\/+$/, '')}/ws/terminal${url.search}`
      const upstream = new WebSocket(podWsUrl, {
        headers: { 'X-Pod-Token': POD_TOKEN },
      })
      const pending: Array<string> = []

      upstream.on('open', () => {
        for (const msg of pending) upstream.send(msg)
        pending.length = 0
      })

      upstream.on('message', (data, isBinary) => {
        if (clientWs.readyState === 1) {
          clientWs.send(isBinary ? data : data.toString('utf8'))
        }
      })

      upstream.on('close', (code, reason) => {
        if (clientWs.readyState === 1) {
          clientWs.close(code >= 1000 && code < 5000 ? code : 1000, reason.toString('utf8'))
        }
      })

      upstream.on('error', (err) => {
        if (clientWs.readyState === 1) {
          clientWs.send(JSON.stringify({ t: 'output', data: `\r\n[pod terminal connection failed: ${err.message}]\r\n` }))
          clientWs.close(1011, 'Upstream pod terminal error')
        }
      })

      clientWs.on('message', (data) => {
        const text = data.toString('utf8')
        if (upstream.readyState === 1) upstream.send(text)
        else if (upstream.readyState === 0 && pending.length < 64) pending.push(text)
      })

      clientWs.on('close', () => {
        if (upstream.readyState === 0 || upstream.readyState === 1) upstream.close()
      })
    })
    return
  }
  socket.destroy()
})

function broadcast(ev: HarnessEvent | Record<string, unknown>): void {
  trackLiveVisualEvent(ev as Record<string, unknown>)
  const payload = JSON.stringify(ev)
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload)
  }
}

const broadcastMcpState = () => {
  broadcast({
    t: 'mcp_update',
    servers: mcpHub.listConfigured(),
    engineConnectors: capabilityRegistry.listEngineConnectors(relayConfig),
  })
}
mcpHub.onChange(broadcastMcpState)
capabilityRegistry.onChange(broadcastMcpState)

wss.on('connection', (ws: WebSocket) => {
  ws.send(
    JSON.stringify({
      t: 'hello',
      running,
      sessionId,
      engine,
      stats: getStats(sessionId),
      liveState: running ? liveVisualState : null,
    }),
  )
  ws.send(JSON.stringify({ t: 'boot_update', boot: bootState }))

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
      syncMcpContext(health)
      const userText = msg.text.trim()
      const [skills, projectContext] = await Promise.all([getMergedSkills(health), getProjectContext(health)])
      const workspaceCwd = health.isolationMode === 'local-process' ? health.workspaceRoot : undefined
      const system = buildWorkspaceSystemPrompt(health.platform, health.isolationMode, skills, {
        podShell: health.shell,
        projectContext: engine === 'claude-code' && workspaceCwd ? undefined : projectContext,
      })
      const getMcpBridge = () => ({ url: `${HARNESS_INTERNAL_URL}/internal/mcp-bridge`, token: MCP_BRIDGE_TOKEN })
      const stats = getStats(sessionId)

      try {
        if (engine === 'relay') {
          await transcript.append(sessionId, [{ type: 'user', uuid: randomUUID(), ts: Date.now(), text: userText }])
          const relayRes = await runRelayTurn({
            sessionId,
            userText,
            relayConfig,
            relayLog,
            historyGraph,
            trajectoryScorer,
            claudePool,
            podPlatform: health.platform,
            podShell: health.shell,
            podIsolation: health.isolationMode,
            workspaceCwd,
            projectContext,
            pod,
            mcpHub,
            capabilityRegistry,
            skills,
            getMcpBridge,
            stats,
            signal: activeAbort.signal,
            emit: (ev) => broadcast(ev),
          })
          if (relayRes.finalText.trim()) {
            await transcript.append(sessionId, [
              {
                type: 'assistant',
                uuid: randomUUID(),
                ts: Date.now(),
                text: relayRes.finalText,
                model: relayConfig.units.output.model,
              },
            ])
          }
        } else if (engine === 'claude-code') {
          const effectiveClaudeCwd = workspaceCwd && existsSync(workspaceCwd) ? workspaceCwd : CLAUDE_CWD
          await transcript.syncToClaude(sessionId, effectiveClaudeCwd)
          await runClaudeSdkTurn({
            sessionId,
            claudeCwd: effectiveClaudeCwd,
            prompt: userText,
            model: claudeModel || undefined,
            systemPrompt: system.full,
            podShell: health.shell,
            includeLocalPlugins: Boolean(workspaceCwd),
            pod,
            mcpHub,
            skills,
            stats,
            getMcpBridge,
            signal: activeAbort.signal,
            emit: (ev) => broadcast(ev),
          })
          await transcript.syncFromClaude(sessionId, effectiveClaudeCwd)
        } else {
          await transcript.syncFromClaude(sessionId, CLAUDE_CWD)
          await transcript.append(sessionId, [{ type: 'user', uuid: randomUUID(), ts: Date.now(), text: userText }])
          const records = await transcript.read(sessionId)
          const canonical = transcript.toCanonicalMessages(records, config.provider)

          const registry = new ToolRegistry(
            createMinimalTools(health.platform, {
              podShell: health.shell,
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
        void claudePool.queryUsageLimits(true)
        await saveStats(sessionId)
        running = false
        activeAbort = null
      }
    }
  })
})

server.listen(PORT, HOST, () => {
  console.log(`[harness] listening=http://${HOST}:${PORT} pod=${POD_URL} engine=${engine} session=${sessionId.slice(0, 8)}`)
  void runStartupSystemCheck()
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    claudePool.closeAll()
    process.exit(0)
  })
}
