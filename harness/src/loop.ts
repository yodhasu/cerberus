import { randomUUID } from 'node:crypto'
import type { PodSkill, WorkspaceClient } from './pod-client.ts'
import type { TranscriptRecord } from './transcript.ts'
import { estimateCostUsd, getModelProfile } from './providers/catalog.ts'
import { defaultBaseUrlFor, resolveApiKeyForProvider, streamProvider } from './providers/index.ts'
import {
  emptyUsage,
  ProviderError,
  type CanonicalContentBlock,
  type CanonicalMessage,
  type ProviderKind,
  type ProviderUsage,
  type StopReason,
  type SystemPromptParts,
} from './providers/types.ts'
import { StreamingToolExecutor, ToolRegistry, type HarnessEvent, type SessionStats } from './tools.ts'

export type HarnessConfig = {
  provider: ProviderKind
  model: string
  baseUrl?: string
  apiKey?: string
  maxTurns?: number
  reasoningEffort?: string
}

export type TurnResult = {
  ok: boolean
  interrupted: boolean
  assistantText: string
  usage: ProviderUsage
  costUsd: number
  turns: number
  error?: string
  messages: CanonicalMessage[]
}

const MAX_TRANSIENT_RETRIES = 3

function addUsage(acc: ProviderUsage, u: ProviderUsage): void {
  acc.inputTokens += u.inputTokens
  acc.outputTokens += u.outputTokens
  acc.cacheReadTokens += u.cacheReadTokens
  acc.cacheWriteTokens += u.cacheWriteTokens
}

export function buildWorkspaceSystemPrompt(
  podPlatform: string,
  podIsolation: string,
  skills: PodSkill[] = [],
  opts?: { podShell?: 'git-bash' | 'powershell' | 'bash'; projectContext?: string },
): SystemPromptParts {
  const shell = opts?.podShell ?? (podPlatform === 'win32' ? 'powershell' : 'bash')
  const shellLine =
    shell === 'git-bash'
      ? '- Bash runs inside Git Bash on Windows (POSIX syntax: `&&`, pipes, `grep`, `head`, `tail`, `awk`, `sed`, forward-slash paths; avoid PowerShell-only cmdlets).'
      : '- Use Bash for quick commands, and sandbox_run for multi-step scripts or background tasks.'

  const shownSkills = skills.slice(0, 120)
  const maxDescLen = skills.length > 60 ? 130 : 180
  const overflow =
    skills.length > shownSkills.length
      ? `\n(+${skills.length - shownSkills.length} more — call load_skill({ query: "keyword" }) to search all ${skills.length} skills.)`
      : ''
  const skillBlock = shownSkills.length
    ? [
        '',
        '<skills>',
        'Available Claude Code skills & plugin commands (call load_skill({ name }) before following one, or load_skill({ query }) to search):',
        ...shownSkills.map((s) => {
          const desc = s.description.replace(/\s+/g, ' ').trim()
          const shortDesc = desc.length > maxDescLen ? `${desc.slice(0, maxDescLen - 3)}...` : desc
          return `- \`${s.name}\`${s.scope && s.scope !== 'workspace' ? ` [${s.scope}]` : ''}: ${shortDesc}`
        }),
        ...(overflow ? [overflow] : []),
        '</skills>',
      ].join('\n')
    : ''

  const staticPrefix = [
    'You are an AI engineering assistant operating inside Project Cerberus.',
    'Architecture: Your runtime (AI harness) is isolated from the user workspace pod. Every file, shell, and sandbox_run tool call executes remotely inside the user workspace mounted at /workspace.',
    `Pod environment: platform=${podPlatform}, shell=${shell}, isolation=${podIsolation}, workspace=/workspace.`,
    'Guidelines:',
    '- Always inspect files with Read/Glob/Grep before editing.',
    '- Use Edit for surgical changes and Write for new files.',
    shellLine,
    '- Use Bash for quick commands, and sandbox_run for multi-step scripts or background tasks.',
    '- Use mcp_discover and mcp_run to interact with configured MCP servers.',
    '- When a task matches an installed skill in <skills>, call load_skill({ name }) first and follow its instructions.',
    '- Keep responses concise, accurate, and grounded in actual tool output.',
    opts?.projectContext?.trim() ? `\n${opts.projectContext.trim()}` : '',
    skillBlock,
  ]
    .filter(Boolean)
    .join('\n')

  return { staticPrefix, dynamicSuffix: '', full: staticPrefix }
}

export async function runAgentTurn(opts: {
  config: HarnessConfig
  system: SystemPromptParts
  messages: CanonicalMessage[]
  registry: ToolRegistry
  pod: WorkspaceClient
  stats: SessionStats
  signal: AbortSignal
  emit: (ev: HarnessEvent) => void
  onRecord?: (rec: TranscriptRecord) => Promise<void> | void
}): Promise<TurnResult> {
  const { config, registry, pod, stats, signal, emit } = opts
  const turnStartedAt = Date.now()
  const profile = getModelProfile(config.model, config.provider)
  const apiKey = config.apiKey || resolveApiKeyForProvider(config.provider)
  const baseUrl = config.baseUrl || defaultBaseUrlFor(config.provider)
  const maxTurns = config.maxTurns ?? 25
  const providerTools = registry.toProviderDefs()

  const messages: CanonicalMessage[] = [...opts.messages]
  const totalUsage = emptyUsage()
  let assistantText = ''
  let turns = 0

  if (!apiKey) {
    const err = `Missing API key for provider "${config.provider}". Set LLM_API_KEY (or ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY) in .env.`
    emit({ t: 'turn_done', ok: false, error: err, turns: 0, costUsd: 0 })
    return { ok: false, interrupted: false, assistantText: '', usage: totalUsage, costUsd: 0, turns: 0, error: err, messages }
  }

  for (let step = 0; step < maxTurns; step++) {
    if (signal.aborted) break
    turns++

    const executor = new StreamingToolExecutor(registry, { pod, signal, emit })
    let stepText = ''
    let stepReasoningText = ''
    let stepReasoningOpaque: unknown
    let stopReason: StopReason = 'end_turn'
    const stepUsage = emptyUsage()
    const toolCalls: { id: string; name: string; input: Record<string, unknown> }[] = []

    let streamOk = false
    let lastError: string | undefined

    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      try {
        for await (const ev of streamProvider(
          config.provider,
          {
            model: config.model,
            baseUrl,
            apiKey,
            system: opts.system,
            messages,
            tools: providerTools,
            maxOutputTokens: Math.min(16_384, profile.defaultMaxOutputTokens),
            reasoningEffort: config.reasoningEffort || 'medium',
          },
          signal,
        )) {
          if (ev.t === 'text_delta') {
            stepText += ev.text
            assistantText += ev.text
            emit({ t: 'text_delta', text: ev.text })
          } else if (ev.t === 'reasoning_delta') {
            stepReasoningText += ev.text
            emit({ t: 'reasoning_delta', text: ev.text })
          } else if (ev.t === 'reasoning_done') {
            if (ev.text) stepReasoningText = ev.text
            if (ev.opaque !== undefined) stepReasoningOpaque = ev.opaque
          } else if (ev.t === 'tool_call_done') {
            toolCalls.push({ id: ev.id, name: ev.name, input: ev.input })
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
        if (signal.aborted || (e instanceof ProviderError && e.kind === 'aborted')) {
          const costUsd = estimateCostUsd(profile, totalUsage)
          emit({ t: 'turn_done', ok: false, interrupted: true, turns, costUsd })
          return { ok: false, interrupted: true, assistantText, usage: totalUsage, costUsd, turns, messages }
        }
        const retryable = e instanceof ProviderError && e.retryable && attempt < MAX_TRANSIENT_RETRIES
        lastError = e instanceof Error ? e.message : String(e)
        if (!retryable) break
        const delayMs = e.retryAfterMs ?? Math.min(1500 * 2 ** attempt, 10_000)
        emit({ t: 'status', message: `Transient provider error (${e.kind}), retrying in ${Math.round(delayMs / 1000)}s...` })
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }

    if (!streamOk) {
      const costUsd = estimateCostUsd(profile, totalUsage)
      emit({ t: 'turn_done', ok: false, error: lastError || 'Provider request failed', turns, costUsd })
      return {
        ok: false,
        interrupted: false,
        assistantText,
        usage: totalUsage,
        costUsd,
        turns,
        error: lastError || 'Provider request failed',
        messages,
      }
    }

    addUsage(totalUsage, stepUsage)
    stats.tokensIn += stepUsage.inputTokens
    stats.tokensOut += stepUsage.outputTokens
    stats.cacheRead += stepUsage.cacheReadTokens
    stats.cacheWrite += stepUsage.cacheWriteTokens
    const cacheDenom = stats.tokensIn + stats.cacheRead + stats.cacheWrite
    stats.cacheHitPct = cacheDenom > 0 ? Math.round((stats.cacheRead / cacheDenom) * 1000) / 10 : 0
    stats.turns += 1
    stats.model = config.model
    stats.costUsd += estimateCostUsd(profile, stepUsage)
    stats.apiMs += Date.now() - turnStartedAt
    const estUsed = Math.max(
      stepUsage.inputTokens + stepUsage.cacheReadTokens + stepUsage.cacheWriteTokens,
      Math.ceil((opts.system.full.length + JSON.stringify(messages).length) / 4),
    )
    stats.context = {
      used: estUsed,
      max: profile.maxTokens,
      pct: Math.min(100, Math.round((estUsed / profile.maxTokens) * 1000) / 10),
    }
    emit({ t: 'stats', stats })

    const assistantBlocks: CanonicalContentBlock[] = []
    if (stepReasoningText || stepReasoningOpaque !== undefined) {
      assistantBlocks.push({
        type: 'reasoning',
        provider: config.provider,
        ...(stepReasoningText ? { text: stepReasoningText } : {}),
        ...(stepReasoningOpaque !== undefined ? { opaque: stepReasoningOpaque } : {}),
      })
    }
    if (stepText) {
      assistantBlocks.push({ type: 'text', text: stepText })
      await opts.onRecord?.({ type: 'assistant', uuid: randomUUID(), ts: Date.now(), text: stepText, model: config.model })
    }
    for (const tc of toolCalls) {
      assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      await opts.onRecord?.({ type: 'tool_use', uuid: randomUUID(), ts: Date.now(), id: tc.id, name: tc.name, input: tc.input })
    }
    if (assistantBlocks.length) {
      messages.push({ role: 'assistant', content: assistantBlocks })
    }

    if (toolCalls.length === 0) {
      break
    }

    const outcomes = await executor.drain()
    const toolResultBlocks: CanonicalContentBlock[] = []
    for (const o of outcomes) {
      await opts.onRecord?.({
        type: 'tool_result',
        uuid: randomUUID(),
        ts: Date.now(),
        id: o.id,
        name: o.name,
        output: o.output,
        isError: o.isError,
      })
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
    messages.push({ role: 'user', content: toolResultBlocks })

    if (stopReason === 'end_turn' && toolCalls.length === 0) break
  }

  const costUsd = estimateCostUsd(profile, totalUsage)
  emit({ t: 'turn_done', ok: !signal.aborted, interrupted: signal.aborted, turns, costUsd })
  return {
    ok: !signal.aborted,
    interrupted: signal.aborted,
    assistantText,
    usage: totalUsage,
    costUsd,
    turns,
    messages,
  }
}
