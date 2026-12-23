import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PodSkill } from './pod-client.ts'
import type { EffortLevel } from './providers/catalog.ts'
import type { ProviderKind } from './providers/types.ts'

export type BrainTier = 'tier1' | 'tier2' | 'tier3'
export type RelayUnitId = BrainTier | 'output'
export type UnitBackend = 'claude-sdk' | 'provider-api'

export type RelayUnitConfig = {
  id: RelayUnitId
  label: string
  backend: UnitBackend
  provider?: ProviderKind
  model: string
  baseUrl?: string
  apiKeyEnv?: string
  apiKey?: string
  reasoningEffort?: EffortLevel
  maxSteps: number
  customPolicy?: string
  customCapabilities?: string
}

export type EmbeddingProviderKind = 'gemini' | 'openai-compatible'
export type EmbeddingDimensions = 768 | 1536 | 3072

export type EmbeddingConfig = {
  enabled: boolean
  provider: EmbeddingProviderKind
  model: string
  dimensions: EmbeddingDimensions
  baseUrl?: string
  apiKey?: string
}

export type PersistedRelaySettings = {
  engine?: 'claude-code' | 'custom' | 'relay'
  maxHandoversPerTurn?: number
  prewarmClaudePool?: boolean
  localWorkspacePath?: string
  recentWorkspaces?: string[]
  embedding?: Partial<EmbeddingConfig>
  units?: Partial<
    Record<
      RelayUnitId,
      {
        backend?: UnitBackend
        provider?: ProviderKind
        model?: string
        baseUrl?: string
        apiKey?: string
        reasoningEffort?: EffortLevel
        maxSteps?: number
        customPolicy?: string
        customCapabilities?: string
      }
    >
  >
}

export type RelayConfig = {
  units: Record<RelayUnitId, RelayUnitConfig>
  embedding: EmbeddingConfig
  maxHandoversPerTurn: number
  personaFile: string
  prewarmClaudePool: boolean
  localWorkspacePath?: string
  recentWorkspaces: string[]
}

export const DEFAULT_OUTPUT_PERSONA = `# Output Unit Persona

You are the user-facing voice of Project Cerberus.
The thinking units already did the engineering/diagnostic work — your only job is to deliver the result cleanly with good vibes.

## Style Rules
- Keep it short, casual, and direct. No corporate fluff, no long markdown walls of text.
- Respect the requested \`bubble_count\` (1 to 4 short chat bubbles). Separate multiple bubbles with a line containing only \`---BUBBLE---\`.
- Never invent facts, file paths, or command results that weren't in the handoff payload.
- If a \`report_path\` is provided, give the quick TL;DR and explicitly point to that file path so the user can read the full report when they want.
- Keep code snippets, file paths, and identifiers verbatim.
`

export function createDefaultRelayConfig(harnessDataDir: string): RelayConfig {
  return {
    units: {
      tier1: {
        id: 'tier1',
        label: 'Tier 1 (Haiku 5.5)',
        backend: 'claude-sdk',
        model: process.env.RELAY_TIER1_MODEL || 'haiku',
        reasoningEffort: (process.env.RELAY_TIER1_EFFORT as EffortLevel) || 'medium',
        maxSteps: Number(process.env.RELAY_TIER1_MAX_STEPS || 12),
      },
      tier2: {
        id: 'tier2',
        label: 'Tier 2 (DeepSeek Flash)',
        backend: 'provider-api',
        provider: 'openai-chat',
        model: process.env.RELAY_TIER2_MODEL || 'deepseek-flash',
        baseUrl: process.env.RELAY_TIER2_BASE_URL || 'https://api.deepseek.com/v1',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        reasoningEffort: (process.env.RELAY_TIER2_EFFORT as EffortLevel) || 'medium',
        maxSteps: Number(process.env.RELAY_TIER2_MAX_STEPS || 20),
      },
      tier3: {
        id: 'tier3',
        label: 'Tier 3 (Opus 5.5)',
        backend: 'claude-sdk',
        model: process.env.RELAY_TIER3_MODEL || 'opus',
        reasoningEffort: (process.env.RELAY_TIER3_EFFORT as EffortLevel) || 'high',
        maxSteps: Number(process.env.RELAY_TIER3_MAX_STEPS || 25),
      },
      output: {
        id: 'output',
        label: 'Output Unit (GPT-6 Luna)',
        backend: 'provider-api',
        provider: 'openai-responses',
        model: process.env.RELAY_OUTPUT_MODEL || 'gpt-6-luna',
        baseUrl: process.env.RELAY_OUTPUT_BASE_URL || 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        reasoningEffort: (process.env.RELAY_OUTPUT_EFFORT as EffortLevel) || 'low',
        maxSteps: 1,
      },
    },
    embedding: {
      enabled: process.env.EMBEDDING_ENABLED !== '0',
      provider: (process.env.EMBEDDING_PROVIDER === 'openai-compatible' ? 'openai-compatible' : 'gemini') as EmbeddingProviderKind,
      model: process.env.EMBEDDING_MODEL || 'gemini-embedding-2',
      dimensions: ([768, 1536, 3072].includes(Number(process.env.EMBEDDING_DIMENSIONS))
        ? Number(process.env.EMBEDDING_DIMENSIONS)
        : 1536) as EmbeddingDimensions,
      baseUrl: process.env.EMBEDDING_BASE_URL || 'https://generativelanguage.googleapis.com',
    },
    maxHandoversPerTurn: Number(process.env.RELAY_MAX_HANDOVERS ?? 0), // 0 = unlimited (progress-gated bounce guard still active)
    personaFile: process.env.RELAY_PERSONA_FILE || join(harnessDataDir, 'output-persona.md'),
    prewarmClaudePool: process.env.RELAY_PREWARM !== '0',
    recentWorkspaces: [],
  }
}

export async function ensureOutputPersonaFile(personaFile: string): Promise<string> {
  if (!existsSync(personaFile)) {
    await mkdir(dirname(personaFile), { recursive: true })
    await writeFile(personaFile, DEFAULT_OUTPUT_PERSONA, 'utf8')
  }
  return personaFile
}

export async function readOutputPersona(personaFile: string): Promise<string> {
  await ensureOutputPersonaFile(personaFile)
  try {
    const raw = await readFile(personaFile, 'utf8')
    return raw.trim() || DEFAULT_OUTPUT_PERSONA
  } catch {
    return DEFAULT_OUTPUT_PERSONA
  }
}

export async function writeOutputPersona(personaFile: string, content: string): Promise<void> {
  await mkdir(dirname(personaFile), { recursive: true })
  await writeFile(personaFile, content.trim() ? content : DEFAULT_OUTPUT_PERSONA, 'utf8')
}

export function relaySettingsFilePath(harnessDataDir: string): string {
  return join(harnessDataDir, 'relay-settings.json')
}

export async function loadPersistedRelaySettings(
  harnessDataDir: string,
  relayConfig: RelayConfig,
): Promise<{ engine?: 'claude-code' | 'custom' | 'relay' }> {
  const file = relaySettingsFilePath(harnessDataDir)
  if (!existsSync(file)) return {}
  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as PersistedRelaySettings
    if (typeof saved.maxHandoversPerTurn === 'number' && saved.maxHandoversPerTurn >= 0) {
      relayConfig.maxHandoversPerTurn = saved.maxHandoversPerTurn === 0 ? 0 : Math.min(200, Math.round(saved.maxHandoversPerTurn))
    }
    if (typeof saved.prewarmClaudePool === 'boolean') {
      relayConfig.prewarmClaudePool = saved.prewarmClaudePool
    }
    if (typeof saved.localWorkspacePath === 'string' && saved.localWorkspacePath.trim()) {
      relayConfig.localWorkspacePath = saved.localWorkspacePath.trim()
    }
    if (Array.isArray(saved.recentWorkspaces)) {
      relayConfig.recentWorkspaces = saved.recentWorkspaces.filter((p): p is string => typeof p === 'string' && Boolean(p.trim())).slice(0, 8)
    }
    if (saved.embedding && typeof saved.embedding === 'object') {
      const emb = saved.embedding
      if (typeof emb.enabled === 'boolean') relayConfig.embedding.enabled = emb.enabled
      if (emb.provider === 'gemini' || emb.provider === 'openai-compatible') relayConfig.embedding.provider = emb.provider
      if (typeof emb.model === 'string' && emb.model.trim()) relayConfig.embedding.model = emb.model.trim()
      if (emb.dimensions === 768 || emb.dimensions === 1536 || emb.dimensions === 3072) {
        relayConfig.embedding.dimensions = emb.dimensions
      }
      if (typeof emb.baseUrl === 'string') relayConfig.embedding.baseUrl = emb.baseUrl.trim() || undefined
      if (typeof emb.apiKey === 'string') relayConfig.embedding.apiKey = emb.apiKey.trim() || undefined
    }
    if (saved.units && typeof saved.units === 'object') {
      for (const id of ['tier1', 'tier2', 'tier3', 'output'] as const) {
        const patch = saved.units[id]
        if (!patch) continue
        const target = relayConfig.units[id]
        if (patch.backend === 'claude-sdk' || patch.backend === 'provider-api') target.backend = patch.backend
        if (patch.provider) target.provider = patch.provider
        if (typeof patch.model === 'string' && patch.model.trim()) target.model = patch.model.trim()
        if (typeof patch.baseUrl === 'string') target.baseUrl = patch.baseUrl.trim() || undefined
        if (typeof patch.apiKey === 'string') target.apiKey = patch.apiKey.trim() || undefined
        if (typeof patch.reasoningEffort === 'string' && patch.reasoningEffort.trim()) {
          target.reasoningEffort = patch.reasoningEffort.trim() as EffortLevel
        }
        if (typeof patch.maxSteps === 'number' && patch.maxSteps >= 1) target.maxSteps = Math.round(patch.maxSteps)
        if (typeof patch.customPolicy === 'string') target.customPolicy = patch.customPolicy.trim() || undefined
        if (typeof patch.customCapabilities === 'string') target.customCapabilities = patch.customCapabilities.trim() || undefined
      }
    }
    return { engine: saved.engine }
  } catch {
    return {}
  }
}

export async function savePersistedRelaySettings(
  harnessDataDir: string,
  relayConfig: RelayConfig,
  engine?: 'claude-code' | 'custom' | 'relay',
): Promise<void> {
  const file = relaySettingsFilePath(harnessDataDir)
  await mkdir(dirname(file), { recursive: true })
  const payload: PersistedRelaySettings = {
    ...(engine ? { engine } : {}),
    maxHandoversPerTurn: relayConfig.maxHandoversPerTurn,
    prewarmClaudePool: relayConfig.prewarmClaudePool,
    ...(relayConfig.localWorkspacePath ? { localWorkspacePath: relayConfig.localWorkspacePath } : {}),
    ...(relayConfig.recentWorkspaces.length ? { recentWorkspaces: relayConfig.recentWorkspaces.slice(0, 8) } : {}),
    embedding: {
      enabled: relayConfig.embedding.enabled,
      provider: relayConfig.embedding.provider,
      model: relayConfig.embedding.model,
      dimensions: relayConfig.embedding.dimensions,
      baseUrl: relayConfig.embedding.baseUrl,
      apiKey: relayConfig.embedding.apiKey,
    },
    units: {
      tier1: {
        backend: relayConfig.units.tier1.backend,
        provider: relayConfig.units.tier1.provider,
        model: relayConfig.units.tier1.model,
        baseUrl: relayConfig.units.tier1.baseUrl,
        apiKey: relayConfig.units.tier1.apiKey,
        reasoningEffort: relayConfig.units.tier1.reasoningEffort,
        maxSteps: relayConfig.units.tier1.maxSteps,
        customPolicy: relayConfig.units.tier1.customPolicy,
        customCapabilities: relayConfig.units.tier1.customCapabilities,
      },
      tier2: {
        backend: relayConfig.units.tier2.backend,
        provider: relayConfig.units.tier2.provider,
        model: relayConfig.units.tier2.model,
        baseUrl: relayConfig.units.tier2.baseUrl,
        apiKey: relayConfig.units.tier2.apiKey,
        reasoningEffort: relayConfig.units.tier2.reasoningEffort,
        maxSteps: relayConfig.units.tier2.maxSteps,
        customPolicy: relayConfig.units.tier2.customPolicy,
        customCapabilities: relayConfig.units.tier2.customCapabilities,
      },
      tier3: {
        backend: relayConfig.units.tier3.backend,
        provider: relayConfig.units.tier3.provider,
        model: relayConfig.units.tier3.model,
        baseUrl: relayConfig.units.tier3.baseUrl,
        apiKey: relayConfig.units.tier3.apiKey,
        reasoningEffort: relayConfig.units.tier3.reasoningEffort,
        maxSteps: relayConfig.units.tier3.maxSteps,
        customPolicy: relayConfig.units.tier3.customPolicy,
        customCapabilities: relayConfig.units.tier3.customCapabilities,
      },
      output: {
        backend: relayConfig.units.output.backend,
        provider: relayConfig.units.output.provider,
        model: relayConfig.units.output.model,
        baseUrl: relayConfig.units.output.baseUrl,
        apiKey: relayConfig.units.output.apiKey,
        reasoningEffort: relayConfig.units.output.reasoningEffort,
        maxSteps: relayConfig.units.output.maxSteps,
      },
    },
  }
  await writeFile(file, JSON.stringify(payload, null, 2), 'utf8')
}

export function maskApiKey(key?: string): string | undefined {
  if (!key?.trim()) return undefined
  const k = key.trim()
  if (k.length <= 8) return '****'
  return `${k.slice(0, 4)}...${k.slice(-4)}`
}

export function resolveEmbeddingApiKey(cfg: EmbeddingConfig): string | undefined {
  if (cfg.apiKey?.trim()) return cfg.apiKey.trim()
  if (cfg.provider === 'gemini') {
    return process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || undefined
  }
  return process.env.OPENAI_API_KEY?.trim() || process.env.EMBEDDING_API_KEY?.trim() || undefined
}

export function resolveUnitApiKey(unit: RelayUnitConfig): string | undefined {
  if (unit.apiKey?.trim()) return unit.apiKey.trim()
  if (unit.apiKeyEnv && process.env[unit.apiKeyEnv]?.trim()) {
    return process.env[unit.apiKeyEnv]!.trim()
  }

  const provider = unit.provider ?? 'openai-chat'
  const baseUrl = (unit.baseUrl || '').toLowerCase()
  const model = (unit.model || '').toLowerCase()
  const llmProvider = (process.env.LLM_PROVIDER || '').trim().toLowerCase()
  const llmBase = (process.env.LLM_BASE_URL || '').trim().toLowerCase()
  const llmKey = process.env.LLM_API_KEY?.trim()

  const isDeepSeek = baseUrl.includes('deepseek') || model.includes('deepseek')
  const isOpenAi = provider === 'openai-responses' || baseUrl.includes('api.openai.com')

  if (isDeepSeek) {
    if (process.env.DEEPSEEK_API_KEY?.trim()) return process.env.DEEPSEEK_API_KEY.trim()
    if (llmKey && (llmBase.includes('deepseek') || llmProvider === 'openai-chat' || !llmProvider)) return llmKey
    return undefined
  }
  if (isOpenAi) {
    if (process.env.OPENAI_API_KEY?.trim()) return process.env.OPENAI_API_KEY.trim()
    if (llmKey && (llmProvider === 'openai-responses' || llmBase.includes('api.openai.com'))) return llmKey
    return undefined
  }
  if (provider === 'anthropic') {
    if (process.env.ANTHROPIC_API_KEY?.trim()) return process.env.ANTHROPIC_API_KEY.trim()
    if (llmKey && llmProvider === 'anthropic') return llmKey
    return undefined
  }
  if (provider === 'gemini') {
    if (process.env.GEMINI_API_KEY?.trim()) return process.env.GEMINI_API_KEY.trim()
    if (llmKey && llmProvider === 'gemini') return llmKey
    return undefined
  }
  return llmKey
}

export function buildTierSystemPrompt(
  tier: BrainTier,
  podPlatform: string,
  podIsolation: string,
  skills: PodSkill[] = [],
  customPolicy?: string,
  mcpServerNames: string[] = [],
  opts?: {
    podShell?: 'git-bash' | 'powershell' | 'bash'
    nativeClaudeSkills?: boolean
    projectContext?: string
  },
): string {
  const nativeClaudeSkills = opts?.nativeClaudeSkills === true
  const podShell = opts?.podShell ?? (podPlatform === 'win32' ? 'powershell' : 'bash')

  const isNestedSubrepoSkill = (s: PodSkill) =>
    s.scope === 'workspace' && /^(.+?)\/\.(?:claude|agents|codex)\/skills\//.test(s.path)

  const listedSkills = nativeClaudeSkills ? skills.filter(isNestedSubrepoSkill) : skills

  const formatSkillLine = (s: PodSkill, maxLen: number) => {
    const nestedMatch = s.scope === 'workspace' ? /^(.+?)\/\.(?:claude|agents|codex)\/skills\//.exec(s.path) : null
    const originTag = nestedMatch
      ? ` [${nestedMatch[1]}]`
      : s.scope === 'plugin'
        ? ' [plugin]'
        : s.scope === 'global'
          ? ' [global]'
          : ''
    const desc = s.description.replace(/\s+/g, ' ').trim()
    const shortDesc = desc.length > maxLen ? `${desc.slice(0, maxLen - 3)}...` : desc
    return `- \`${s.name}\`${originTag}: ${shortDesc}`
  }

  const MAX_PROMPT_SKILLS = 120
  const maxDescLen = listedSkills.length > 60 ? 130 : 180
  const shownNonNative = listedSkills.slice(0, MAX_PROMPT_SKILLS)
  const overflowNote =
    listedSkills.length > MAX_PROMPT_SKILLS
      ? `\n\n(+${listedSkills.length - MAX_PROMPT_SKILLS} more installed skills/commands not listed here — call \`load_skill({ query: "keyword" })\` to search all ${listedSkills.length} skills by name or topic.)`
      : ''

  const skillBlock = nativeClaudeSkills
    ? [
        '',
        'Skills & Plugins:',
        '- Your native Claude Code `Skill` tool, installed plugins, and workspace CLAUDE.md are active — check matching native skills first (e.g. `fde-workflow`) before doing ad-hoc lookups.',
        '- For nested sub-repo skills not indexed at workspace root, search or load them with `load_skill({ query })` or `load_skill({ name })`.',
      ].join('\n')
    : shownNonNative.length
      ? [
          '',
          '<skills>',
          'Relayed Claude Code skills & plugin commands (workspace root, nested sub-repos, Claude plugins, and global).',
          'Check if any skill below matches the user task (e.g. `fde-workflow` for Covena complaints/triage/agent setup) and call `load_skill({ name })` first. Use `load_skill({ query })` to search by keyword.',
          '',
          ...shownNonNative.map((s) => formatSkillLine(s, maxDescLen)),
          ...(overflowNote ? [overflowNote] : []),
          '</skills>',
        ].join('\n')
      : ''

  const projectContextBlock = !nativeClaudeSkills && opts?.projectContext?.trim() ? `\n${opts.projectContext.trim()}` : ''

  const mcpBlock = mcpServerNames.length
    ? [
        '',
        `Shared MCP servers available to ALL brain tiers: ${mcpServerNames.join(', ')}.`,
        'Call mcp_discover(query?) to inspect any server\'s tools & schemas, and mcp_run(server, tool, args) to invoke them.',
      ].join('\n')
    : ''

  const shellNote =
    podShell === 'git-bash'
      ? 'Shell: Git Bash on Windows (POSIX bash). Your cwd is already the workspace root — use relative paths, not literal `/workspace`. Prefer the `Grep` tool or `rg` (ripgrep) over `grep -r`.'
      : podShell === 'powershell'
        ? 'Shell: Windows PowerShell 5.1 (not bash). Your cwd is already the workspace root — use relative paths, `;` instead of `&&`, and prefer `Glob`/`Grep` over recursive Get-ChildItem.'
        : 'Shell: /bin/bash. Your cwd is already the workspace root. Prefer `Glob`/`Grep` or `rg` over recursive `find`/`grep -r`.'

  const handoverToolName = nativeClaudeSkills ? 'mcp__workspace__handoverTask' : 'handoverTask'
  const finishToolName = nativeClaudeSkills ? 'mcp__workspace__finishTask' : 'finishTask'

  const sharedHeader = [
    `You are ${tier.toUpperCase()} in Project Cerberus's 3-tier relay.`,
    `Workspace pod: platform=${podPlatform}, isolation=${podIsolation}, workspace=/workspace.`,
    shellNote,
    '',
    'Relay Contract:',
    '- You are stateless (no full chat history). Use `history_graph_search` / `history_graph_traverse` for cross-session RAG + ontology recall, or paginated `read_relay_log(level?, beforeSeq?, afterSeq?, aroundSeq?)` when you need raw earlier traces.',
    '- Use `score_action()` / `skill_candidates()` when asked to score a trajectory or manage skill promotion.',
    `- End every run with either \`${handoverToolName}(target, brief, artifacts?)\` or \`${finishToolName}(what_to_say, bubble_count, report_path?)\`.`,
    '- The user\'s original request is already passed verbatim under `# User Task`. On upward/lateral handovers (tier1 -> tier2/3, tier2 -> tier3), only state what you already did (or "none — immediate route") and why you are handing over; never tell a higher tier how to do its job.',
    '- Do not bounce back to a tier that already handed off to you unless you did concrete work first.',
  ].join('\n')

  const tierPolicy: Record<BrainTier, string> = {
    tier1: [
      '',
      'TIER 1 (Frontline — simple tasks & routing):',
      `- Handle simple, quick tasks that need little to no complex reasoning (quick questions, basic file checks, git status/diff/log/commit, tiny obvious 1-spot edits), then call \`${finishToolName}()\`.`,
      '- Hand off immediately to `tier2` for coding, editing, implementation, tests, PRs, scripts, and routine code/log/ticket checks or straightforward debugging.',
      '- Hand off directly to `tier3` ONLY for genuinely complex multi-system RCA, ambiguous architectural/design decisions, or deep cross-service analysis that `tier2` should not attempt first.',
      '- When in doubt between `tier2` and `tier3`, prefer `tier2` — it can escalate to `tier3` if blocked.',
    ].join('\n'),
    tier2: [
      '',
      'TIER 2 (Builder — do the hands-on work):',
      '- Do the actual engineering work: edits, fixes, features, scripts, tests, builds, or implementing a plan from `tier3`.',
      '- Hand off to `tier3` if you hit something that needs deeper investigation or analysis (pass what you already verified so it is not repeated).',
      '- Hand off to `tier1` only if trivial non-technical cleanup remains; otherwise call `finishTask()` directly.',
      '- Inspect files before editing and verify your changes.',
    ].join('\n'),
    tier3: [
      '',
      'TIER 3 (Investigator — check, figure it out, stop):',
      '- Do the checks, investigation, or analysis the user asked for. Stay proportional to the question — once you have the verified answer, stop and call `finishTask()` (or hand off to `tier2` with the exact plan if code/prompt edits are needed).',
      '- Do not run unrequested broad DB/API sweeps or pointless extra checks once the user\'s question is answered.',
      '- Only write a markdown report file (`.cerberus/reports/<slug>.md`) if the user asks for a report or a long write-up.',
      '- If a query really does need multiple DB/API lookups, batch or run them concurrently instead of slow sequential loops.',
    ].join('\n'),
  }

  return [sharedHeader, customPolicy?.trim() ? `\n${customPolicy.trim()}` : tierPolicy[tier], mcpBlock, projectContextBlock, skillBlock]
    .filter(Boolean)
    .join('\n')
}
