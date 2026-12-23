import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import {
  createSdkMcpServer,
  query,
  tool,
  type McpServerStatus,
  type Query,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { runLoadSkillLookup } from './claude-catalog.ts'
import { resolveClaudeExecutable } from './claude-auth.ts'
import { getLocalDirPluginsForSdk } from './claude-plugins.ts'
import type { McpHub } from './mcp-hub.ts'
import type { PodOpResult, PodSkill, WorkspaceClient } from './pod-client.ts'
import type { BrainTier, RelayUnitConfig } from './relay-config.ts'
import { resolveSkillByName, type HarnessEvent, type RateLimitWindow, type SessionStats } from './tools.ts'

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

export type RelayControlResult =
  | { kind: 'handover'; target: BrainTier; brief: string; artifacts: string[] }
  | { kind: 'finish'; whatToSay: string; bubbleCount: number; reportPath?: string }

export type ReadRelayLogArgs = {
  sessionId?: string
  level?: 'turns' | 'entries'
  limit?: number
  tail?: number
  beforeSeq?: number
  afterSeq?: number
  aroundSeq?: number
  windowBefore?: number
  windowAfter?: number
  kind?: string
  tier?: string
  turnId?: string
}

export type BoundRelayRuntime = {
  tier: BrainTier
  pod: WorkspaceClient
  mcpHub: McpHub
  skills: PodSkill[]
  getMcpBridge: () => { url: string; token: string } | undefined
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
  onToolEvent: (ev: {
    phase: 'start' | 'done'
    id: string
    name: string
    input: Record<string, unknown>
    ok?: boolean
    output?: string
    durationMs?: number
    isControlTool?: boolean
  }) => Promise<void> | void
  onReadRelayLog: (args: ReadRelayLogArgs) => Promise<string>
  onHistorySearch?: (args: { query: string; sessionId?: string; before?: number; after?: number; hops?: number; topK?: number }) => Promise<string>
  onHistoryTraverse?: (args: { nodeId: string; hops?: number; before?: number; after?: number }) => Promise<string>
  onScoreAction?: (args: { sessionId?: string; turnId?: string; format?: 'json' | 'yaml'; includePathAnalysis?: boolean }) => Promise<string>
  onSkillCandidates?: (args: {
    action: 'list' | 'validate' | 'promote' | 'deprecate' | 'mark_optimized'
    candidateId?: string
    passed?: boolean
    candidateQuality?: number
    baselineQuality?: number
    candidateCost?: number
    baselineCost?: number
    riskScore?: number
    notes?: string
  }) => Promise<string>
  onHandover: (args: { target: BrainTier; brief: string; artifacts: string[] }) => { ok: boolean; message: string }
  onFinish: (args: { what_to_say: string; bubble_count?: number; report_path?: string }) => { ok: boolean; message: string }
  onControlAccepted: (ctrl: RelayControlResult) => void
}

type PromptChannel = {
  iterable: AsyncIterable<SDKUserMessage>
  push: (text: string) => void
  close: () => void
}

function createPromptChannel(): PromptChannel {
  const queue: SDKUserMessage[] = []
  let closed = false
  let wake: (() => void) | null = null

  const push = (text: string) => {
    if (closed) return
    queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    })
    wake?.()
    wake = null
  }

  const close = () => {
    closed = true
    wake?.()
    wake = null
  }

  const iterable: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        if (closed) return
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    },
  }

  return { iterable, push, close }
}

function toSdkTextResult(res: PodOpResult) {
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

export type StandbySlot = {
  tier: BrainTier
  model: string
  effort?: string
  podPlatform: string
  systemPrompt: string
  stream: Query
  channel: PromptChannel
  abortController: AbortController
  runtimeRef: { current: BoundRelayRuntime | null }
  readyPromise: Promise<void>
  createdAt: number
  ready: boolean
  failed?: string
}

/**
 * Pre-warmed standby pool for Claude Agent SDK tiers (`persistSession: false`).
 * Boots 1 fresh standby CLI process per Claude tier in the background so handovers
 * experience ~0ms subprocess boot latency while staying 100% stateless (each used
 * process is killed immediately after its unit finishes and replaced in the background).
 */
function parseUsageLimitsResponse(resp: SDKControlGetUsageResponse): SessionStats['limits'] | null {
  const rl = resp?.rate_limits
  if (!rl || typeof rl !== 'object') return null
  const parseWin = (
    w?: { utilization: number | null; resets_at: string | null } | null,
  ): RateLimitWindow | undefined => {
    if (!w || typeof w.utilization !== 'number' || Number.isNaN(w.utilization)) return undefined
    // SDK docs: utilization is 0-100; guard if an older CLI ever emits 0..1 fraction? No, keep exact 0-100 rounded to 1 decimal.
    const pct = Math.round(w.utilization * 10) / 10
    const resetsAt = w.resets_at ? Date.parse(w.resets_at) : undefined
    return {
      pct,
      ...(resetsAt && !Number.isNaN(resetsAt) ? { resetsAt } : {}),
      status: pct >= 100 ? 'rejected' : pct >= 85 ? 'allowed_warning' : 'allowed',
    }
  }
  const fiveHour = parseWin(rl.five_hour)
  const weekly = parseWin(rl.seven_day)
  const weeklyOpus = parseWin(rl.seven_day_opus)
  if (!fiveHour && !weekly && !weeklyOpus) return null
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(weeklyOpus ? { weeklyOpus } : {}),
  }
}

export class ClaudeStandbyPool {
  private readonly claudeCwd: string
  private readonly slots = new Map<BrainTier, StandbySlot>()
  private readonly lastErrors = new Map<BrainTier, string>()
  private readonly configs = new Map<
    BrainTier,
    {
      unit: RelayUnitConfig
      systemPrompt: string
      podPlatform: string
      podShell?: 'git-bash' | 'powershell' | 'bash'
      workspaceCwd?: string
    }
  >()
  private readonly onMcpStatuses?: (tier: BrainTier, statuses: McpServerStatus[]) => void
  private readonly onUsageLimits?: (limits: SessionStats['limits']) => void
  private cachedUsageLimits: SessionStats['limits'] = {}
  private lastUsageProbeAt = 0
  private closed = false

  constructor(
    claudeCwd: string,
    onMcpStatuses?: (tier: BrainTier, statuses: McpServerStatus[]) => void,
    onUsageLimits?: (limits: SessionStats['limits']) => void,
  ) {
    this.claudeCwd = claudeCwd
    this.onMcpStatuses = onMcpStatuses
    this.onUsageLimits = onUsageLimits
  }

  configureTier(
    tier: BrainTier,
    unit: RelayUnitConfig,
    systemPrompt: string,
    podPlatform: string,
    opts?: { podShell?: 'git-bash' | 'powershell' | 'bash'; workspaceCwd?: string },
  ): void {
    const prev = this.configs.get(tier)
    const nextCfg = {
      unit,
      systemPrompt,
      podPlatform,
      podShell: opts?.podShell,
      workspaceCwd: opts?.workspaceCwd,
    }
    this.configs.set(tier, nextCfg)
    // If config, pod OS/shell, workspace cwd, or system prompt changed, invalidate any stale standby slot
    if (
      prev &&
      (prev.unit.model !== unit.model ||
        prev.unit.reasoningEffort !== unit.reasoningEffort ||
        prev.podPlatform !== podPlatform ||
        prev.podShell !== nextCfg.podShell ||
        prev.workspaceCwd !== nextCfg.workspaceCwd ||
        prev.systemPrompt !== systemPrompt)
    ) {
      this.disposeSlot(tier)
    }
  }

  private disposeSlot(tier: BrainTier): void {
    const slot = this.slots.get(tier)
    if (!slot) return
    this.slots.delete(tier)
    slot.channel.close()
    slot.abortController.abort()
    try {
      slot.stream.close()
    } catch {
      // ignore
    }
  }

  private spawnSlot(
    tier: BrainTier,
    unit: RelayUnitConfig,
    systemPrompt: string,
    podPlatform: string,
    opts?: { podShell?: 'git-bash' | 'powershell' | 'bash'; workspaceCwd?: string },
  ): StandbySlot {
    const channel = createPromptChannel()
    const abortController = new AbortController()
    const runtimeRef: { current: BoundRelayRuntime | null } = { current: null }
    const shell = opts?.podShell ?? (podPlatform === 'win32' ? 'powershell' : 'bash')
    const effectiveCwd = opts?.workspaceCwd && existsSync(opts.workspaceCwd) ? opts.workspaceCwd : this.claudeCwd
    const extraPlugins = opts?.workspaceCwd ? getLocalDirPluginsForSdk() : []

    const wrapPod = async (
      name: string,
      input: Record<string, unknown>,
      fn: (rt: BoundRelayRuntime) => Promise<PodOpResult>,
    ) => {
      const rt = runtimeRef.current
      if (!rt) return toSdkTextResult({ output: 'Standby slot is not bound to an active turn.', isError: true })
      const id = `relay-${tier}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      const startedAt = Date.now()
      await rt.onToolEvent({ phase: 'start', id, name, input })
      try {
        const res = await fn(rt)
        const durationMs = Date.now() - startedAt
        await rt.onToolEvent({ phase: 'done', id, name, input, ok: !res.isError, output: res.output, durationMs })
        return toSdkTextResult(res)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        await rt.onToolEvent({
          phase: 'done',
          id,
          name,
          input,
          ok: false,
          output: msg,
          durationMs: Date.now() - startedAt,
        })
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
          (args) => wrapPod('Read', args, (rt) => rt.pod.readFile(args, rt.signal)),
        ),
        tool(
          'Write',
          'Create or overwrite a file atomically inside /workspace.',
          { file_path: z.string(), content: z.string() },
          (args) => wrapPod('Write', args, (rt) => rt.pod.writeFile(args, rt.signal)),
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
          (args) => wrapPod('Edit', args, (rt) => rt.pod.editFile(args, rt.signal)),
        ),
        tool(
          'Glob',
          'Find files matching a glob pattern inside /workspace.',
          { pattern: z.string(), path: z.string().optional() },
          (args) => wrapPod('Glob', args, (rt) => rt.pod.glob(args, rt.signal)),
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
          (args) => wrapPod('Grep', args, (rt) => rt.pod.grep(args, rt.signal)),
        ),
        tool(
          'Bash',
          shell === 'git-bash'
            ? 'Execute a Git Bash (POSIX bash) command on Windows inside the /workspace pod (&&, pipes, heredocs, rg, sed, curl, git, node, python). Use the Grep tool or `rg` for recursive search.'
            : shell === 'powershell'
              ? 'Execute a Windows PowerShell 5.1 command inside the isolated /workspace pod. Use PowerShell syntax (; to chain, never &&; avoid POSIX head/tail/find/grep).'
              : 'Execute a /bin/bash command inside the isolated /workspace pod.',
          { command: z.string(), cwd: z.string().optional(), timeout: z.number().optional() },
          (args) => wrapPod('Bash', args, (rt) => rt.pod.exec(args, rt.signal)),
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
          (args) =>
            wrapPod('sandbox_run', args, (rt) => {
              const bridge = rt.getMcpBridge()
              return rt.pod.sandboxRun(
                { ...args, ...(bridge ? { mcp_bridge_url: bridge.url, mcp_bridge_token: bridge.token } : {}) },
                rt.signal,
              )
            }),
        ),
        tool(
          'load_skill',
          'Load the full instructions of any workspace (including nested sub-repo), plugin, or global skill by name, or search all skills by keyword using query.',
          {
            name: z.string().optional(),
            skill: z.string().optional(),
            query: z.string().optional(),
          },
          (args) => wrapPod('load_skill', args, async (rt) => runLoadSkillLookup(rt.skills, args)),
        ),
        tool(
          'mcp_discover',
          'Discover configured MCP servers and compact tool signatures.',
          { query: z.string().optional() },
          (args) => wrapPod('mcp_discover', args, async (rt) => ({ output: await rt.mcpHub.discover(args.query) })),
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
            wrapPod('mcp_run', args, async (rt) => {
              const res = await rt.mcpHub.callDirect({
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
        tool(
          'read_relay_log',
          'Paginated reader for session relay traces. Defaults to turn-level summaries; pass level="entries" or turnId to inspect raw tool calls. Supports beforeSeq, afterSeq, aroundSeq (+windowBefore/windowAfter), and cross-session sessionId.',
          {
            sessionId: z.string().optional(),
            level: z.enum(['turns', 'entries']).optional(),
            limit: z.number().optional(),
            tail: z.number().optional(),
            beforeSeq: z.number().optional(),
            afterSeq: z.number().optional(),
            aroundSeq: z.number().optional(),
            windowBefore: z.number().optional(),
            windowAfter: z.number().optional(),
            kind: z.string().optional(),
            tier: z.string().optional(),
            turnId: z.string().optional(),
          },
          (args) =>
            wrapPod('read_relay_log', args, async (rt) => ({
              output: await rt.onReadRelayLog(args),
            })),
        ),
        tool(
          'history_graph_search',
          'Hybrid RAG (Gemini Embedding 2 + FTS5) + Ontology Graph search across all sessions. Returns top hits, +/-10 temporal turns around the top hit, and a local 1-2 hop ontology map of linked tickets, PRs, files, and reports.',
          {
            query: z.string(),
            sessionId: z.string().optional(),
            before: z.number().optional(),
            after: z.number().optional(),
            hops: z.number().optional(),
            topK: z.number().optional(),
          },
          (args) =>
            wrapPod('history_graph_search', args, async (rt) => ({
              output: rt.onHistorySearch ? await rt.onHistorySearch(args) : 'History graph search is not enabled.',
            })),
        ),
        tool(
          'history_graph_traverse',
          'Traverse the chat ontology graph from a turnId or entityId (e.g. "ticket:FDAE-4104", "file:src/...") to inspect connected turns across sessions and its temporal window.',
          {
            nodeId: z.string(),
            hops: z.number().optional(),
            before: z.number().optional(),
            after: z.number().optional(),
          },
          (args) =>
            wrapPod('history_graph_traverse', args, async (rt) => ({
              output: rt.onHistoryTraverse ? await rt.onHistoryTraverse(args) : 'History graph traverse is not enabled.',
            })),
        ),
        tool(
          'score_action',
          'Deterministic (0-LLM) trajectory scorer and bounded A* path analyzer for a completed turn. Emits JSON or YAML report card.',
          {
            sessionId: z.string().optional(),
            turnId: z.string().optional(),
            format: z.enum(['json', 'yaml']).optional(),
            includePathAnalysis: z.boolean().optional(),
          },
          (args) =>
            wrapPod('score_action', args, async (rt) => ({
              output: rt.onScoreAction ? await rt.onScoreAction(args) : 'Trajectory scorer is not enabled.',
            })),
        ),
        tool(
          'skill_candidates',
          'List, validate, promote, or deprecate trajectory-derived skill candidates (requires deterministic validation before promotion).',
          {
            action: z.enum(['list', 'validate', 'promote', 'deprecate', 'mark_optimized']),
            candidateId: z.string().optional(),
            passed: z.boolean().optional(),
            candidateQuality: z.number().optional(),
            baselineQuality: z.number().optional(),
            candidateCost: z.number().optional(),
            baselineCost: z.number().optional(),
            riskScore: z.number().optional(),
            notes: z.string().optional(),
          },
          (args) =>
            wrapPod('skill_candidates', args, async (rt) => ({
              output: rt.onSkillCandidates ? await rt.onSkillCandidates(args) : 'Skill candidate store is not enabled.',
            })),
        ),
        tool(
          'handoverTask',
          'Hand over this task to another brain tier (tier1, tier2, or tier3) with a factual brief (what you already did + reason for handover; never tell a higher tier how to investigate — only tier3 -> tier2 carries a fix plan) and optional artifact paths. Ends this unit immediately.',
          {
            target: z.enum(['tier1', 'tier2', 'tier3']),
            brief: z
              .string()
              .describe(
                'Factual handover note: what you already did/verified (or "none — immediate route") + reason for handover. Never prescribe steps to a higher tier.',
              ),
            artifacts: z.array(z.string()).optional(),
          },
          async (args) => {
            const rt = runtimeRef.current
            if (!rt) return toSdkTextResult({ output: 'No active relay turn.', isError: true })
            const id = `relay-ctrl-${Date.now().toString(36)}`
            await rt.onToolEvent({ phase: 'start', id, name: 'handoverTask', input: args, isControlTool: true })
            const artifacts = Array.isArray(args.artifacts) ? args.artifacts : []
            const check = rt.onHandover({ target: args.target, brief: args.brief, artifacts })
            await rt.onToolEvent({
              phase: 'done',
              id,
              name: 'handoverTask',
              input: args,
              ok: check.ok,
              output: check.message,
              durationMs: 0,
              isControlTool: true,
            })
            if (check.ok) {
              rt.onControlAccepted({ kind: 'handover', target: args.target, brief: args.brief, artifacts })
              // Abort right after returning so we don't waste a post-tool LLM turn
              setImmediate(() => {
                channel.close()
                abortController.abort()
              })
            }
            return toSdkTextResult({ output: check.message, isError: !check.ok })
          },
        ),
        tool(
          'finishTask',
          'Finish the task and pass the final payload to the Output Unit renderer. Ends this unit immediately.',
          {
            what_to_say: z.string(),
            bubble_count: z.number().int().min(1).max(4).optional(),
            report_path: z.string().optional(),
          },
          async (args) => {
            const rt = runtimeRef.current
            if (!rt) return toSdkTextResult({ output: 'No active relay turn.', isError: true })
            const id = `relay-ctrl-${Date.now().toString(36)}`
            await rt.onToolEvent({ phase: 'start', id, name: 'finishTask', input: args, isControlTool: true })
            const check = rt.onFinish(args)
            await rt.onToolEvent({
              phase: 'done',
              id,
              name: 'finishTask',
              input: args,
              ok: check.ok,
              output: check.message,
              durationMs: 0,
              isControlTool: true,
            })
            if (check.ok) {
              rt.onControlAccepted({
                kind: 'finish',
                whatToSay: args.what_to_say,
                bubbleCount: Math.min(4, Math.max(1, args.bubble_count ?? 1)),
                ...(args.report_path ? { reportPath: args.report_path } : {}),
              })
              setImmediate(() => {
                channel.close()
                abortController.abort()
              })
            }
            return toSdkTextResult({ output: check.message, isError: !check.ok })
          },
        ),
      ],
    })

    const stderrLines: string[] = []
    const stream = query({
      prompt: channel.iterable,
      options: {
        cwd: effectiveCwd,
        pathToClaudeCodeExecutable: resolveClaudeExecutable(),
        persistSession: false,
        model: unit.model,
        ...(unit.reasoningEffort ? { effort: unit.reasoningEffort } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemPrompt },
        settingSources: ['user', 'project', 'local'],
        skills: 'all',
        ...(extraPlugins.length ? { plugins: extraPlugins } : {}),
        disallowedTools: DISABLED_BUILTIN_TOOLS,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        mcpServers: { workspace: workspaceServer },
        // Expose workspace MCP relay control tools eagerly without a ToolSearch round-trip.
        env: { ...process.env, ENABLE_TOOL_SEARCH: 'false' },
        stderr: (chunk: string) => {
          const line = chunk.trim()
          if (line) {
            stderrLines.push(line)
            if (stderrLines.length > 20) stderrLines.shift()
          }
        },
        abortController,
      },
    })

    const slot: StandbySlot = {
      tier,
      model: unit.model,
      effort: unit.reasoningEffort,
      podPlatform,
      systemPrompt,
      stream,
      channel,
      abortController,
      runtimeRef,
      createdAt: Date.now(),
      ready: false,
      readyPromise: Promise.resolve(),
    }

    slot.readyPromise = stream
      .initializationResult()
      .then(() => {
        slot.ready = true
        this.lastErrors.delete(tier)
        if (this.onMcpStatuses) {
          void stream
            .mcpServerStatus()
            .then((statuses) => this.onMcpStatuses?.(tier, statuses))
            .catch(() => {})
        }
        if (this.onUsageLimits && Date.now() - this.lastUsageProbeAt > 15_000) {
          void this.probeUsageOnStream(stream)
        }
      })
      .catch((e) => {
        const base = e instanceof Error ? e.message : String(e)
        const detail = stderrLines.length ? `${base} | stderr: ${stderrLines.slice(-4).join(' ; ')}` : base
        slot.failed = detail
        this.lastErrors.set(tier, detail)
        console.error(`[claude-pool] ${tier} (${unit.model}) init failed:`, detail)
        if (this.slots.get(tier) === slot) {
          this.slots.delete(tier)
        }
      })

    return slot
  }

  /**
   * Boots a standby slot for the tier in the background if none is currently warming/ready.
   */
  async warmTier(tier: BrainTier): Promise<void> {
    if (this.closed) return
    const cfg = this.configs.get(tier)
    if (!cfg || cfg.unit.backend !== 'claude-sdk') return
    if (this.slots.has(tier)) return
    const targetCwd = cfg.workspaceCwd && existsSync(cfg.workspaceCwd) ? cfg.workspaceCwd : this.claudeCwd
    await mkdir(targetCwd, { recursive: true })
    const slot = this.spawnSlot(tier, cfg.unit, cfg.systemPrompt, cfg.podPlatform, {
      podShell: cfg.podShell,
      workspaceCwd: cfg.workspaceCwd,
    })
    this.slots.set(tier, slot)
  }

  /**
   * Pops the pre-warmed standby slot for `tier` (or spawns one on demand if needed),
   * binds the active runtime, and immediately starts warming a fresh replacement in the background.
   */
  async acquire(
    tier: BrainTier,
    unit: RelayUnitConfig,
    systemPrompt: string,
    podPlatform: string,
    runtime: BoundRelayRuntime,
    autoReplenish = true,
    opts?: { podShell?: 'git-bash' | 'powershell' | 'bash'; workspaceCwd?: string },
  ): Promise<{ slot: StandbySlot; spawnMs: number }> {
    this.configureTier(tier, unit, systemPrompt, podPlatform, opts)
    const startedAt = Date.now()
    let slot = this.slots.get(tier)
    if (slot) {
      this.slots.delete(tier)
      await slot.readyPromise
      if (slot.failed) {
        slot = undefined
      }
    }

    if (!slot) {
      const targetCwd = opts?.workspaceCwd && existsSync(opts.workspaceCwd) ? opts.workspaceCwd : this.claudeCwd
      await mkdir(targetCwd, { recursive: true })
      slot = this.spawnSlot(tier, unit, systemPrompt, podPlatform, opts)
      await slot.readyPromise
      if (slot.failed) {
        throw new Error(`Failed to initialize Claude SDK for ${tier}: ${slot.failed}`)
      }
    }

    slot.runtimeRef.current = runtime
    const spawnMs = Date.now() - startedAt

    if (autoReplenish && !this.closed) {
      void this.warmTier(tier)
    }

    return { slot, spawnMs }
  }

  private async probeUsageOnStream(stream: Query): Promise<SessionStats['limits'] | null> {
    if (typeof stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return null
    try {
      const resp = await stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
      const parsed = parseUsageLimitsResponse(resp)
      if (parsed) {
        this.cachedUsageLimits = { ...this.cachedUsageLimits, ...parsed }
        this.lastUsageProbeAt = Date.now()
        this.onUsageLimits?.(this.cachedUsageLimits)
        return this.cachedUsageLimits
      }
    } catch {
      // ignore if CLI does not support get_usage or offline
    }
    return null
  }

  getCachedUsageLimits(): SessionStats['limits'] {
    return this.cachedUsageLimits
  }

  async queryUsageLimits(force = false): Promise<SessionStats['limits']> {
    if (!force && Date.now() - this.lastUsageProbeAt < 15_000 && Object.keys(this.cachedUsageLimits).length > 0) {
      return this.cachedUsageLimits
    }
    const readySlot = [...this.slots.values()].find((s) => s.ready && !s.failed)
    if (readySlot) {
      await this.probeUsageOnStream(readySlot.stream)
      return this.cachedUsageLimits
    }
    for (const slot of this.slots.values()) {
      await slot.readyPromise.catch(() => {})
      if (slot.ready && !slot.failed) {
        await this.probeUsageOnStream(slot.stream)
        break
      }
    }
    return this.cachedUsageLimits
  }

  async waitAllReady(timeoutMs = 12_000): Promise<void> {
    const slots = [...this.slots.values()]
    if (!slots.length) return
    await Promise.race([
      Promise.allSettled(slots.map((s) => s.readyPromise)),
      new Promise<void>((r) => setTimeout(r, timeoutMs)),
    ])
  }

  async probeMcpStatuses(): Promise<void> {
    const entries = [...this.slots.entries()]
    await Promise.allSettled(
      entries.map(async ([tier, slot]) => {
        await slot.readyPromise.catch(() => {})
        if (!slot.ready || slot.failed) return
        try {
          const statuses = await slot.stream.mcpServerStatus()
          this.onMcpStatuses?.(tier, statuses)
        } catch {
          // ignore
        }
      }),
    )
  }

  async reconnectConnector(
    serverName: string,
  ): Promise<{ ok: boolean; status?: string; error?: string; authUrl?: string }> {
    let targetEntry = [...this.slots.entries()].find(([, s]) => s.ready && !s.failed)
    if (!targetEntry) {
      // Wait for any warming slot first
      for (const [tier, slot] of this.slots.entries()) {
        await slot.readyPromise.catch(() => {})
        if (slot.ready && !slot.failed) {
          targetEntry = [tier, slot]
          break
        }
      }
    }
    if (!targetEntry) {
      return { ok: false, error: 'No Claude standby slot is warm yet. Click "Warm Pool" or wait for startup prewarm.' }
    }

    const [tier, slot] = targetEntry
    let reconnectErr: string | undefined
    try {
      await slot.stream.reconnectMcpServer(serverName)
    } catch (e) {
      reconnectErr = e instanceof Error ? e.message : String(e)
    }

    try {
      const statuses = await slot.stream.mcpServerStatus()
      this.onMcpStatuses?.(tier, statuses)
      const matched = statuses.find((s) => s.name === serverName)
      if (matched) {
        const isClaudeAi =
          (matched.source || '').toLowerCase().includes('claudeai') ||
          (matched.scope || '').toLowerCase().includes('claudeai')
        if (matched.status === 'connected') {
          return { ok: true, status: 'connected' }
        }
        if (matched.status === 'needs-auth') {
          return {
            ok: false,
            status: 'needs-auth',
            error: isClaudeAi
              ? `Requires OAuth authorization in claude.ai Connectors (or run "claude" -> /mcp).`
              : matched.error || `Requires authentication.`,
            ...(isClaudeAi ? { authUrl: 'https://claude.ai/settings/connectors' } : {}),
          }
        }
        return {
          ok: false,
          status: matched.status,
          error: matched.error || reconnectErr || `Status: ${matched.status}`,
        }
      }
    } catch (e) {
      reconnectErr = reconnectErr || (e instanceof Error ? e.message : String(e))
    }

    return { ok: !reconnectErr, ...(reconnectErr ? { error: reconnectErr } : { status: 'connected' }) }
  }

  status(): Record<string, { configured: boolean; ready: boolean; warming: boolean; model?: string; effort?: string; error?: string }> {
    const out: Record<string, { configured: boolean; ready: boolean; warming: boolean; model?: string; effort?: string; error?: string }> = {}
    for (const tier of ['tier1', 'tier2', 'tier3'] as const) {
      const cfg = this.configs.get(tier)
      const slot = this.slots.get(tier)
      const err = this.lastErrors.get(tier)
      out[tier] = {
        configured: Boolean(cfg && cfg.unit.backend === 'claude-sdk'),
        ready: Boolean(slot?.ready),
        warming: Boolean(slot && !slot.ready && !slot.failed),
        model: cfg?.unit.model,
        effort: cfg?.unit.reasoningEffort,
        ...(err ? { error: err } : {}),
      }
    }
    return out
  }

  closeAll(): void {
    this.closed = true
    for (const tier of [...this.slots.keys()]) {
      this.disposeSlot(tier)
    }
  }
}
