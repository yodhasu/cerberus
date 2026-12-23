import { mkdir } from 'node:fs/promises'
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { runLoadSkillLookup } from './claude-catalog.ts'
import { getLocalDirPluginsForSdk } from './claude-plugins.ts'
import { resolveClaudeExecutable } from './claude-auth.ts'
import type { McpHub } from './mcp-hub.ts'
import type { PodSkill, WorkspaceClient } from './pod-client.ts'
import type { HarnessEvent, RateLimitWindow, SessionStats } from './tools.ts'
import { findClaudeTranscriptFile } from './transcript.ts'

const DISABLED_BUILTIN_TOOLS = [
  'Bash',
  'PowerShell',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
]

function toSdkTextResult(res: { output: string; isError?: boolean; images?: Array<{ mediaType: string; data: string }> }) {
  const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
    { type: 'text', text: res.output },
  ]
  if (res.images?.length) {
    for (const img of res.images) {
      content.push({ type: 'image', data: img.data, mimeType: img.mediaType })
    }
  }
  return { content, isError: res.isError === true }
}

function calcCacheHit(tokensIn: number, cacheRead: number, cacheWrite: number): number {
  const denom = tokensIn + cacheRead + cacheWrite
  return denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0
}

/**
 * Runs a turn using the official @anthropic-ai/claude-agent-sdk (Claude subscription login),
 * with ALL built-in local host tools disabled and ALL workspace tools routed into the isolated pod-agent.
 * Also reports live token usage, cache hit rate, context %, and 5h/weekly Claude plan limits.
 */
export async function runClaudeSdkTurn(opts: {
  sessionId: string
  claudeCwd: string
  prompt: string
  model?: string
  systemPrompt: string
  podShell?: 'git-bash' | 'powershell' | 'bash'
  includeLocalPlugins?: boolean
  pod: WorkspaceClient
  mcpHub: McpHub
  skills: PodSkill[]
  stats: SessionStats
  getMcpBridge: () => { url: string; token: string } | undefined
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
}): Promise<{ ok: boolean; interrupted: boolean; costUsd: number; turns: number; error?: string }> {
  await mkdir(opts.claudeCwd, { recursive: true })
  const shell = opts.podShell ?? (process.platform === 'win32' ? 'powershell' : 'bash')
  const extraPlugins = opts.includeLocalPlugins ? getLocalDirPluginsForSdk() : []

  const wrap = async (
    name: string,
    input: Record<string, unknown>,
    fn: () => Promise<{ output: string; isError?: boolean; images?: Array<{ mediaType: string; data: string }> }>,
  ) => {
    const id = `sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const startedAt = Date.now()
    opts.emit({ t: 'tool_start', id, name, input })
    try {
      const res = await fn()
      const durationMs = Date.now() - startedAt
      const clipped = res.output.length > 2400 ? `${res.output.slice(0, 2400)}\n... [truncated]` : res.output
      opts.emit({ t: 'tool_done', id, name, ok: !res.isError, output: clipped, durationMs })
      return toSdkTextResult(res)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      opts.emit({ t: 'tool_done', id, name, ok: false, output: msg, durationMs: Date.now() - startedAt })
      return toSdkTextResult({ output: msg, isError: true })
    }
  }

  const workspaceServer = createSdkMcpServer({
    name: 'workspace',
    version: '1.0.0',
    tools: [
      tool(
        'Read',
        'Read a file or list a directory inside /workspace with line numbers.',
        { file_path: z.string(), offset: z.number().optional(), limit: z.number().optional() },
        (args) => wrap('Read', args, () => opts.pod.readFile(args, opts.signal)),
      ),
      tool(
        'Write',
        'Create or overwrite a file atomically inside /workspace.',
        { file_path: z.string(), content: z.string() },
        (args) => wrap('Write', args, () => opts.pod.writeFile(args, opts.signal)),
      ),
      tool(
        'Edit',
        'Replace an exact string inside a file in /workspace.',
        {
          file_path: z.string(),
          old_string: z.string(),
          new_string: z.string(),
          replace_all: z.boolean().optional(),
        },
        (args) => wrap('Edit', args, () => opts.pod.editFile(args, opts.signal)),
      ),
      tool(
        'Glob',
        'Find files matching a glob pattern inside /workspace.',
        { pattern: z.string(), path: z.string().optional() },
        (args) => wrap('Glob', args, () => opts.pod.glob(args, opts.signal)),
      ),
      tool(
        'Grep',
        'Search file contents inside /workspace using regex.',
        {
          pattern: z.string(),
          path: z.string().optional(),
          glob: z.string().optional(),
          output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
          head_limit: z.number().optional(),
        },
        (args) => wrap('Grep', args, () => opts.pod.grep(args, opts.signal)),
      ),
      tool(
        'Bash',
        shell === 'git-bash'
          ? 'Execute a POSIX Git Bash command inside the isolated /workspace pod (&&, pipes, rg, sed, awk, git, node, python). Prefer the Grep tool or `rg` for recursive search.'
          : shell === 'powershell'
            ? 'Execute a PowerShell command inside the isolated /workspace pod.'
            : 'Execute a bash shell command inside the isolated /workspace pod.',
        { command: z.string(), cwd: z.string().optional(), timeout: z.number().optional() },
        (args) => wrap('Bash', args, () => opts.pod.exec(args, opts.signal)),
      ),
      tool(
        'sandbox_run',
        'Write and run a script (js, ts, python, powershell, bash, rust, c) inside the isolated /workspace pod.',
        {
          language: z.enum(['js', 'ts', 'python', 'powershell', 'bash', 'rust', 'c']),
          code: z.string(),
          args: z.array(z.string()).optional(),
          run_in_background: z.boolean().optional(),
          timeout_ms: z.number().optional(),
          description: z.string().optional(),
        },
        (args) => {
          const bridge = opts.getMcpBridge()
          return wrap('sandbox_run', args, () =>
            opts.pod.sandboxRun(
              { ...args, ...(bridge ? { mcp_bridge_url: bridge.url, mcp_bridge_token: bridge.token } : {}) },
              opts.signal,
            ),
          )
        },
      ),
      tool(
        'load_skill',
        'Load the full instructions of any workspace, nested sub-repo, plugin, or global skill by name, or search by keyword using query.',
        {
          name: z.string().optional(),
          skill: z.string().optional(),
          query: z.string().optional(),
        },
        (args) => wrap('load_skill', args, async () => runLoadSkillLookup(opts.skills, args)),
      ),
      tool(
        'mcp_discover',
        'Discover configured MCP servers and compact tool signatures.',
        { query: z.string().optional() },
        (args) => wrap('mcp_discover', args, async () => ({ output: await opts.mcpHub.discover(args.query) })),
      ),
      tool(
        'mcp_run',
        'Call a tool on a configured MCP server with structured JSON arguments.',
        {
          server: z.string(),
          tool: z.string(),
          args: z.record(z.string(), z.unknown()).optional(),
          timeout_ms: z.number().optional(),
        },
        (args) =>
          wrap('mcp_run', args, async () => {
            const res = await opts.mcpHub.callDirect({
              server: args.server,
              tool: args.tool,
              args: args.args,
              timeoutMs: args.timeout_ms,
            })
            const body = res.ok
              ? typeof res.value === 'string'
                ? res.value
                : JSON.stringify(res.value, null, 2)
              : `Error (${res.durationMs}ms): ${res.error ?? 'Unknown failure'}`
            return { output: body, isError: !res.ok }
          }),
      ),
    ],
  })

  const existingFile = await findClaudeTranscriptFile(opts.sessionId, opts.claudeCwd)
  const abortController = new AbortController()
  const onAbort = () => abortController.abort()
  opts.signal.addEventListener('abort', onAbort, { once: true })

  const startedAt = Date.now()
  let costUsd = 0
  let turns = 0

  try {
    const stream = query({
      prompt: opts.prompt,
      options: {
        cwd: opts.claudeCwd,
        pathToClaudeCodeExecutable: resolveClaudeExecutable(),
        ...(existingFile ? { resume: opts.sessionId } : { sessionId: opts.sessionId }),
        ...(opts.model ? { model: opts.model } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: opts.systemPrompt },
        settingSources: ['user', 'project', 'local'],
        skills: 'all',
        ...(extraPlugins.length ? { plugins: extraPlugins } : {}),
        disallowedTools: DISABLED_BUILTIN_TOOLS,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        mcpServers: { workspace: workspaceServer },
        abortController,
      },
    })

    for await (const msg of stream) {
      if (msg.type === 'stream_event') {
        const ev = msg.event as { type?: string; delta?: { type?: string; text?: string; thinking?: string } }
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          opts.emit({ t: 'text_delta', text: ev.delta.text })
        } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
          opts.emit({ t: 'reasoning_delta', text: ev.delta.thinking })
        }
      } else if (msg.type === 'rate_limit_event') {
        const info = msg.rate_limit_info
        const key =
          info.rateLimitType === 'five_hour'
            ? 'fiveHour'
            : info.rateLimitType === 'seven_day'
              ? 'weekly'
              : info.rateLimitType === 'seven_day_opus'
                ? 'weeklyOpus'
                : undefined
        if (key) {
          const prev = opts.stats.limits[key]
          const resetsAt = info.resetsAt ? info.resetsAt * 1000 : prev?.resetsAt
          const pct = info.utilization !== undefined ? Math.round(info.utilization * 1000) / 10 : info.status === 'rejected' ? 100 : (prev?.pct ?? 0)
          opts.stats.limits[key] = { pct, resetsAt, status: info.status }
          opts.emit({ t: 'stats', stats: opts.stats })
        }
      } else if (msg.type === 'result') {
        costUsd = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : 0
        turns = typeof msg.num_turns === 'number' ? msg.num_turns : 1
        opts.stats.costUsd += costUsd
        opts.stats.turns += turns
        opts.stats.apiMs += Date.now() - startedAt

        if (msg.modelUsage && typeof msg.modelUsage === 'object') {
          const entries = Object.values(msg.modelUsage)
          for (const u of entries) {
            opts.stats.tokensIn += u.inputTokens || 0
            opts.stats.tokensOut += u.outputTokens || 0
            opts.stats.cacheRead += u.cacheReadInputTokens || 0
            opts.stats.cacheWrite += u.cacheCreationInputTokens || 0
          }
          opts.stats.cacheHitPct = calcCacheHit(opts.stats.tokensIn, opts.stats.cacheRead, opts.stats.cacheWrite)
        }

        // Best-effort context & plan-limit snapshot from SDK before stream closes
        const [ctx, usage] = await Promise.all([
          stream.getContextUsage({ detail: 'summary' }).catch(() => undefined),
          stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => undefined),
        ])
        if (ctx && ctx.maxTokens > 0) {
          opts.stats.context = {
            used: ctx.totalTokens,
            max: ctx.maxTokens,
            pct: Math.round((ctx.totalTokens / ctx.maxTokens) * 1000) / 10,
          }
          if (ctx.model) opts.stats.model = ctx.model
        }
        const limits = usage?.rate_limits_available ? usage.rate_limits : undefined
        if (limits) {
          const toWin = (w: { utilization: number | null; resets_at: string | null } | null | undefined, prev?: RateLimitWindow): RateLimitWindow | undefined =>
            w && typeof w.utilization === 'number'
              ? { pct: Math.round(w.utilization * 10) / 10, resetsAt: w.resets_at ? Date.parse(w.resets_at) : prev?.resetsAt, status: prev?.status }
              : prev
          opts.stats.limits.fiveHour = toWin(limits.five_hour, opts.stats.limits.fiveHour)
          opts.stats.limits.weekly = toWin(limits.seven_day, opts.stats.limits.weekly)
          opts.stats.limits.weeklyOpus = toWin(limits.seven_day_opus, opts.stats.limits.weeklyOpus)
        }
        opts.emit({ t: 'stats', stats: opts.stats })

        if (msg.is_error) {
          const errMsg = 'errors' in msg && Array.isArray(msg.errors) ? msg.errors.join('; ') : 'Claude SDK error'
          opts.emit({ t: 'turn_done', ok: false, error: errMsg, turns, costUsd })
          return { ok: false, interrupted: false, costUsd, turns, error: errMsg }
        }
      }
    }

    opts.emit({ t: 'turn_done', ok: !opts.signal.aborted, interrupted: opts.signal.aborted, turns, costUsd })
    return { ok: !opts.signal.aborted, interrupted: opts.signal.aborted, costUsd, turns }
  } catch (e) {
    const interrupted = opts.signal.aborted
    const errMsg = e instanceof Error ? e.message : String(e)
    opts.emit({ t: 'turn_done', ok: false, interrupted, ...(interrupted ? {} : { error: errMsg }), turns, costUsd })
    return { ok: false, interrupted, costUsd, turns, ...(interrupted ? {} : { error: errMsg }) }
  } finally {
    opts.signal.removeEventListener('abort', onAbort)
  }
}
