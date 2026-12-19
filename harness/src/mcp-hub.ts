import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { discoverClaudePluginMcpServers, getClaudeConfigDirs } from './claude-plugins.ts'

export type McpServerConfig =
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string>; disabled?: boolean }
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string; disabled?: boolean }

export type McpServerSource = 'cerberus' | 'workspace' | 'claude-user'

export type McpToolInfo = {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export type McpSlotStatus = 'connected' | 'connecting' | 'disconnected' | 'failed' | 'needs-auth' | 'disabled'

type ServerSlot = {
  name: string
  source: McpServerSource
  config: McpServerConfig
  client?: Client
  connecting?: Promise<void>
  status: McpSlotStatus
  tools: McpToolInfo[]
  error?: string
}

function isAuthErrorMessage(msg: string): boolean {
  return /\b(401|403|unauthorized|forbidden|oauth|auth(?:entication|orization)?\s+required|invalid[_\s-]?token|needs[_\s-]?auth)\b/i.test(
    msg,
  )
}

const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'archive', 'temp', '_wt', '.cerberus'])

function formatSchemaKeys(schema?: Record<string, unknown>): string {
  const props = schema && typeof schema.properties === 'object' && schema.properties ? (schema.properties as Record<string, unknown>) : {}
  const req = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : [])
  const keys = Object.keys(props)
  if (!keys.length) return '{}'
  return `{ ${keys.map((k) => `${k}${req.has(k) ? '' : '?'}`).join(', ')} }`
}

function normalizePathKey(p: string): string {
  return resolve(p).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

function parseRawServerConfig(raw: unknown): McpServerConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const disabled = obj.disabled === true
  if (typeof obj.url === 'string' && obj.url.trim()) {
    const rawType = typeof obj.type === 'string' ? obj.type.toLowerCase() : 'http'
    return {
      type: rawType === 'sse' ? 'sse' : 'http',
      url: obj.url.trim(),
      headers: obj.headers && typeof obj.headers === 'object' ? (obj.headers as Record<string, string>) : undefined,
      disabled,
    }
  }
  if (typeof obj.command === 'string' && obj.command.trim()) {
    return {
      type: 'stdio',
      command: obj.command.trim(),
      args: Array.isArray(obj.args) ? obj.args.map(String) : [],
      env: obj.env && typeof obj.env === 'object' ? (obj.env as Record<string, string>) : undefined,
      cwd: typeof obj.cwd === 'string' ? obj.cwd : undefined,
      disabled,
    }
  }
  return undefined
}

function readMcpServersFromFile(filePath: string): Record<string, McpServerConfig> {
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { mcpServers?: Record<string, unknown> }
    const out: Record<string, McpServerConfig> = {}
    for (const [name, raw] of Object.entries(parsed.mcpServers ?? {})) {
      const cfg = parseRawServerConfig(raw)
      if (cfg) out[name] = cfg
    }
    return out
  } catch {
    return {}
  }
}

function readClaudeUserMcpServers(workspaceRoot?: string): Record<string, McpServerConfig> {
  const home = homedir()
  const out: Record<string, McpServerConfig> = {}
  const claudeDirs = getClaudeConfigDirs()

  // 1. settings.json & mcp.json inside CLAUDE_CONFIG_DIR (and ~/.claude fallback)
  for (const dir of claudeDirs) {
    Object.assign(out, readMcpServersFromFile(join(dir, 'settings.json')))
    Object.assign(out, readMcpServersFromFile(join(dir, 'mcp.json')))
  }

  // 2. .claude.json inside CLAUDE_CONFIG_DIR, parent of CLAUDE_CONFIG_DIR, and ~/.claude.json
  const claudeJsonCandidates = new Set<string>([join(home, '.claude.json')])
  for (const dir of claudeDirs) {
    claudeJsonCandidates.add(join(dir, '.claude.json'))
    claudeJsonCandidates.add(join(dirname(dir), '.claude.json'))
  }
  for (const claudeJsonPath of claudeJsonCandidates) {
    if (!existsSync(claudeJsonPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(claudeJsonPath, 'utf8')) as {
        mcpServers?: Record<string, unknown>
        projects?: Record<string, { mcpServers?: Record<string, unknown> }>
      }
      for (const [name, raw] of Object.entries(parsed.mcpServers ?? {})) {
        const cfg = parseRawServerConfig(raw)
        if (cfg) out[name] = cfg
      }
      if (workspaceRoot && parsed.projects && typeof parsed.projects === 'object') {
        const targetNorm = normalizePathKey(workspaceRoot)
        for (const [projPath, projData] of Object.entries(parsed.projects)) {
          if (!projData?.mcpServers) continue
          if (normalizePathKey(projPath) === targetNorm) {
            for (const [name, raw] of Object.entries(projData.mcpServers)) {
              const cfg = parseRawServerConfig(raw)
              if (cfg) out[name] = cfg
            }
          }
        }
      }
    } catch {
      // ignore malformed claude config
    }
  }

  // 3. Enabled Claude Code plugins' `.mcp.json` servers (with ${CLAUDE_PLUGIN_ROOT} expanded)
  for (const [name, raw] of Object.entries(discoverClaudePluginMcpServers())) {
    if (out[name]) continue
    const cfg = parseRawServerConfig(raw)
    if (cfg) out[name] = cfg
  }

  return out
}

function readWorkspaceMcpServers(workspaceRoot: string): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {}
  const root = resolve(workspaceRoot)
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return
    Object.assign(out, readMcpServersFromFile(join(dir, '.mcp.json')))
    Object.assign(out, readMcpServersFromFile(join(dir, '.claude', 'mcp.json')))
    if (depth === 2) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_SCAN_DIRS.has(e.name)) continue
      walk(join(dir, e.name), depth + 1)
    }
  }
  walk(root, 0)
  return out
}

function configsEqual(a: McpServerConfig, b: McpServerConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export class McpHub {
  private configPath: string
  private slots = new Map<string, ServerSlot>()
  private listeners = new Set<() => void>()
  private workspaceRoot?: string
  private includeUserMcp = false

  constructor(harnessDataDir: string) {
    this.configPath = join(harnessDataDir, 'mcp.json')
    this.refresh()
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // ignore listener error
      }
    }
  }

  setWorkspaceContext(opts: { workspaceRoot?: string; includeUserMcp?: boolean }): void {
    const nextWs = opts.workspaceRoot ? resolve(opts.workspaceRoot) : undefined
    const nextUser = opts.includeUserMcp === true && process.env.CERBERUS_INHERIT_CLAUDE_MCP !== '0'
    const changed = nextWs !== this.workspaceRoot || nextUser !== this.includeUserMcp
    this.workspaceRoot = nextWs
    this.includeUserMcp = nextUser
    if (changed) this.refresh()
  }

  refresh(): void {
    // Merge order (later overrides earlier):
    // 1. User Claude CLI config (~/.claude.json + ~/.claude/settings.json) in local mode
    // 2. Workspace .mcp.json / sub-repo .mcp.json
    // 3. Cerberus managed data/harness/mcp.json (highest priority)
    const merged = new Map<string, { cfg: McpServerConfig; source: McpServerSource }>()

    if (this.includeUserMcp) {
      for (const [name, cfg] of Object.entries(readClaudeUserMcpServers(this.workspaceRoot))) {
        merged.set(name, { cfg, source: 'claude-user' })
      }
    }

    if (this.workspaceRoot && existsSync(this.workspaceRoot)) {
      for (const [name, cfg] of Object.entries(readWorkspaceMcpServers(this.workspaceRoot))) {
        merged.set(name, { cfg, source: 'workspace' })
      }
    }

    for (const [name, cfg] of Object.entries(readMcpServersFromFile(this.configPath))) {
      merged.set(name, { cfg, source: 'cerberus' })
    }

    // Drop servers that are no longer configured anywhere
    for (const existingName of [...this.slots.keys()]) {
      if (!merged.has(existingName)) {
        const old = this.slots.get(existingName)
        try {
          void old?.client?.close()
        } catch {
          // ignore
        }
        this.slots.delete(existingName)
      }
    }

    for (const [name, { cfg, source }] of merged.entries()) {
      const prev = this.slots.get(name)
      if (prev) {
        if (!configsEqual(prev.config, cfg)) {
          try {
            void prev.client?.close()
          } catch {
            // ignore
          }
          prev.client = undefined
          prev.tools = []
          prev.status = cfg.disabled ? 'disabled' : 'disconnected'
        }
        prev.config = cfg
        prev.source = source
      } else {
        this.slots.set(name, {
          name,
          source,
          config: cfg,
          status: cfg.disabled ? 'disabled' : 'disconnected',
          tools: [],
        })
      }
    }
  }

  getConfiguredNames(): string[] {
    this.refresh()
    return [...this.slots.values()].filter((s) => !s.config.disabled).map((s) => s.name)
  }

  listConfigured(): {
    name: string
    source: McpServerSource
    type: McpServerConfig['type']
    disabled: boolean
    status: ServerSlot['status']
    toolCount: number
    tools: Array<{ name: string; description?: string }>
    target: string
    error?: string
  }[] {
    this.refresh()
    return [...this.slots.values()].map((s) => ({
      name: s.name,
      source: s.source,
      type: s.config.type,
      disabled: s.config.disabled === true,
      status: s.status,
      toolCount: s.tools.length,
      tools: s.tools.map((t) => ({ name: t.name, description: t.description })),
      // Never expose raw env/headers credentials — only command/args or endpoint URL
      target: s.config.type === 'stdio' ? `${s.config.command} ${(s.config.args ?? []).join(' ')}`.trim() : s.config.url,
      ...(s.error ? { error: s.error } : {}),
    }))
  }

  getConfigPath(): string {
    return this.configPath
  }

  readRawConfig(): Record<string, McpServerConfig> {
    return readMcpServersFromFile(this.configPath)
  }

  upsertServer(name: string, cfg: McpServerConfig): void {
    const clean = name.trim()
    if (!clean) throw new Error('MCP server name is required')
    const cur = this.readRawConfig()
    cur[clean] = cfg
    mkdirSync(dirname(this.configPath), { recursive: true })
    writeFileSync(this.configPath, JSON.stringify({ mcpServers: cur }, null, 2), 'utf8')
    const old = this.slots.get(clean)
    if (old?.client) {
      try {
        void old.client.close()
      } catch {
        // ignore
      }
      old.client = undefined
      old.status = cfg.disabled ? 'disabled' : 'disconnected'
      old.tools = []
    }
    this.refresh()
  }

  removeServer(name: string): void {
    const cur = this.readRawConfig()
    delete cur[name]
    mkdirSync(dirname(this.configPath), { recursive: true })
    writeFileSync(this.configPath, JSON.stringify({ mcpServers: cur }, null, 2), 'utf8')
    this.refresh()
  }

  async ensureConnected(serverName: string): Promise<ServerSlot> {
    this.refresh()
    const slot = this.slots.get(serverName) ?? [...this.slots.values()].find((s) => s.name.toLowerCase() === serverName.toLowerCase())
    if (!slot) {
      throw new Error(`Unknown MCP server "${serverName}". Configure servers in ${this.configPath}. Available: ${[...this.slots.keys()].join(', ') || '(none)'}`)
    }
    if (slot.config.disabled) throw new Error(`MCP server "${slot.name}" is disabled.`)
    if (slot.client && slot.status === 'connected') return slot
    if (slot.connecting) {
      await slot.connecting
      if (slot.status === 'connected' && slot.client) return slot
      throw new Error(slot.error || `MCP server "${slot.name}" failed to connect.`)
    }

    slot.status = 'connecting'
    slot.error = undefined
    this.notify()

    slot.connecting = (async () => {
      try {
        const client = new Client({ name: 'project-cerberus', version: '0.1.0' }, { capabilities: {} })
        const t = slot.config
        const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
          Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms))])

        if (t.type === 'stdio') {
          const transport = new StdioClientTransport({
            command: t.command,
            args: t.args ?? [],
            env: { ...(process.env as Record<string, string>), ...(t.env ?? {}) },
            cwd: t.cwd || this.workspaceRoot,
            stderr: 'pipe',
          })
          await withTimeout(client.connect(transport), 12_000, `connect ${slot.name}`)
        } else if (t.type === 'sse') {
          const transport = new SSEClientTransport(new URL(t.url), t.headers ? { requestInit: { headers: t.headers } } : undefined)
          await withTimeout(client.connect(transport), 12_000, `connect ${slot.name}`)
        } else {
          const url = new URL(t.url)
          try {
            const transport = new StreamableHTTPClientTransport(url, t.headers ? { requestInit: { headers: t.headers } } : undefined)
            await withTimeout(client.connect(transport), 12_000, `connect ${slot.name}`)
          } catch (firstErr) {
            const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr)
            if (isAuthErrorMessage(firstMsg)) throw firstErr
            const transport = new SSEClientTransport(url, t.headers ? { requestInit: { headers: t.headers } } : undefined)
            await withTimeout(client.connect(transport), 12_000, `connect ${slot.name}`)
          }
        }
        const listed = await withTimeout(client.listTools(), 12_000, `listTools ${slot.name}`)
        slot.client = client
        slot.status = 'connected'
        slot.error = undefined
        slot.tools = (listed.tools ?? []).map((x) => ({
          name: x.name,
          description: x.description,
          inputSchema: x.inputSchema as Record<string, unknown> | undefined,
        }))
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        slot.status = isAuthErrorMessage(msg) ? 'needs-auth' : 'failed'
        slot.error = msg
      } finally {
        slot.connecting = undefined
        this.notify()
      }
    })()

    await slot.connecting
    if ((slot.status as McpSlotStatus) !== 'connected' || !slot.client) {
      throw new Error(slot.error || `MCP server "${slot.name}" failed to connect.`)
    }
    return slot
  }

  async connectAll(forceRetry = false): Promise<void> {
    this.refresh()
    const targets = [...this.slots.values()].filter((s) => {
      if (s.config.disabled) return false
      if (s.status === 'connected' || s.status === 'connecting') return false
      if (!forceRetry && (s.status === 'failed' || s.status === 'needs-auth')) return false
      return true
    })
    if (!targets.length) return
    await Promise.allSettled(targets.map((s) => this.ensureConnected(s.name)))
  }

  async discover(query?: string): Promise<string> {
    this.refresh()
    const all = [...this.slots.values()].filter((s) => !s.config.disabled)
    if (!all.length) {
      return `No MCP servers configured. Add servers to ${this.configPath} (format: { "mcpServers": { "name": { "url": "..." } } }).`
    }
    const q = query?.trim().toLowerCase() || ''
    const isWildcard = !q || q === '*' || q === 'all'
    // Connect needed servers in parallel so slow/offline servers don't stall discovery
    const toConnect = all.filter((slot) => {
      const nameMatches = isWildcard || slot.name.toLowerCase().includes(q)
      return slot.status === 'disconnected' && (isWildcard || nameMatches || slot.tools.length === 0)
    })
    if (toConnect.length) {
      await Promise.allSettled(toConnect.map((s) => this.ensureConnected(s.name)))
    }
    const sections: string[] = []
    for (const slot of all) {
      const nameMatches = isWildcard || slot.name.toLowerCase().includes(q)
      if (slot.status === 'failed') {
        if (nameMatches) {
          sections.push(`## ${slot.name} [${slot.source}] (failed: ${slot.error})`)
        }
        continue
      }
      const matching = isWildcard
        ? slot.tools
        : slot.tools.filter((t) => slot.name.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q))
      if (!matching.length) continue
      const lines = matching.map((t) => `- ${t.name}(${formatSchemaKeys(t.inputSchema)})${t.description ? ` — ${t.description.slice(0, 120)}` : ''}`)
      sections.push(`## ${slot.name} [${slot.source}]\n${lines.join('\n')}`)
    }
    return sections.length ? sections.join('\n\n') : `No MCP tools matched "${query}". Configured servers: ${all.map((s) => s.name).join(', ')}`
  }

  async callDirect(opts: {
    server: string
    tool: string
    args?: Record<string, unknown>
    timeoutMs?: number
  }): Promise<{ ok: boolean; value?: unknown; error?: string; durationMs: number }> {
    const startedAt = Date.now()
    try {
      const slot = await this.ensureConnected(opts.server)
      const res = await slot.client!.callTool(
        { name: opts.tool, arguments: opts.args ?? {} },
        undefined,
        { timeout: opts.timeoutMs ?? 120_000 },
      )
      const durationMs = Date.now() - startedAt
      if (res.isError) {
        return { ok: false, error: JSON.stringify(res.content), durationMs }
      }
      return { ok: true, value: res.content, durationMs }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), durationMs: Date.now() - startedAt }
    }
  }
}
