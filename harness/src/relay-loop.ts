import { randomUUID } from 'node:crypto'
import type { BrainCapabilityRegistry } from './capabilities.ts'
import type { ClaudeStandbyPool, BoundRelayRuntime, ReadRelayLogArgs, RelayControlResult } from './claude-pool.ts'
import type { HistoryGraphStore } from './history-graph.ts'
import type { McpHub } from './mcp-hub.ts'
import type { PodSkill, WorkspaceClient } from './pod-client.ts'
import { estimateCostUsd, getModelProfile } from './providers/catalog.ts'
import { defaultBaseUrlFor, streamProvider } from './providers/index.ts'
import {
  emptyUsage,
  ProviderError,
  type CanonicalContentBlock,
  type CanonicalMessage,
  type ProviderUsage,
  type StopReason,
} from './providers/types.ts'
import {
  buildTierSystemPrompt,
  readOutputPersona,
  resolveUnitApiKey,
  type BrainTier,
  type RelayConfig,
  type RelayUnitConfig,
} from './relay-config.ts'
import type { RelayLogStore } from './relay-log.ts'
import { scoreCerberusTurn, toYaml, type TrajectoryScorerStore } from './trajectory-scorer.ts'
import {
  createMinimalTools,
  StreamingToolExecutor,
  ToolRegistry,
  type HarnessEvent,
  type MinimalTool,
  type RateLimitWindow,
  type SessionStats,
} from './tools.ts'

export type TierTelemetry = {
  tier: BrainTier | 'output'
  model: string
  spawnMs: number
  durationMs: number
  toolCalls: number
  costUsd: number
}

export type RelayTurnResult = {
  ok: boolean
  interrupted: boolean
  finalText: string
  bubbles: string[]
  reportPath?: string
  handovers: number
  costUsd: number
  turns: number
  telemetry: TierTelemetry[]
  error?: string
}

const MAX_TRANSIENT_RETRIES = 2

function addUsage(acc: ProviderUsage, u: ProviderUsage): void {
  acc.inputTokens += u.inputTokens
  acc.outputTokens += u.outputTokens
  acc.cacheReadTokens += u.cacheReadTokens
  acc.cacheWriteTokens += u.cacheWriteTokens
}

function calcCacheHit(tokensIn: number, cacheRead: number, cacheWrite: number): number {
  const denom = tokensIn + cacheRead + cacheWrite
  return denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0
}

function buildUnitInputPrompt(opts: {
  userTask: string
  brief: string
  sessionDigest: string
  artifacts: string[]
  reasoningEffort?: string
  peerCapabilities?: string
  isInitialTier: boolean
}): string {
  const sections: string[] = [`# User Task\n${opts.userTask}`]
  if (opts.isInitialTier && opts.sessionDigest) {
    sections.push(`# Previous Session Turns (compact digest)\n${opts.sessionDigest}`)
  }
  if (opts.peerCapabilities) {
    sections.push(opts.peerCapabilities)
  }
  if (opts.brief) {
    sections.push(`# Brief So Far\n${opts.brief}`)
  }
  if (opts.artifacts.length) {
    sections.push(`# Referenced Artifacts / Files\n${opts.artifacts.map((a) => `- ${a}`).join('\n')}`)
  }
  if (opts.reasoningEffort) {
    sections.push(`# Reasoning Effort\n${opts.reasoningEffort}`)
  }
  sections.push(
    '# Reminder\nFollow your tier workflow policy. End by calling handoverTask() or finishTask(). Call read_relay_log() only if you need raw earlier traces.',
  )
  return sections.join('\n\n')
}

export class RelayProgressGuard {
  readonly maxHandovers: number
  handoverCount = 0
  private visitedInSegment = new Set<BrainTier>()
  private progressInCurrentUnit = false
  private currentActions: string[] = []
  private touchedArtifacts = new Set<string>()

  constructor(maxHandovers: number) {
    this.maxHandovers = maxHandovers
  }

  recordWorkTool(name: string, input: Record<string, unknown>, ok: boolean): void {
    this.progressInCurrentUnit = true
    const filePath = typeof input.file_path === 'string' ? input.file_path : undefined
    if (filePath && (name === 'Write' || name === 'Edit' || name === 'Read')) {
      this.touchedArtifacts.add(filePath)
    }
    const briefArg =
      filePath ??
      (typeof input.command === 'string' ? input.command.slice(0, 80) : undefined) ??
      (typeof input.pattern === 'string' ? input.pattern.slice(0, 60) : undefined) ??
      ''
    this.currentActions.push(`${name}(${briefArg}) -> ${ok ? 'ok' : 'err'}`)
    if (this.currentActions.length > 12) this.currentActions.shift()
  }

  checkAndAcceptHandover(from: BrainTier, to: BrainTier): { ok: boolean; message: string } {
    if (from === to) {
      return { ok: false, message: `Cannot hand over from ${from} to itself. Pick another tier or call finishTask().` }
    }
    if (this.maxHandovers > 0 && this.handoverCount >= this.maxHandovers) {
      return {
        ok: false,
        message: `Handover limit (${this.maxHandovers}) reached for this turn. Wrap up and call finishTask() now.`,
      }
    }
    if (!this.progressInCurrentUnit && this.visitedInSegment.has(to)) {
      return {
        ok: false,
        message: `Bounce blocked: ${to} already passed on this exact state with no new tool work in between. Either execute concrete work first, route to a different tier, or call finishTask().`,
      }
    }

    if (this.progressInCurrentUnit) {
      this.visitedInSegment.clear()
    }
    this.visitedInSegment.add(from)
    this.handoverCount += 1
    this.progressInCurrentUnit = false
    const capLabel = this.maxHandovers > 0 ? `#${this.handoverCount}/${this.maxHandovers}` : `#${this.handoverCount}`
    return { ok: true, message: `Handover accepted: ${from} -> ${to} (${capLabel}).` }
  }

  consumeVerifiedDelta(): { actionsText: string; artifacts: string[] } {
    const actionsText = this.currentActions.length
      ? `Verified tool activity in previous unit:\n${this.currentActions.map((a) => `- ${a}`).join('\n')}`
      : ''
    const artifacts = [...this.touchedArtifacts]
    this.currentActions = []
    this.touchedArtifacts.clear()
    return { actionsText, artifacts }
  }
}

async function runClaudeBrainUnit(opts: {
  tier: BrainTier
  unit: RelayUnitConfig
  systemPrompt: string
  unitPrompt: string
  podPlatform: string
  podShell?: 'git-bash' | 'powershell' | 'bash'
  workspaceCwd?: string
  pool: ClaudeStandbyPool
  prewarm: boolean
  pod: WorkspaceClient
  mcpHub: McpHub
  capabilityRegistry?: BrainCapabilityRegistry
  skills: PodSkill[]
  getMcpBridge: () => { url: string; token: string } | undefined
  stats: SessionStats
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
  onReadRelayLog: (args: ReadRelayLogArgs) => Promise<string>
  onHistorySearch?: BoundRelayRuntime['onHistorySearch']
  onHistoryTraverse?: BoundRelayRuntime['onHistoryTraverse']
  onScoreAction?: BoundRelayRuntime['onScoreAction']
  onSkillCandidates?: BoundRelayRuntime['onSkillCandidates']
  onToolLog: (ev: {
    phase: 'start' | 'done'
    id: string
    name: string
    input: Record<string, unknown>
    ok?: boolean
    output?: string
    durationMs?: number
    isControlTool?: boolean
  }) => Promise<void>
  onHandoverCheck: (args: { target: BrainTier; brief: string; artifacts: string[] }) => { ok: boolean; message: string }
  onFinishCheck: (args: { what_to_say: string; bubble_count?: number; report_path?: string }) => { ok: boolean; message: string }
}): Promise<{
  control?: RelayControlResult
  fallbackText: string
  spawnMs: number
  durationMs: number
  toolCalls: number
  usage: ProviderUsage
  costUsd: number
  turns: number
  exhaustedMaxSteps?: boolean
  error?: string
}> {
  const startedAt = Date.now()
  const profile = getModelProfile(opts.unit.model, 'anthropic')
  let control: RelayControlResult | undefined
  let fallbackText = ''
  let toolCalls = 0
  let costUsd = 0
  let turns = 0
  const unitUsage = emptyUsage()
  const usageByMessageId = new Map<string, ProviderUsage>()
  const nativeToolCalls = new Map<string, { name: string; input: Record<string, unknown>; startedAt: number }>()
  let sawResultUsage = false

  const recordStepUsage = (
    u: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    },
    mid?: string,
  ) => {
    const incoming: ProviderUsage = {
      inputTokens: u.input_tokens || 0,
      outputTokens: u.output_tokens || 0,
      cacheReadTokens: u.cache_read_input_tokens || 0,
      cacheWriteTokens: u.cache_creation_input_tokens || 0,
    }
    const prev = mid ? usageByMessageId.get(mid) : undefined
    const isNewTurn = !prev
    const deltaUsage: ProviderUsage = prev
      ? {
          inputTokens: Math.max(0, incoming.inputTokens - prev.inputTokens),
          outputTokens: Math.max(0, incoming.outputTokens - prev.outputTokens),
          cacheReadTokens: Math.max(0, incoming.cacheReadTokens - prev.cacheReadTokens),
          cacheWriteTokens: Math.max(0, incoming.cacheWriteTokens - prev.cacheWriteTokens),
        }
      : incoming
    if (mid) {
      usageByMessageId.set(mid, {
        inputTokens: Math.max(prev?.inputTokens ?? 0, incoming.inputTokens),
        outputTokens: Math.max(prev?.outputTokens ?? 0, incoming.outputTokens),
        cacheReadTokens: Math.max(prev?.cacheReadTokens ?? 0, incoming.cacheReadTokens),
        cacheWriteTokens: Math.max(prev?.cacheWriteTokens ?? 0, incoming.cacheWriteTokens),
      })
    }
    if (!deltaUsage.inputTokens && !deltaUsage.outputTokens && !deltaUsage.cacheReadTokens && !deltaUsage.cacheWriteTokens) {
      return
    }
    addUsage(unitUsage, deltaUsage)
    const stepCost = estimateCostUsd(profile, deltaUsage)
    costUsd += stepCost
    if (isNewTurn) {
      turns += 1
      opts.stats.turns += 1
    }
    opts.stats.tokensIn += deltaUsage.inputTokens
    opts.stats.tokensOut += deltaUsage.outputTokens
    opts.stats.cacheRead += deltaUsage.cacheReadTokens
    opts.stats.cacheWrite += deltaUsage.cacheWriteTokens
    opts.stats.cacheHitPct = calcCacheHit(opts.stats.tokensIn, opts.stats.cacheRead, opts.stats.cacheWrite)
    opts.stats.costUsd += stepCost
    opts.stats.claudeSubCostUsd = (opts.stats.claudeSubCostUsd ?? 0) + stepCost
    opts.stats.model = opts.unit.model
    opts.emit({ t: 'stats', stats: opts.stats })
  }

  const runtime: BoundRelayRuntime = {
    tier: opts.tier,
    pod: opts.pod,
    mcpHub: opts.mcpHub,
    skills: opts.skills,
    getMcpBridge: opts.getMcpBridge,
    signal: opts.signal,
    emit: opts.emit,
    onReadRelayLog: opts.onReadRelayLog,
    onHistorySearch: opts.onHistorySearch,
    onHistoryTraverse: opts.onHistoryTraverse,
    onScoreAction: opts.onScoreAction,
    onSkillCandidates: opts.onSkillCandidates,
    onToolEvent: async (ev) => {
      if (ev.phase === 'start' && !ev.isControlTool) toolCalls += 1
      await opts.onToolLog(ev)
    },
    onHandover: opts.onHandoverCheck,
    onFinish: opts.onFinishCheck,
    onControlAccepted: (ctrl) => {
      control = ctrl
    },
  }

  const { slot, spawnMs } = await opts.pool.acquire(
    opts.tier,
    opts.unit,
    opts.systemPrompt,
    opts.podPlatform,
    runtime,
    opts.prewarm,
    { podShell: opts.podShell, workspaceCwd: opts.workspaceCwd },
  )

  const onExternalAbort = () => {
    slot.channel.close()
    slot.abortController.abort()
  }
  opts.signal.addEventListener('abort', onExternalAbort, { once: true })

  try {
    slot.channel.push(opts.unitPrompt)

    for await (const msg of slot.stream) {
      if (control) break
      if (msg.type === 'stream_event') {
        const ev = msg.event as { type?: string; delta?: { type?: string; text?: string; thinking?: string } }
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          fallbackText += ev.delta.text
        } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
          opts.emit({ t: 'reasoning_delta', text: ev.delta.thinking })
        }
      } else if (msg.type === 'assistant') {
        const m = (
          msg as {
            message?: {
              id?: string
              content?: Array<{ type?: string; id?: string; name?: string; input?: Record<string, unknown> }>
              usage?: {
                input_tokens?: number
                output_tokens?: number
                cache_read_input_tokens?: number
                cache_creation_input_tokens?: number
              }
            }
          }
        ).message
        const mid = m?.id || `step-${turns}`
        if (m?.usage) {
          recordStepUsage(m.usage, mid)
        }
        if (Array.isArray(m?.content)) {
          for (const block of m.content) {
            if (block.type !== 'tool_use' || !block.id || !block.name) continue
            // mcp__workspace__* tools are already logged with exact timings by wrapPod in claude-pool.ts
            if (block.name.startsWith('mcp__workspace__')) continue
            if (nativeToolCalls.has(block.id)) continue
            const input = block.input && typeof block.input === 'object' ? block.input : {}
            nativeToolCalls.set(block.id, { name: block.name, input, startedAt: Date.now() })
            toolCalls += 1
            await opts.onToolLog({ phase: 'start', id: block.id, name: block.name, input })
          }
        }
      } else if (msg.type === 'user') {
        const m = (
          msg as {
            message?: {
              content?: Array<{
                type?: string
                tool_use_id?: string
                content?: string | Array<{ type?: string; text?: string }>
                is_error?: boolean
              }>
            }
          }
        ).message
        if (Array.isArray(m?.content)) {
          for (const block of m.content) {
            if (block.type !== 'tool_result' || !block.tool_use_id) continue
            const tracked = nativeToolCalls.get(block.tool_use_id)
            if (!tracked) continue
            nativeToolCalls.delete(block.tool_use_id)
            const outText =
              typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content)
                  ? block.content
                      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
                      .filter(Boolean)
                      .join('\n')
                  : ''
            await opts.onToolLog({
              phase: 'done',
              id: block.tool_use_id,
              name: tracked.name,
              input: tracked.input,
              ok: block.is_error !== true,
              output: outText,
              durationMs: Date.now() - tracked.startedAt,
            })
          }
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
          // Only overwrite pct when SDK actually provides utilization (or rejected = 100); never clobber real usage with 0
          if (info.utilization !== undefined || info.status === 'rejected') {
            const pct =
              info.utilization !== undefined
                ? Math.round(info.utilization * 1000) / 10
                : 100
            opts.stats.limits[key] = { pct, resetsAt, status: info.status }
            opts.emit({ t: 'stats', stats: opts.stats })
          } else if (prev) {
            opts.stats.limits[key] = { ...prev, resetsAt, status: info.status }
            opts.emit({ t: 'stats', stats: opts.stats })
          }
        }
      } else if (msg.type === 'result') {
        sawResultUsage = true
        const sdkCost = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : 0
        if (sdkCost > costUsd) {
          const delta = sdkCost - costUsd
          costUsd = sdkCost
          opts.stats.costUsd += delta
          opts.stats.claudeSubCostUsd = (opts.stats.claudeSubCostUsd ?? 0) + delta
        }
        if (usageByMessageId.size === 0 && msg.modelUsage && typeof msg.modelUsage === 'object') {
          for (const u of Object.values(msg.modelUsage)) {
            recordStepUsage({
              input_tokens: u.inputTokens || 0,
              output_tokens: u.outputTokens || 0,
              cache_read_input_tokens: u.cacheReadInputTokens || 0,
              cache_creation_input_tokens: u.cacheCreationInputTokens || 0,
            })
          }
        }
        // Snapshot plan limits from SDK before closing
        const usageSnap = await Promise.race([
          slot.stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => undefined),
          new Promise<undefined>((r) => setTimeout(() => r(undefined), 1500)),
        ])
        const limits = usageSnap?.rate_limits_available ? usageSnap.rate_limits : undefined
        if (limits) {
          const toWin = (
            w: { utilization: number | null; resets_at: string | null } | null | undefined,
            prev?: RateLimitWindow,
          ): RateLimitWindow | undefined =>
            w && typeof w.utilization === 'number'
              ? { pct: Math.round(w.utilization * 10) / 10, resetsAt: w.resets_at ? Date.parse(w.resets_at) : prev?.resetsAt, status: prev?.status }
              : prev
          opts.stats.limits.fiveHour = toWin(limits.five_hour, opts.stats.limits.fiveHour)
          opts.stats.limits.weekly = toWin(limits.seven_day, opts.stats.limits.weekly)
          opts.stats.limits.weeklyOpus = toWin(limits.seven_day_opus, opts.stats.limits.weeklyOpus)
        }
        opts.emit({ t: 'stats', stats: opts.stats })
        if (msg.is_error && !control) {
          const errMsg = 'errors' in msg && Array.isArray(msg.errors) ? msg.errors.join('; ') : 'Claude SDK error'
          return {
            control,
            fallbackText,
            spawnMs,
            durationMs: Date.now() - startedAt,
            toolCalls,
            usage: unitUsage,
            costUsd,
            turns,
            error: errMsg,
          }
        }
        break
      }
    }

    if (!sawResultUsage && control) {
      // Best-effort quick plan-limit snapshot before tearing down standby
      const usageSnap = await Promise.race([
        slot.stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => undefined),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 800)),
      ])
      const limits = usageSnap?.rate_limits_available ? usageSnap.rate_limits : undefined
      if (limits) {
        const toWin = (
          w: { utilization: number | null; resets_at: string | null } | null | undefined,
          prev?: RateLimitWindow,
        ): RateLimitWindow | undefined =>
          w && typeof w.utilization === 'number'
            ? { pct: Math.round(w.utilization * 10) / 10, resetsAt: w.resets_at ? Date.parse(w.resets_at) : prev?.resetsAt, status: prev?.status }
            : prev
        opts.stats.limits.fiveHour = toWin(limits.five_hour, opts.stats.limits.fiveHour)
        opts.stats.limits.weekly = toWin(limits.seven_day, opts.stats.limits.weekly)
        opts.stats.limits.weeklyOpus = toWin(limits.seven_day_opus, opts.stats.limits.weeklyOpus)
        opts.emit({ t: 'stats', stats: opts.stats })
      }
    }

    return {
      control,
      fallbackText,
      spawnMs,
      durationMs: Date.now() - startedAt,
      toolCalls,
      usage: unitUsage,
      costUsd,
      turns: Math.max(turns, 1),
    }
  } catch (e) {
    if (control) {
      // Expected abort right after handoverTask/finishTask captured its payload
      return {
        control,
        fallbackText,
        spawnMs,
        durationMs: Date.now() - startedAt,
        toolCalls,
        usage: unitUsage,
        costUsd,
        turns: Math.max(turns, 1),
      }
    }
    return {
      control,
      fallbackText,
      spawnMs,
      durationMs: Date.now() - startedAt,
      toolCalls,
      usage: unitUsage,
      costUsd,
      turns,
      error: e instanceof Error ? e.message : String(e),
    }
  } finally {
    opts.signal.removeEventListener('abort', onExternalAbort)
    slot.runtimeRef.current = null
    slot.channel.close()
    slot.abortController.abort()
    try {
      slot.stream.close()
    } catch {
      // ignore
    }
  }
}

async function runProviderBrainUnit(opts: {
  tier: BrainTier
  unit: RelayUnitConfig
  systemPrompt: string
  unitPrompt: string
  podPlatform: string
  podShell?: 'git-bash' | 'powershell' | 'bash'
  pod: WorkspaceClient
  mcpHub: McpHub
  capabilityRegistry?: BrainCapabilityRegistry
  skills: PodSkill[]
  getMcpBridge: () => { url: string; token: string } | undefined
  stats: SessionStats
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
  onReadRelayLog: (args: ReadRelayLogArgs) => Promise<string>
  onHistorySearch?: BoundRelayRuntime['onHistorySearch']
  onHistoryTraverse?: BoundRelayRuntime['onHistoryTraverse']
  onScoreAction?: BoundRelayRuntime['onScoreAction']
  onSkillCandidates?: BoundRelayRuntime['onSkillCandidates']
  onToolLog: (ev: {
    phase: 'start' | 'done'
    id: string
    name: string
    input: Record<string, unknown>
    ok?: boolean
    output?: string
    durationMs?: number
    isControlTool?: boolean
  }) => Promise<void>
  onHandoverCheck: (args: { target: BrainTier; brief: string; artifacts: string[] }) => { ok: boolean; message: string }
  onFinishCheck: (args: { what_to_say: string; bubble_count?: number; report_path?: string }) => { ok: boolean; message: string }
}): Promise<{
  control?: RelayControlResult
  fallbackText: string
  spawnMs: number
  durationMs: number
  toolCalls: number
  usage: ProviderUsage
  costUsd: number
  turns: number
  exhaustedMaxSteps?: boolean
  error?: string
}> {
  const startedAt = Date.now()
  const provider = opts.unit.provider ?? 'openai-chat'
  const apiKey = resolveUnitApiKey(opts.unit)
  const baseUrl = opts.unit.baseUrl || defaultBaseUrlFor(provider)
  const profile = getModelProfile(opts.unit.model, provider)

  if (!apiKey) {
    return {
      fallbackText: '',
      spawnMs: 0,
      durationMs: 0,
      toolCalls: 0,
      usage: emptyUsage(),
      costUsd: 0,
      turns: 0,
      error: `Missing API key for ${opts.unit.label} (${opts.unit.apiKeyEnv || 'LLM_API_KEY'}).`,
    }
  }

  let control: RelayControlResult | undefined
  let fallbackText = ''
  let toolCalls = 0
  let turns = 0
  const totalUsage = emptyUsage()

  const controlTools: MinimalTool[] = [
    {
      name: 'read_relay_log',
      description:
        'Paginated reader for session relay traces. Defaults to turn-level summaries; pass level="entries" or turnId to inspect raw tool calls. Supports beforeSeq, afterSeq, aroundSeq (+windowBefore/windowAfter), and cross-session sessionId.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          level: { type: 'string', enum: ['turns', 'entries'] },
          limit: { type: 'number' },
          tail: { type: 'number' },
          beforeSeq: { type: 'number' },
          afterSeq: { type: 'number' },
          aroundSeq: { type: 'number' },
          windowBefore: { type: 'number' },
          windowAfter: { type: 'number' },
          kind: { type: 'string' },
          tier: { type: 'string' },
          turnId: { type: 'string' },
        },
      },
      isConcurrencySafe: true,
      async run(input) {
        return {
          output: await opts.onReadRelayLog({
            sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
            level: input.level === 'turns' || input.level === 'entries' ? input.level : undefined,
            limit: typeof input.limit === 'number' ? input.limit : undefined,
            tail: typeof input.tail === 'number' ? input.tail : undefined,
            beforeSeq: typeof input.beforeSeq === 'number' ? input.beforeSeq : undefined,
            afterSeq: typeof input.afterSeq === 'number' ? input.afterSeq : undefined,
            aroundSeq: typeof input.aroundSeq === 'number' ? input.aroundSeq : undefined,
            windowBefore: typeof input.windowBefore === 'number' ? input.windowBefore : undefined,
            windowAfter: typeof input.windowAfter === 'number' ? input.windowAfter : undefined,
            kind: typeof input.kind === 'string' ? input.kind : undefined,
            tier: typeof input.tier === 'string' ? input.tier : undefined,
            turnId: typeof input.turnId === 'string' ? input.turnId : undefined,
          }),
        }
      },
    },
    {
      name: 'history_graph_search',
      description:
        'Hybrid RAG (Gemini Embedding 2 + FTS5) + Ontology Graph search across all sessions. Returns top hits, +/-10 temporal turns, and a local 1-2 hop ontology map.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          sessionId: { type: 'string' },
          before: { type: 'number' },
          after: { type: 'number' },
          hops: { type: 'number' },
          topK: { type: 'number' },
        },
        required: ['query'],
      },
      isConcurrencySafe: true,
      async run(input) {
        if (!opts.onHistorySearch) return { output: 'History graph search is not enabled.', isError: true }
        return {
          output: await opts.onHistorySearch({
            query: String(input.query ?? ''),
            sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
            before: typeof input.before === 'number' ? input.before : undefined,
            after: typeof input.after === 'number' ? input.after : undefined,
            hops: typeof input.hops === 'number' ? input.hops : undefined,
            topK: typeof input.topK === 'number' ? input.topK : undefined,
          }),
        }
      },
    },
    {
      name: 'history_graph_traverse',
      description: 'Traverse the chat ontology graph from a turnId or entityId (e.g. "ticket:FDAE-4104", "file:src/...") to inspect connected turns and temporal window.',
      inputSchema: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          hops: { type: 'number' },
          before: { type: 'number' },
          after: { type: 'number' },
        },
        required: ['nodeId'],
      },
      isConcurrencySafe: true,
      async run(input) {
        if (!opts.onHistoryTraverse) return { output: 'History graph traverse is not enabled.', isError: true }
        return {
          output: await opts.onHistoryTraverse({
            nodeId: String(input.nodeId ?? ''),
            hops: typeof input.hops === 'number' ? input.hops : undefined,
            before: typeof input.before === 'number' ? input.before : undefined,
            after: typeof input.after === 'number' ? input.after : undefined,
          }),
        }
      },
    },
    {
      name: 'score_action',
      description: 'Deterministic (0-LLM) trajectory scorer and bounded A* path analyzer for a completed turn. Emits JSON or YAML report card.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          turnId: { type: 'string' },
          format: { type: 'string', enum: ['json', 'yaml'] },
          includePathAnalysis: { type: 'boolean' },
        },
      },
      isConcurrencySafe: true,
      async run(input) {
        if (!opts.onScoreAction) return { output: 'Trajectory scorer is not enabled.', isError: true }
        return {
          output: await opts.onScoreAction({
            sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
            turnId: typeof input.turnId === 'string' ? input.turnId : undefined,
            format: input.format === 'yaml' ? 'yaml' : 'json',
            includePathAnalysis: typeof input.includePathAnalysis === 'boolean' ? input.includePathAnalysis : undefined,
          }),
        }
      },
    },
    {
      name: 'skill_candidates',
      description: 'List, validate, promote, or deprecate trajectory-derived skill candidates.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'validate', 'promote', 'deprecate', 'mark_optimized'] },
          candidateId: { type: 'string' },
          passed: { type: 'boolean' },
          candidateQuality: { type: 'number' },
          baselineQuality: { type: 'number' },
          candidateCost: { type: 'number' },
          baselineCost: { type: 'number' },
          riskScore: { type: 'number' },
          notes: { type: 'string' },
        },
        required: ['action'],
      },
      isConcurrencySafe: false,
      async run(input) {
        if (!opts.onSkillCandidates) return { output: 'Skill candidate store is not enabled.', isError: true }
        return {
          output: await opts.onSkillCandidates({
            action: (input.action as 'list' | 'validate' | 'promote' | 'deprecate' | 'mark_optimized') || 'list',
            candidateId: typeof input.candidateId === 'string' ? input.candidateId : undefined,
            passed: typeof input.passed === 'boolean' ? input.passed : undefined,
            candidateQuality: typeof input.candidateQuality === 'number' ? input.candidateQuality : undefined,
            baselineQuality: typeof input.baselineQuality === 'number' ? input.baselineQuality : undefined,
            candidateCost: typeof input.candidateCost === 'number' ? input.candidateCost : undefined,
            baselineCost: typeof input.baselineCost === 'number' ? input.baselineCost : undefined,
            riskScore: typeof input.riskScore === 'number' ? input.riskScore : undefined,
            notes: typeof input.notes === 'string' ? input.notes : undefined,
          }),
        }
      },
    },
    {
      name: 'handoverTask',
      description:
        'Hand over this task to another brain tier (tier1, tier2, or tier3) with a factual brief (what you already did + reason for handover; never tell a higher tier how to investigate) and optional artifact paths. Ends this unit immediately.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['tier1', 'tier2', 'tier3'] },
          brief: {
            type: 'string',
            description:
              'Factual handover note: (1) what you already did/verified (or "none — immediate route") and (2) why you are handing over. Never prescribe steps to a higher tier; include a concrete execution plan only when tier3 delegates down to tier2.',
          },
          artifacts: { type: 'array', items: { type: 'string' }, description: 'Relevant file paths or artifact paths.' },
        },
        required: ['target', 'brief'],
      },
      isConcurrencySafe: false,
      async run(input) {
        const target = input.target as BrainTier
        const brief = typeof input.brief === 'string' ? input.brief : ''
        const artifacts = Array.isArray(input.artifacts) ? input.artifacts.map(String) : []
        const check = opts.onHandoverCheck({ target, brief, artifacts })
        if (check.ok) {
          control = { kind: 'handover', target, brief, artifacts }
        }
        return { output: check.message, isError: !check.ok }
      },
    },
    {
      name: 'finishTask',
      description: 'Finish the task and pass the final payload to the Output Unit renderer. Ends this unit immediately.',
      inputSchema: {
        type: 'object',
        properties: {
          what_to_say: { type: 'string', description: 'Core facts, findings, and outcome for the Output Unit to present.' },
          bubble_count: { type: 'number', description: 'Number of short chat bubbles (1-4, default 1).' },
          report_path: { type: 'string', description: 'Optional path to a detailed markdown report written to disk.' },
        },
        required: ['what_to_say'],
      },
      isConcurrencySafe: false,
      async run(input) {
        const whatToSay = typeof input.what_to_say === 'string' ? input.what_to_say : ''
        const bubbleCount = typeof input.bubble_count === 'number' ? Math.min(4, Math.max(1, Math.round(input.bubble_count))) : 1
        const reportPath = typeof input.report_path === 'string' && input.report_path.trim() ? input.report_path.trim() : undefined
        const check = opts.onFinishCheck({ what_to_say: whatToSay, bubble_count: bubbleCount, report_path: reportPath })
        if (check.ok) {
          control = { kind: 'finish', whatToSay, bubbleCount, ...(reportPath ? { reportPath } : {}) }
        }
        return { output: check.message, isError: !check.ok }
      },
    },
  ]

  const registry = new ToolRegistry([
    ...createMinimalTools(opts.podPlatform, {
      podShell: opts.podShell,
      mcpHub: opts.mcpHub,
      getSkills: () => opts.skills,
      getMcpBridge: opts.getMcpBridge,
    }),
    ...controlTools,
  ])
  const wrapUpRegistry = new ToolRegistry(
    controlTools.filter((t) => t.name === 'handoverTask' || t.name === 'finishTask'),
  )
  const providerTools = registry.toProviderDefs()
  const wrapUpProviderTools = wrapUpRegistry.toProviderDefs()
  const system = { staticPrefix: opts.systemPrompt, dynamicSuffix: '', full: opts.systemPrompt }
  const messages: CanonicalMessage[] = [{ role: 'user', content: [{ type: 'text', text: opts.unitPrompt }] }]

  const maxSteps = Math.max(1, opts.unit.maxSteps)
  const warnRemaining = maxSteps >= 6 ? 3 : maxSteps >= 2 ? 1 : 0
  let budgetWarned = false
  let hitStepCap = false

  for (let step = 0; step <= maxSteps; step++) {
    if (opts.signal.aborted || control) break
    const isWrapUpStep = step === maxSteps
    if (isWrapUpStep && !hitStepCap) break
    if (isWrapUpStep) {
      opts.emit({
        t: 'status',
        message: `[${opts.tier}] Step budget reached (${maxSteps}/${maxSteps}) — requesting final summary or handover...`,
      })
    }
    turns += 1

    const activeRegistry = isWrapUpStep ? wrapUpRegistry : registry
    const activeProviderTools = isWrapUpStep ? wrapUpProviderTools : providerTools

    const executor = new StreamingToolExecutor(activeRegistry, {
      pod: opts.pod,
      signal: opts.signal,
      emit: (ev) => {
        if (ev.t === 'tool_start') {
          const isCtrl = ev.name === 'handoverTask' || ev.name === 'finishTask'
          if (!isCtrl) toolCalls += 1
          void opts.onToolLog({ phase: 'start', id: ev.id, name: ev.name, input: ev.input, isControlTool: isCtrl })
        } else if (ev.t === 'tool_done') {
          const isCtrl = ev.name === 'handoverTask' || ev.name === 'finishTask'
          void opts.onToolLog({
            phase: 'done',
            id: ev.id,
            name: ev.name,
            input: {},
            ok: ev.ok,
            output: ev.output,
            durationMs: ev.durationMs,
            isControlTool: isCtrl,
          })
        } else {
          opts.emit(ev)
        }
      },
    })

    let stepText = ''
    let stepReasoningText = ''
    let stepReasoningOpaque: unknown
    let stopReason: StopReason = 'end_turn'
    const stepUsage = emptyUsage()
    const stepCalls: { id: string; name: string; input: Record<string, unknown> }[] = []
    let streamOk = false
    let lastError: string | undefined

    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      try {
        for await (const ev of streamProvider(
          provider,
          {
            model: opts.unit.model,
            baseUrl,
            apiKey,
            system,
            messages,
            tools: activeProviderTools,
            maxOutputTokens: Math.min(16_384, profile.defaultMaxOutputTokens),
            reasoningEffort: opts.unit.reasoningEffort || 'medium',
          },
          opts.signal,
        )) {
          if (ev.t === 'text_delta') {
            stepText += ev.text
            if (!isWrapUpStep) fallbackText += ev.text
          } else if (ev.t === 'reasoning_delta') {
            stepReasoningText += ev.text
            opts.emit({ t: 'reasoning_delta', text: ev.text })
          } else if (ev.t === 'reasoning_done') {
            if (ev.text) stepReasoningText = ev.text
            if (ev.opaque !== undefined) stepReasoningOpaque = ev.opaque
          } else if (ev.t === 'tool_call_done') {
            stepCalls.push({ id: ev.id, name: ev.name, input: ev.input })
            executor.enqueue({
              id: ev.id,
              name: ev.name,
              input: ev.input,
              malformed: ev.malformed,
              parseError: ev.parseError,
            })
          } else if (ev.t === 'usage') {
            addUsage(stepUsage, ev.usage)
          } else if (ev.t === 'done') {
            stopReason = ev.stopReason
          }
        }
        streamOk = true
        break
      } catch (e) {
        if (opts.signal.aborted || (e instanceof ProviderError && e.kind === 'aborted')) {
          return {
            control,
            fallbackText,
            spawnMs: 0,
            durationMs: Date.now() - startedAt,
            toolCalls,
            usage: totalUsage,
            costUsd: estimateCostUsd(profile, totalUsage),
            turns,
          }
        }
        const retryable = e instanceof ProviderError && e.retryable && attempt < MAX_TRANSIENT_RETRIES
        lastError = e instanceof Error ? e.message : String(e)
        if (!retryable) break
        const delayMs = e.retryAfterMs ?? Math.min(1500 * 2 ** attempt, 8_000)
        opts.emit({ t: 'status', message: `[${opts.tier}] Transient error (${e.kind}), retrying in ${Math.round(delayMs / 1000)}s...` })
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }

    if (!streamOk) {
      return {
        control,
        fallbackText,
        spawnMs: 0,
        durationMs: Date.now() - startedAt,
        toolCalls,
        usage: totalUsage,
        costUsd: estimateCostUsd(profile, totalUsage),
        turns,
        error: lastError || `${opts.unit.label} request failed`,
      }
    }

    addUsage(totalUsage, stepUsage)
    const stepCost = estimateCostUsd(profile, stepUsage)
    opts.stats.tokensIn += stepUsage.inputTokens
    opts.stats.tokensOut += stepUsage.outputTokens
    opts.stats.cacheRead += stepUsage.cacheReadTokens
    opts.stats.cacheWrite += stepUsage.cacheWriteTokens
    opts.stats.cacheHitPct = calcCacheHit(opts.stats.tokensIn, opts.stats.cacheRead, opts.stats.cacheWrite)
    opts.stats.turns += 1
    opts.stats.model = opts.unit.model
    opts.stats.costUsd += stepCost
    opts.stats.apiCostUsd = (opts.stats.apiCostUsd ?? 0) + stepCost
    opts.emit({ t: 'stats', stats: opts.stats })

    const assistantBlocks: CanonicalContentBlock[] = []
    if (stepReasoningText || stepReasoningOpaque !== undefined) {
      assistantBlocks.push({
        type: 'reasoning',
        provider,
        ...(stepReasoningText ? { text: stepReasoningText } : {}),
        ...(stepReasoningOpaque !== undefined ? { opaque: stepReasoningOpaque } : {}),
      })
    }
    if (stepText) assistantBlocks.push({ type: 'text', text: stepText })
    for (const tc of stepCalls) {
      assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
    }
    if (assistantBlocks.length) messages.push({ role: 'assistant', content: assistantBlocks })

    if (isWrapUpStep && stepText.trim()) {
      fallbackText = stepText.trim()
    }

    if (stepCalls.length === 0) break

    const outcomes = await executor.drain()
    if (control) break

    const toolResultBlocks: CanonicalContentBlock[] = []
    for (const o of outcomes) {
      toolResultBlocks.push({
        type: 'tool_result',
        toolUseId: o.id,
        name: o.name,
        output: o.output,
        isError: o.isError,
      })
      if (o.images?.length) {
        for (const img of o.images) {
          toolResultBlocks.push({ type: 'image', mediaType: img.mediaType, data: img.data })
        }
      }
    }

    if (!isWrapUpStep) {
      const remaining = maxSteps - (step + 1)
      if (remaining === 0) {
        hitStepCap = true
        const escalationHint =
          opts.tier === 'tier3'
            ? 'call finishTask(what_to_say=...) with your best verified findings and note any remaining gaps.'
            : 'call finishTask(what_to_say=...) if you already have a complete verified answer, OR call handoverTask(target="tier3", brief=...) with all verified findings and file paths so tier3 can finish without repeating your work.'
        toolResultBlocks.push({
          type: 'text',
          text: `[Harness notice: Step budget exhausted (${maxSteps}/${maxSteps}). Regular tools are now disabled. Do NOT attempt more exploration — immediately ${escalationHint}]`,
        })
      } else if (!budgetWarned && warnRemaining > 0 && remaining <= warnRemaining) {
        budgetWarned = true
        toolResultBlocks.push({
          type: 'text',
          text: `[Harness notice: ${remaining} step(s) remaining in your step budget (${step + 1}/${maxSteps} used). Start wrapping up now — call finishTask() with your findings or handoverTask() to another tier before running out of steps.]`,
        })
      }
    }

    messages.push({ role: 'user', content: toolResultBlocks })

    if (stopReason === 'end_turn' && stepCalls.length === 0) break
  }

  return {
    control,
    fallbackText,
    spawnMs: 0,
    durationMs: Date.now() - startedAt,
    toolCalls,
    usage: totalUsage,
    costUsd: estimateCostUsd(profile, totalUsage),
    turns,
    exhaustedMaxSteps: hitStepCap && !control,
  }
}

async function runOutputUnit(opts: {
  unit: RelayUnitConfig
  personaFile: string
  whatToSay: string
  bubbleCount: number
  reportPath?: string
  stats: SessionStats
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
}): Promise<{ rawText: string; bubbles: string[]; costUsd: number; durationMs: number }> {
  const startedAt = Date.now()
  const provider = opts.unit.provider ?? 'openai-responses'
  const apiKey = resolveUnitApiKey(opts.unit)
  const baseUrl = opts.unit.baseUrl || defaultBaseUrlFor(provider)
  const profile = getModelProfile(opts.unit.model, provider)

  const fallbackRender = () => {
    const suffix = opts.reportPath ? `\n\nFull report: \`${opts.reportPath}\`` : ''
    const rawText = `${opts.whatToSay.trim()}${suffix}`.trim()
    opts.emit({ t: 'text_delta', text: rawText })
    return { rawText, bubbles: [rawText], costUsd: 0, durationMs: Date.now() - startedAt }
  }

  if (!apiKey) {
    opts.emit({
      t: 'status',
      message: `[output] ${opts.unit.apiKeyEnv || 'OPENAI_API_KEY'} not set — returning raw finishTask payload.`,
    })
    return fallbackRender()
  }

  const persona = await readOutputPersona(opts.personaFile)
  const userPayload = [
    `bubble_count: ${opts.bubbleCount}`,
    ...(opts.reportPath ? [`report_path: ${opts.reportPath}`] : []),
    '',
    'what_to_say:',
    opts.whatToSay,
  ].join('\n')

  let rawText = ''
  const usage = emptyUsage()

  try {
    for await (const ev of streamProvider(
      provider,
      {
        model: opts.unit.model,
        baseUrl,
        apiKey,
        system: { staticPrefix: persona, dynamicSuffix: '', full: persona },
        messages: [{ role: 'user', content: [{ type: 'text', text: userPayload }] }],
        maxOutputTokens: Math.min(4_096, profile.defaultMaxOutputTokens),
        reasoningEffort: opts.unit.reasoningEffort || 'low',
      },
      opts.signal,
    )) {
      if (ev.t === 'text_delta') {
        rawText += ev.text
        opts.emit({ t: 'text_delta', text: ev.text })
      } else if (ev.t === 'usage') {
        addUsage(usage, ev.usage)
      }
    }
  } catch (e) {
    if (opts.signal.aborted) {
      return { rawText, bubbles: rawText ? [rawText] : [], costUsd: 0, durationMs: Date.now() - startedAt }
    }
    opts.emit({
      t: 'status',
      message: `[output] ${opts.unit.label} failed (${e instanceof Error ? e.message : String(e)}) — falling back to raw payload.`,
    })
    return fallbackRender()
  }

  const costUsd = estimateCostUsd(profile, usage)
  opts.stats.tokensIn += usage.inputTokens
  opts.stats.tokensOut += usage.outputTokens
  opts.stats.cacheRead += usage.cacheReadTokens
  opts.stats.cacheWrite += usage.cacheWriteTokens
  opts.stats.cacheHitPct = calcCacheHit(opts.stats.tokensIn, opts.stats.cacheRead, opts.stats.cacheWrite)
  opts.stats.costUsd += costUsd
  opts.stats.apiCostUsd = (opts.stats.apiCostUsd ?? 0) + costUsd
  opts.stats.turns += 1
  opts.stats.model = opts.unit.model
  opts.emit({ t: 'stats', stats: opts.stats })

  const bubbles = rawText
    .split(/^\s*---BUBBLE---\s*$/m)
    .map((b) => b.trim())
    .filter(Boolean)

  return {
    rawText: rawText.trim(),
    bubbles: bubbles.length ? bubbles : [rawText.trim()],
    costUsd,
    durationMs: Date.now() - startedAt,
  }
}

export async function runRelayTurn(opts: {
  sessionId: string
  userText: string
  relayConfig: RelayConfig
  relayLog: RelayLogStore
  historyGraph?: HistoryGraphStore
  trajectoryScorer?: TrajectoryScorerStore
  claudePool: ClaudeStandbyPool
  podPlatform: string
  podShell?: 'git-bash' | 'powershell' | 'bash'
  podIsolation: string
  workspaceCwd?: string
  projectContext?: string
  pod: WorkspaceClient
  mcpHub: McpHub
  capabilityRegistry?: BrainCapabilityRegistry
  skills: PodSkill[]
  getMcpBridge: () => { url: string; token: string } | undefined
  stats: SessionStats
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
}): Promise<RelayTurnResult> {
  const turnId = randomUUID()
  const turnStartedAt = Date.now()
  // Max hops cap removed: relay is unlimited and purely progress-gated against blind ping-pong loops
  const guard = new RelayProgressGuard(0)
  const telemetry: TierTelemetry[] = []

  const sessionDigest = await opts.relayLog.buildSessionDigest(opts.sessionId, 5)
  await opts.relayLog.append(opts.sessionId, { kind: 'user_task', turnId, text: opts.userText })
  opts.emit({
    t: 'relay_turn_start',
    turnId,
    directive: opts.userText,
    maxHandovers: 0,
  })

  let currentTier: BrainTier = 'tier1'
  let currentBrief = ''
  let currentArtifacts: string[] = []
  let totalCostUsd = 0
  let totalTurns = 0
  let finalPayload: { whatToSay: string; bubbleCount: number; reportPath?: string; from: BrainTier } | undefined

  for (let hop = 0; ; hop++) {
    if (opts.signal.aborted) break

    const activeTier: BrainTier = currentTier
    const unit: RelayUnitConfig = opts.relayConfig.units[activeTier]
    const systemPrompt = buildTierSystemPrompt(
      activeTier,
      opts.podPlatform,
      opts.podIsolation,
      opts.skills,
      unit.customPolicy,
      opts.mcpHub.getConfiguredNames(),
      {
        podShell: opts.podShell,
        nativeClaudeSkills: unit.backend === 'claude-sdk' && Boolean(opts.workspaceCwd),
        projectContext: unit.backend === 'claude-sdk' && Boolean(opts.workspaceCwd) ? undefined : opts.projectContext,
      },
    )
    const unitPrompt = buildUnitInputPrompt({
      userTask: opts.userText,
      brief: currentBrief,
      sessionDigest,
      artifacts: currentArtifacts,
      reasoningEffort: unit.reasoningEffort,
      peerCapabilities: opts.capabilityRegistry?.buildPeerCapabilitiesBlock(activeTier, opts.relayConfig),
      isInitialTier: hop === 0,
    })

    await opts.relayLog.append(opts.sessionId, {
      kind: 'unit_start',
      turnId,
      tier: activeTier,
      model: unit.model,
      effort: unit.reasoningEffort,
      spawnMs: 0,
      brief: currentBrief,
    })

    opts.emit({
      t: 'relay_unit_start',
      turnId,
      tier: activeTier,
      model: unit.model,
      effort: unit.reasoningEffort,
      spawnMs: 0,
      brief: currentBrief || opts.userText,
    })
    opts.emit({
      t: 'status',
      message: `[relay] Active unit: ${unit.label} (${unit.model}, effort=${unit.reasoningEffort ?? 'default'})`,
    })

    const onToolLog = async (ev: {
      phase: 'start' | 'done'
      id: string
      name: string
      input: Record<string, unknown>
      ok?: boolean
      output?: string
      durationMs?: number
      isControlTool?: boolean
    }) => {
      if (ev.phase === 'start') {
        opts.emit({ t: 'tool_start', id: ev.id, name: `${currentTier}:${ev.name}`, input: ev.input })
        await opts.relayLog.append(opts.sessionId, {
          kind: 'tool_call',
          turnId,
          tier: currentTier,
          id: ev.id,
          name: ev.name,
          input: ev.input,
        })
      } else {
        const clipped = (ev.output ?? '').length > 2400 ? `${ev.output!.slice(0, 2400)}\n... [truncated]` : (ev.output ?? '')
        opts.emit({
          t: 'tool_done',
          id: ev.id,
          name: `${currentTier}:${ev.name}`,
          ok: ev.ok !== false,
          output: clipped,
          durationMs: ev.durationMs ?? 0,
        })
        await opts.relayLog.append(opts.sessionId, {
          kind: 'tool_result',
          turnId,
          tier: currentTier,
          id: ev.id,
          name: ev.name,
          ok: ev.ok !== false,
          output: ev.output ?? '',
          durationMs: ev.durationMs ?? 0,
        })
        if (!ev.isControlTool && ev.name !== 'read_relay_log') {
          guard.recordWorkTool(ev.name, ev.input, ev.ok !== false)
        }
      }
    }

    const onReadRelayLog = (args: ReadRelayLogArgs) =>
      opts.relayLog.queryFormatted(args.sessionId || opts.sessionId, args)

    const onHistorySearch: BoundRelayRuntime['onHistorySearch'] = opts.historyGraph
      ? async (args) => {
          const res = await opts.historyGraph!.search({
            query: args.query,
            sessionId: args.sessionId,
            before: args.before,
            after: args.after,
            hops: args.hops,
            topK: args.topK,
            embeddingCfg: opts.relayConfig.embedding,
          })
          return res.formatted
        }
      : undefined

    const onHistoryTraverse: BoundRelayRuntime['onHistoryTraverse'] = opts.historyGraph
      ? async (args) => opts.historyGraph!.traverse(args).formatted
      : undefined

    const onScoreAction: BoundRelayRuntime['onScoreAction'] = async (args) => {
      const sid = args.sessionId || opts.sessionId
      const entries = await opts.relayLog.read(sid)
      const targetTurnId = args.turnId || [...entries].reverse().find((e) => e.turnId !== turnId)?.turnId || turnId
      const report = scoreCerberusTurn({
        sessionId: sid,
        turnId: targetTurnId,
        entries,
        workspaceRoot: opts.workspaceCwd,
      })
      if (args.includePathAnalysis === false) {
        report.path_analysis.candidate_path = []
      }
      opts.trajectoryScorer?.saveReport(report)
      return args.format === 'yaml' ? toYaml(report) : JSON.stringify(report, null, 2)
    }

    const onSkillCandidates: BoundRelayRuntime['onSkillCandidates'] = opts.trajectoryScorer
      ? async (args) => {
          const st = opts.trajectoryScorer!
          if (args.action === 'list') return JSON.stringify(st.listCandidates(), null, 2)
          if (!args.candidateId) return JSON.stringify({ ok: false, error: 'candidateId is required' })
          if (args.action === 'validate') {
            return JSON.stringify(
              st.recordValidation({
                candidateId: args.candidateId,
                passed: args.passed === true,
                candidateQuality: args.candidateQuality ?? 0.9,
                baselineQuality: args.baselineQuality ?? 0.85,
                candidateCost: args.candidateCost ?? 1,
                baselineCost: args.baselineCost ?? 2,
                riskScore: args.riskScore ?? 0.2,
                notes: args.notes,
              }),
              null,
              2,
            )
          }
          if (args.action === 'promote') return JSON.stringify(st.promoteCandidate(args.candidateId), null, 2)
          if (args.action === 'deprecate') return JSON.stringify(st.deprecateCandidate(args.candidateId), null, 2)
          if (args.action === 'mark_optimized') return JSON.stringify(st.markOptimized(args.candidateId), null, 2)
          return JSON.stringify({ ok: false, error: 'unknown action' })
        }
      : undefined

    const onHandoverCheck = (args: { target: BrainTier; brief: string; artifacts: string[] }) => {
      const check = guard.checkAndAcceptHandover(activeTier, args.target)
      if (!check.ok) {
        opts.emit({
          t: 'relay_guard_block',
          turnId,
          from: activeTier,
          to: args.target,
          reason: check.message,
        })
      }
      return check
    }

    const onFinishCheck = (args: { what_to_say: string }) => {
      if (!args.what_to_say.trim()) {
        return { ok: false, message: 'what_to_say cannot be empty.' }
      }
      return { ok: true, message: 'finishTask accepted. Handing off to Output Unit.' }
    }

    const runRes: Awaited<ReturnType<typeof runClaudeBrainUnit>> =
      unit.backend === 'claude-sdk'
        ? await runClaudeBrainUnit({
            tier: activeTier,
            unit,
            systemPrompt,
            unitPrompt,
            podPlatform: opts.podPlatform,
            podShell: opts.podShell,
            workspaceCwd: opts.workspaceCwd,
            pool: opts.claudePool,
            prewarm: opts.relayConfig.prewarmClaudePool,
            pod: opts.pod,
            mcpHub: opts.mcpHub,
            skills: opts.skills,
            getMcpBridge: opts.getMcpBridge,
            stats: opts.stats,
            signal: opts.signal,
            emit: opts.emit,
            onReadRelayLog,
            onHistorySearch,
            onHistoryTraverse,
            onScoreAction,
            onSkillCandidates,
            onToolLog,
            onHandoverCheck,
            onFinishCheck,
          })
        : await runProviderBrainUnit({
            tier: currentTier,
            unit,
            systemPrompt,
            unitPrompt,
            podPlatform: opts.podPlatform,
            podShell: opts.podShell,
            pod: opts.pod,
            mcpHub: opts.mcpHub,
            skills: opts.skills,
            getMcpBridge: opts.getMcpBridge,
            stats: opts.stats,
            signal: opts.signal,
            emit: opts.emit,
            onReadRelayLog,
            onHistorySearch,
            onHistoryTraverse,
            onScoreAction,
            onSkillCandidates,
            onToolLog,
            onHandoverCheck,
            onFinishCheck,
          })

    await opts.relayLog.append(opts.sessionId, {
      kind: 'unit_done',
      turnId,
      tier: activeTier,
      model: unit.model,
      status: runRes.error && !runRes.control ? 'halted' : 'complete',
      durationMs: runRes.durationMs,
      toolCalls: runRes.toolCalls,
      tokensIn: runRes.usage.inputTokens,
      tokensOut: runRes.usage.outputTokens,
      cacheRead: runRes.usage.cacheReadTokens,
      costUsd: runRes.costUsd,
      ...(runRes.error ? { error: runRes.error } : {}),
    })

    totalCostUsd += runRes.costUsd
    totalTurns += runRes.turns
    telemetry.push({
      tier: currentTier,
      model: unit.model,
      spawnMs: runRes.spawnMs,
      durationMs: runRes.durationMs,
      toolCalls: runRes.toolCalls,
      costUsd: runRes.costUsd,
    })

    if (opts.signal.aborted) break

    if (runRes.error && !runRes.control) {
      opts.emit({
        t: 'relay_unit_done',
        turnId,
        tier: activeTier,
        status: 'halted',
        durationMs: runRes.durationMs,
        toolCalls: runRes.toolCalls,
        costUsd: runRes.costUsd,
      })
      opts.emit({ t: 'turn_done', ok: false, error: runRes.error, turns: totalTurns, costUsd: totalCostUsd })
      return {
        ok: false,
        interrupted: false,
        finalText: '',
        bubbles: [],
        handovers: guard.handoverCount,
        costUsd: totalCostUsd,
        turns: totalTurns,
        telemetry,
        error: runRes.error,
      }
    }

    opts.emit({
      t: 'relay_unit_done',
      turnId,
      tier: activeTier,
      status: 'complete',
      durationMs: runRes.durationMs,
      toolCalls: runRes.toolCalls,
      costUsd: runRes.costUsd,
    })

    if (runRes.control?.kind === 'handover') {
      const { actionsText, artifacts: verifiedArtifacts } = guard.consumeVerifiedDelta()
      const mergedArtifacts = [...new Set([...runRes.control.artifacts, ...verifiedArtifacts])]
      const nextBrief = [runRes.control.brief.trim(), actionsText].filter(Boolean).join('\n\n')

      await opts.relayLog.append(opts.sessionId, {
        kind: 'handover',
        turnId,
        from: activeTier,
        to: runRes.control.target,
        brief: nextBrief,
        artifacts: mergedArtifacts,
      })

      opts.emit({
        t: 'relay_handover',
        turnId,
        from: activeTier,
        to: runRes.control.target,
        hop: guard.handoverCount,
        maxHops: opts.relayConfig.maxHandoversPerTurn,
        brief: nextBrief,
        artifacts: mergedArtifacts,
      })

      opts.emit({
        t: 'status',
        message: `[relay] Handover ${activeTier} -> ${runRes.control.target} (hop #${guard.handoverCount})`,
      })

      currentTier = runRes.control.target
      currentBrief = nextBrief
      currentArtifacts = mergedArtifacts
      continue
    }

    if (runRes.control?.kind === 'finish') {
      finalPayload = {
        from: currentTier,
        whatToSay: runRes.control.whatToSay,
        bubbleCount: runRes.control.bubbleCount,
        reportPath: runRes.control.reportPath,
      }
      break
    }

    // Auto-escalate to tier3 if tier1/tier2 exhausted maxSteps without finishing
    if (runRes.exhaustedMaxSteps && activeTier !== 'tier3') {
      const autoCheck = guard.checkAndAcceptHandover(activeTier, 'tier3')
      if (autoCheck.ok) {
        const { actionsText, artifacts: verifiedArtifacts } = guard.consumeVerifiedDelta()
        const mergedArtifacts = [...new Set([...currentArtifacts, ...verifiedArtifacts])]
        const escalationBrief = [
          `[Auto-escalation] ${activeTier} (${unit.model}) exhausted its ${unit.maxSteps}-step budget (${runRes.toolCalls} tool calls) without calling finishTask() or handoverTask().`,
          runRes.fallbackText.trim() ? `Partial summary from ${activeTier}:\n${runRes.fallbackText.trim()}` : '',
          actionsText,
          'Use read_relay_log() to inspect verified outputs already collected, avoid repeating completed work, and conclude via finishTask().',
        ]
          .filter(Boolean)
          .join('\n\n')

        await opts.relayLog.append(opts.sessionId, {
          kind: 'handover',
          turnId,
          from: activeTier,
          to: 'tier3',
          brief: escalationBrief,
          artifacts: mergedArtifacts,
        })

        opts.emit({
          t: 'relay_handover',
          turnId,
          from: activeTier,
          to: 'tier3',
          hop: guard.handoverCount,
          maxHops: opts.relayConfig.maxHandoversPerTurn,
          brief: escalationBrief,
          artifacts: mergedArtifacts,
        })

        opts.emit({
          t: 'status',
          message: `[relay] Auto-escalated ${activeTier} -> tier3 after hitting maxSteps (${unit.maxSteps})`,
        })

        currentTier = 'tier3'
        currentBrief = escalationBrief
        currentArtifacts = mergedArtifacts
        continue
      }
    }

    // Fallback if a unit ended with plain text instead of calling finishTask
    const fallbackSummary =
      runRes.fallbackText.trim() ||
      (runRes.exhaustedMaxSteps
        ? `${activeTier} (${unit.model}) reached its ${unit.maxSteps}-step limit after ${runRes.toolCalls} tool calls without calling finishTask(). Check the relay log for partial findings or raise maxSteps.`
        : '(unit completed without explicit finishTask output)')
    finalPayload = {
      from: currentTier,
      whatToSay: fallbackSummary,
      bubbleCount: 1,
    }
    break
  }

  if (opts.signal.aborted) {
    opts.emit({ t: 'turn_done', ok: false, interrupted: true, turns: totalTurns, costUsd: totalCostUsd })
    return {
      ok: false,
      interrupted: true,
      finalText: '',
      bubbles: [],
      handovers: guard.handoverCount,
      costUsd: totalCostUsd,
      turns: totalTurns,
      telemetry,
    }
  }

  if (!finalPayload) {
    const err = 'Relay loop exhausted max hops without finishTask.'
    opts.emit({ t: 'turn_done', ok: false, error: err, turns: totalTurns, costUsd: totalCostUsd })
    return {
      ok: false,
      interrupted: false,
      finalText: '',
      bubbles: [],
      handovers: guard.handoverCount,
      costUsd: totalCostUsd,
      turns: totalTurns,
      telemetry,
      error: err,
    }
  }

  await opts.relayLog.append(opts.sessionId, {
    kind: 'finish',
    turnId,
    from: finalPayload.from,
    whatToSay: finalPayload.whatToSay,
    bubbleCount: finalPayload.bubbleCount,
    reportPath: finalPayload.reportPath,
  })

  const outputUnit = opts.relayConfig.units.output
  opts.emit({
    t: 'relay_output_start',
    turnId,
    model: outputUnit.model,
    reportPath: finalPayload.reportPath,
  })
  opts.emit({
    t: 'status',
    message: `[relay] Rendering output via ${outputUnit.label} (${outputUnit.model}, effort=${outputUnit.reasoningEffort ?? 'low'})`,
  })

  const outRes = await runOutputUnit({
    unit: outputUnit,
    personaFile: opts.relayConfig.personaFile,
    whatToSay: finalPayload.whatToSay,
    bubbleCount: finalPayload.bubbleCount,
    reportPath: finalPayload.reportPath,
    stats: opts.stats,
    signal: opts.signal,
    emit: opts.emit,
  })

  totalCostUsd += outRes.costUsd
  totalTurns += 1
  opts.stats.apiMs += Date.now() - turnStartedAt
  telemetry.push({
    tier: 'output',
    model: outputUnit.model,
    spawnMs: 0,
    durationMs: outRes.durationMs,
    toolCalls: 0,
    costUsd: outRes.costUsd,
  })

  await opts.relayLog.append(opts.sessionId, {
    kind: 'output',
    turnId,
    model: outputUnit.model,
    bubbles: outRes.bubbles,
    rawText: outRes.rawText,
    durationMs: outRes.durationMs,
  })

  if (opts.historyGraph) {
    const graph = opts.historyGraph
    const embCfg = opts.relayConfig.embedding
    void opts.relayLog
      .read(opts.sessionId)
      .then((entries) => graph.indexSessionFromEntries(opts.sessionId, entries, embCfg, { onlyTurnId: turnId }))
      .catch((e) => console.warn('[history-graph] post-turn index failed:', e instanceof Error ? e.message : e))
  }

  opts.emit({
    t: 'relay_output_done',
    turnId,
    bubbles: outRes.bubbles,
    rawText: outRes.rawText,
    reportPath: finalPayload.reportPath,
    durationMs: outRes.durationMs,
    costUsd: outRes.costUsd,
  })

  opts.emit({
    t: 'turn_done',
    ok: !opts.signal.aborted,
    interrupted: opts.signal.aborted,
    turns: totalTurns,
    costUsd: totalCostUsd,
  })

  return {
    ok: !opts.signal.aborted,
    interrupted: opts.signal.aborted,
    finalText: outRes.rawText,
    bubbles: outRes.bubbles,
    reportPath: finalPayload.reportPath,
    handovers: guard.handoverCount,
    costUsd: totalCostUsd,
    turns: totalTurns,
    telemetry,
  }
}
