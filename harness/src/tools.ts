import { runLoadSkillLookup } from './claude-catalog.ts'
import type { McpHub } from './mcp-hub.ts'
import type { WorkspaceClient, PodOpResult, PodSkill } from './pod-client.ts'
import type { ProviderToolDef } from './providers/types.ts'

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]!
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost)
      prev = tmp
    }
  }
  return dp[n]!
}

export function resolveSkillByName(skills: PodSkill[], requested: string): { skill?: PodSkill; fuzzyMatched?: boolean } {
  const raw = requested.trim().replace(/^\/+/, '').toLowerCase()
  if (!raw) return {}
  const exact = skills.find((s) => s.name.toLowerCase() === raw)
  if (exact) return { skill: exact }
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const rawNorm = norm(raw)
  const normalized = skills.find((s) => norm(s.name) === rawNorm)
  if (normalized) return { skill: normalized, fuzzyMatched: true }
  let best: PodSkill | undefined
  let bestDist = Infinity
  for (const s of skills) {
    const d = levenshtein(rawNorm, norm(s.name))
    const maxDist = rawNorm.length >= 6 ? 2 : 1
    if (d <= maxDist && d < bestDist) {
      bestDist = d
      best = s
    }
  }
  if (best) return { skill: best, fuzzyMatched: true }
  return {}
}

export type RateLimitWindow = {
  pct: number
  resetsAt?: number
  status?: string
}

export type SessionStats = {
  tokensIn: number
  tokensOut: number
  cacheRead: number
  cacheWrite: number
  cacheHitPct: number
  costUsd: number
  apiCostUsd?: number
  claudeSubCostUsd?: number
  turns: number
  apiMs: number
  model?: string
  context?: { used: number; max: number; pct: number }
  limits: {
    fiveHour?: RateLimitWindow
    weekly?: RateLimitWindow
    weeklyOpus?: RateLimitWindow
  }
}

export type HarnessEvent =
  | { t: 'text_delta'; text: string }
  | { t: 'reasoning_delta'; text: string }
  | { t: 'tool_start'; id: string; name: string; input: Record<string, unknown> }
  | { t: 'tool_done'; id: string; name: string; ok: boolean; output: string; durationMs: number }
  | { t: 'stats'; stats: SessionStats }
  | { t: 'turn_done'; ok: boolean; interrupted?: boolean; error?: string; turns: number; costUsd: number }
  | { t: 'status'; message: string }
  | { t: 'relay_turn_start'; turnId: string; directive: string; maxHandovers: number }
  | {
      t: 'relay_unit_start'
      turnId: string
      tier: 'tier1' | 'tier2' | 'tier3'
      model: string
      effort?: string
      spawnMs: number
      brief: string
    }
  | {
      t: 'relay_handover'
      turnId: string
      from: 'tier1' | 'tier2' | 'tier3'
      to: 'tier1' | 'tier2' | 'tier3'
      hop: number
      maxHops: number
      brief: string
      artifacts: string[]
    }
  | {
      t: 'relay_guard_block'
      turnId: string
      from: 'tier1' | 'tier2' | 'tier3'
      to: 'tier1' | 'tier2' | 'tier3'
      reason: string
    }
  | {
      t: 'relay_unit_done'
      turnId: string
      tier: 'tier1' | 'tier2' | 'tier3'
      status: 'complete' | 'halted'
      durationMs: number
      toolCalls: number
      costUsd: number
    }
  | { t: 'relay_output_start'; turnId: string; model: string; reportPath?: string }
  | {
      t: 'relay_output_done'
      turnId: string
      bubbles: string[]
      rawText: string
      reportPath?: string
      durationMs: number
      costUsd: number
    }

export type ToolContext = {
  pod: WorkspaceClient
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
}

export interface MinimalTool {
  readonly name: string
  readonly aliases?: readonly string[]
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly isConcurrencySafe: boolean
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<PodOpResult>
}

export function createMinimalTools(
  podPlatform: string,
  opts?: {
    podShell?: 'git-bash' | 'powershell' | 'bash'
    mcpHub?: McpHub
    getSkills?: () => PodSkill[]
    getMcpBridge?: () => { url: string; token: string } | undefined
  },
): MinimalTool[] {
  const shell = opts?.podShell ?? (podPlatform === 'win32' ? 'powershell' : 'bash')
  const bashDesc =
    shell === 'git-bash'
      ? 'Execute a Git Bash (POSIX bash) command on Windows inside the user workspace pod (/workspace). Standard bash syntax (&&, pipes, heredocs, rg, sed, curl) works. Prefer Grep or `rg` for recursive search.'
      : shell === 'powershell'
        ? 'Execute a shell command in Windows PowerShell 5.1 inside the user workspace pod (/workspace). Use PowerShell syntax (; to chain, not &&).'
        : 'Execute a shell command in /bin/bash inside the isolated user workspace pod (/workspace).'

  const tools: MinimalTool[] = [
    {
      name: 'Read',
      aliases: ['read_file', 'FileRead'],
      description: 'Read a file or list a directory inside /workspace with line numbers. Always read a file before editing it.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path relative to /workspace (or /workspace/...).' },
          offset: { type: 'number', description: '1-based starting line number.' },
          limit: { type: 'number', description: 'Maximum number of lines to read.' },
        },
        required: ['file_path'],
      },
      isConcurrencySafe: true,
      run: (input, ctx) => ctx.pod.readFile(input, ctx.signal),
    },
    {
      name: 'Write',
      aliases: ['write_file', 'FileWrite'],
      description: 'Create or overwrite a file atomically inside /workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path relative to /workspace.' },
          content: { type: 'string', description: 'Complete file contents to write.' },
        },
        required: ['file_path', 'content'],
      },
      isConcurrencySafe: false,
      run: (input, ctx) => ctx.pod.writeFile(input, ctx.signal),
    },
    {
      name: 'Edit',
      aliases: ['edit_file', 'FileEdit'],
      description: 'Replace an exact string inside a file in /workspace. Fails if old_string is not unique unless replace_all is true.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path relative to /workspace.' },
          old_string: { type: 'string', description: 'Existing text to replace.' },
          new_string: { type: 'string', description: 'Replacement text.' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
      isConcurrencySafe: false,
      run: (input, ctx) => ctx.pod.editFile(input, ctx.signal),
    },
    {
      name: 'Glob',
      aliases: ['find_files'],
      description: 'Find files matching a glob pattern (e.g. "**/*.ts") inside /workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match.' },
          path: { type: 'string', description: 'Optional subdirectory inside /workspace.' },
        },
        required: ['pattern'],
      },
      isConcurrencySafe: true,
      run: (input, ctx) => ctx.pod.glob(input, ctx.signal),
    },
    {
      name: 'Grep',
      aliases: ['grep_search', 'search_files'],
      description: 'Search file contents inside /workspace using regex.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression pattern.' },
          path: { type: 'string', description: 'Optional file or subdirectory inside /workspace.' },
          glob: { type: 'string', description: 'Optional filename glob filter (e.g. "*.ts").' },
          '-i': { type: 'boolean', description: 'Case-insensitive search.' },
          output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
          head_limit: { type: 'number', description: 'Max lines to return (default 100).' },
        },
        required: ['pattern'],
      },
      isConcurrencySafe: true,
      run: (input, ctx) => ctx.pod.grep(input, ctx.signal),
    },
    {
      name: 'Bash',
      aliases: ['shell', 'run_command'],
      description: bashDesc,
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute inside the workspace pod.' },
          cwd: { type: 'string', description: 'Optional working directory inside /workspace.' },
          timeout: { type: 'number', description: 'Timeout in ms (default 120000).' },
        },
        required: ['command'],
      },
      isConcurrencySafe: false,
      run: (input, ctx) => ctx.pod.exec(input, ctx.signal),
    },
    {
      name: 'sandbox_run',
      aliases: ['script_run'],
      description:
        'Write and run a script (js, ts, python, powershell, bash, rust, c) inside the isolated workspace pod. Defaults to run_in_background: true (waits ~2s; if still running, returns log file path for Read). If MCP is configured, CERBERUS_MCP_URL + Bearer CERBERUS_MCP_TOKEN are injected.',
      inputSchema: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: ['js', 'ts', 'python', 'powershell', 'bash', 'rust', 'c'] },
          code: { type: 'string', description: 'Complete script source code.' },
          args: { type: 'array', items: { type: 'string' }, description: 'Optional CLI arguments.' },
          run_in_background: { type: 'boolean', description: 'Default true. Backgrounds after 2s grace window.' },
          timeout_ms: { type: 'number', description: 'Timeout in ms (default 600000).' },
          description: { type: 'string', description: 'Short summary of what the script does.' },
        },
        required: ['language', 'code'],
      },
      isConcurrencySafe: false,
      run: (input, ctx) => {
        const bridge = opts?.getMcpBridge?.()
        return ctx.pod.sandboxRun(
          {
            ...input,
            ...(bridge ? { mcp_bridge_url: bridge.url, mcp_bridge_token: bridge.token } : {}),
          },
          ctx.signal,
        )
      },
    },
    {
      name: 'load_skill',
      aliases: ['Skill'],
      description:
        'Load the full instructions of an installed skill or command (workspace, nested sub-repo, Claude plugin, or global) by exact name, OR search all installed skills by keyword using query.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill/command name to load (e.g. fde-workflow, find-convo, ponytail:plan).' },
          skill: { type: 'string', description: 'Alias for name.' },
          query: { type: 'string', description: 'Keyword/topic query to search across all installed skills (names, descriptions, and bodies).' },
        },
      },
      isConcurrencySafe: true,
      async run(input) {
        const skills = opts?.getSkills?.() ?? []
        return runLoadSkillLookup(skills, input)
      },
    },
  ]

  if (opts?.mcpHub) {
    const hub = opts.mcpHub
    tools.push(
      {
        name: 'mcp_discover',
        aliases: ['ListMcpResources'],
        description: 'Discover configured MCP servers and compact tool signatures so you can call them via mcp_run.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional keyword or server name filter.' },
          },
        },
        isConcurrencySafe: true,
        async run(input) {
          const q = typeof input.query === 'string' ? input.query : undefined
          return { output: await hub.discover(q) }
        },
      },
      {
        name: 'mcp_run',
        aliases: ['stateful_mcp_run'],
        description: 'Call a tool on a configured MCP server with structured JSON arguments.',
        inputSchema: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'MCP server name from mcp_discover.' },
            tool: { type: 'string', description: 'Exact MCP tool name.' },
            args: { type: 'object', description: 'Tool arguments object (default {}).' },
            timeout_ms: { type: 'number', description: 'Optional timeout in ms.' },
          },
          required: ['server', 'tool'],
        },
        isConcurrencySafe: false,
        async run(input) {
          const server = typeof input.server === 'string' ? input.server.trim() : ''
          const tool = typeof input.tool === 'string' ? input.tool.trim() : ''
          if (!server || !tool) return { output: 'server and tool are required.', isError: true }
          const args =
            input.args && typeof input.args === 'object' && !Array.isArray(input.args)
              ? (input.args as Record<string, unknown>)
              : {}
          const timeoutMs = typeof input.timeout_ms === 'number' ? input.timeout_ms : undefined
          const res = await hub.callDirect({ server, tool, args, timeoutMs })
          const body = res.ok
            ? typeof res.value === 'string'
              ? res.value
              : JSON.stringify(res.value, null, 2)
            : `Error (${res.durationMs}ms): ${res.error ?? 'Unknown failure'}`
          return { output: body, isError: !res.ok }
        },
      },
    )
  }

  return tools
}

export class ToolRegistry {
  private byName = new Map<string, MinimalTool>()
  private aliases = new Map<string, string>()

  constructor(tools: MinimalTool[] = []) {
    for (const t of tools) this.register(t)
  }

  register(tool: MinimalTool): void {
    this.byName.set(tool.name, tool)
    for (const a of tool.aliases ?? []) {
      this.aliases.set(a.toLowerCase(), tool.name)
    }
  }

  resolve(name: string): MinimalTool | undefined {
    const direct = this.byName.get(name)
    if (direct) return direct
    const aliased = this.aliases.get(name.toLowerCase())
    if (aliased) return this.byName.get(aliased)
    for (const [k, v] of this.byName) {
      if (k.toLowerCase() === name.toLowerCase()) return v
    }
    return undefined
  }

  toProviderDefs(): ProviderToolDef[] {
    return [...this.byName.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))
  }

  listNames(): string[] {
    return [...this.byName.keys()]
  }
}

export type QueuedToolCall = {
  id: string
  name: string
  input: Record<string, unknown>
  malformed?: boolean
  parseError?: string
}

export type ExecutedToolOutcome = {
  id: string
  name: string
  input: Record<string, unknown>
  output: string
  isError: boolean
  images?: PodOpResult['images']
  durationMs: number
}

type Slot = {
  call: QueuedToolCall
  tool?: MinimalTool
  concurrencySafe: boolean
  started: boolean
  done: boolean
  promise?: Promise<ExecutedToolOutcome>
}

/**
 * Adapted from waifufy-code's StreamingToolExecutor:
 * - Concurrency-safe read-only tools execute immediately in parallel.
 * - Mutating tools (Write, Edit, Bash) drain prior calls and run sequentially.
 */
export class StreamingToolExecutor {
  private slots: Slot[] = []
  private registry: ToolRegistry
  private ctx: ToolContext
  private processing = false

  constructor(registry: ToolRegistry, ctx: ToolContext) {
    this.registry = registry
    this.ctx = ctx
  }

  enqueue(call: QueuedToolCall): void {
    const tool = this.registry.resolve(call.name)
    const concurrencySafe = Boolean(tool && !call.malformed && tool.isConcurrencySafe)
    this.slots.push({ call, tool, concurrencySafe, started: false, done: false })
    this.pump()
  }

  private pump(): void {
    if (this.processing) return
    this.processing = true
    try {
      for (let i = 0; i < this.slots.length; i++) {
        const slot = this.slots[i]!
        if (slot.done) continue
        if (slot.started) {
          if (!slot.concurrencySafe) break
          continue
        }
        if (!slot.concurrencySafe) {
          const anyPriorRunning = this.slots.slice(0, i).some((s) => !s.done)
          if (anyPriorRunning) break
          this.startSlot(slot)
          break
        }
        const priorExclusivePending = this.slots.slice(0, i).some((s) => !s.done && !s.concurrencySafe)
        if (priorExclusivePending) break
        this.startSlot(slot)
      }
    } finally {
      this.processing = false
    }
  }

  private startSlot(slot: Slot): void {
    slot.started = true
    slot.promise = this.executeOne(slot).then((outcome) => {
      slot.done = true
      this.pump()
      return outcome
    })
  }

  private async executeOne(slot: Slot): Promise<ExecutedToolOutcome> {
    const startedAt = Date.now()
    const { call, tool } = slot
    const canonicalName = tool?.name ?? call.name

    this.ctx.emit({ t: 'tool_start', id: call.id, name: canonicalName, input: call.input })

    const finish = (res: PodOpResult): ExecutedToolOutcome => {
      const durationMs = Date.now() - startedAt
      const isError = res.isError === true
      const clipped = res.output.length > 2400 ? `${res.output.slice(0, 2400)}\n... [truncated]` : res.output
      this.ctx.emit({ t: 'tool_done', id: call.id, name: canonicalName, ok: !isError, output: clipped, durationMs })
      return {
        id: call.id,
        name: canonicalName,
        input: call.input,
        output: res.output,
        isError,
        ...(res.images?.length ? { images: res.images } : {}),
        durationMs,
      }
    }

    if (call.malformed) {
      return finish({ output: `Malformed JSON arguments for ${call.name}: ${call.parseError ?? 'invalid JSON'}`, isError: true })
    }
    if (!tool) {
      return finish({
        output: `Unknown tool "${call.name}". Available tools: ${this.registry.listNames().join(', ')}.`,
        isError: true,
      })
    }

    try {
      const res = await tool.run(call.input, this.ctx)
      return finish(res)
    } catch (e) {
      return finish({ output: e instanceof Error ? e.message : String(e), isError: true })
    }
  }

  async drain(): Promise<ExecutedToolOutcome[]> {
    this.pump()
    const out: ExecutedToolOutcome[] = []
    for (const slot of this.slots) {
      if (!slot.promise) this.pump()
      if (slot.promise) out.push(await slot.promise)
    }
    return out
  }
}
