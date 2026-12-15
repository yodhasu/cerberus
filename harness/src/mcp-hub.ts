import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'

export type McpServerConfig =
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string>; disabled?: boolean }
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string; disabled?: boolean }

export type McpToolInfo = {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

type ServerSlot = {
  name: string
  config: McpServerConfig
  client?: Client
  connecting?: Promise<void>
  status: 'connected' | 'disconnected' | 'failed' | 'disabled'
  tools: McpToolInfo[]
  error?: string
}

function formatSchemaKeys(schema?: Record<string, unknown>): string {
  const props = schema && typeof schema.properties === 'object' && schema.properties ? (schema.properties as Record<string, unknown>) : {}
  const req = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : [])
  const keys = Object.keys(props)
  if (!keys.length) return '{}'
  return `{ ${keys.map((k) => `${k}${req.has(k) ? '' : '?'}`).join(', ')} }`
}

export class McpHub {
  private configPath: string
  private slots = new Map<string, ServerSlot>()

  constructor(harnessDataDir: string) {
    this.configPath = join(harnessDataDir, 'mcp.json')
    this.refresh()
  }

  refresh(): void {
    if (!existsSync(this.configPath)) return
    let parsed: { mcpServers?: Record<string, Record<string, unknown>> }
    try {
      parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as typeof parsed
    } catch {
      return
    }
    const servers = parsed.mcpServers ?? {}
    for (const [name, raw] of Object.entries(servers)) {
      if (!raw || typeof raw !== 'object') continue
      const disabled = raw.disabled === true
      let cfg: McpServerConfig | undefined
      if (typeof raw.url === 'string' && raw.url.trim()) {
        cfg = {
          type: raw.type === 'sse' ? 'sse' : 'http',
          url: raw.url.trim(),
          headers: raw.headers && typeof raw.headers === 'object' ? (raw.headers as Record<string, string>) : undefined,
          disabled,
        }
      } else if (typeof raw.command === 'string' && raw.command.trim()) {
        cfg = {
          type: 'stdio',
          command: raw.command.trim(),
          args: Array.isArray(raw.args) ? raw.args.map(String) : [],
          env: raw.env && typeof raw.env === 'object' ? (raw.env as Record<string, string>) : undefined,
          cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
          disabled,
        }
      }
      if (!cfg) continue
      const prev = this.slots.get(name)
      if (prev) {
        prev.config = cfg
      } else {
        this.slots.set(name, {
          name,
          config: cfg,
          status: disabled ? 'disabled' : 'disconnected',
          tools: [],
        })
      }
    }
  }

  listConfigured(): { name: string; status: ServerSlot['status']; toolCount: number; error?: string }[] {
    this.refresh()
    return [...this.slots.values()].map((s) => ({
      name: s.name,
      status: s.status,
      toolCount: s.tools.length,
      ...(s.error ? { error: s.error } : {}),
    }))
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
            cwd: t.cwd,
            stderr: 'pipe',
          })
          await withTimeout(client.connect(transport), 10_000, `connect ${slot.name}`)
        } else if (t.type === 'sse') {
          const transport = new SSEClientTransport(new URL(t.url), t.headers ? { requestInit: { headers: t.headers } } : undefined)
          await withTimeout(client.connect(transport), 10_000, `connect ${slot.name}`)
        } else {
          const url = new URL(t.url)
          try {
            const transport = new StreamableHTTPClientTransport(url, t.headers ? { requestInit: { headers: t.headers } } : undefined)
            await withTimeout(client.connect(transport), 10_000, `connect ${slot.name}`)
          } catch {
            const transport = new SSEClientTransport(url, t.headers ? { requestInit: { headers: t.headers } } : undefined)
            await withTimeout(client.connect(transport), 10_000, `connect ${slot.name}`)
          }
        }
        const listed = await withTimeout(client.listTools(), 10_000, `listTools ${slot.name}`)
        slot.client = client
        slot.status = 'connected'
        slot.error = undefined
        slot.tools = (listed.tools ?? []).map((x) => ({
          name: x.name,
          description: x.description,
          inputSchema: x.inputSchema as Record<string, unknown> | undefined,
        }))
      } catch (e) {
        slot.status = 'failed'
        slot.error = e instanceof Error ? e.message : String(e)
      } finally {
        slot.connecting = undefined
      }
    })()

    await slot.connecting
    if (slot.status !== 'connected' || !slot.client) {
      throw new Error(slot.error || `MCP server "${slot.name}" failed to connect.`)
    }
    return slot
  }

  async discover(query?: string): Promise<string> {
    this.refresh()
    const all = [...this.slots.values()].filter((s) => !s.config.disabled)
    if (!all.length) {
      return `No MCP servers configured. Add servers to ${this.configPath} (format: { "mcpServers": { "name": { "url": "..." } } }).`
    }
    const q = query?.trim().toLowerCase() || ''
    const sections: string[] = []
    for (const slot of all) {
      if (q && !slot.name.toLowerCase().includes(q) && slot.tools.length === 0) {
        await this.ensureConnected(slot.name).catch(() => {})
      } else if (slot.status === 'disconnected') {
        await this.ensureConnected(slot.name).catch(() => {})
      }
      if (slot.status === 'failed') {
        sections.push(`## ${slot.name} (failed: ${slot.error})`)
        continue
      }
      const matching = q
        ? slot.tools.filter((t) => slot.name.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q))
        : slot.tools
      if (!matching.length) continue
      const lines = matching.map((t) => `- ${t.name}(${formatSchemaKeys(t.inputSchema)})${t.description ? ` — ${t.description.slice(0, 120)}` : ''}`)
      sections.push(`## ${slot.name}\n${lines.join('\n')}`)
    }
    return sections.length ? sections.join('\n\n') : `No MCP tools matched "${query}".`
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
