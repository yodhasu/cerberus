export type BrainId = 'cerberus-1' | 'cerberus-2' | 'cerberus-3'
export type BackendTier = 'tier1' | 'tier2' | 'tier3'
export type RelayUnitId = BackendTier | 'output'
export type BrainStatus = 'standby' | 'working' | 'complete' | 'halted'
export type EngineMode = 'relay' | 'claude-code' | 'custom'
export type ProviderKind = 'anthropic' | 'openai-responses' | 'openai-chat' | 'gemini'

export type PopupId =
  | 'input'
  | 'protocol'
  | 'capabilities'
  | 'trace'
  | 'output'
  | 'telemetry'
  | 'files'
  | 'reports'
  | 'terminal'
  | 'sessions'
  | 'settings'

export interface PodSkillInfo {
  name: string
  description: string
  path: string
  scope?: 'workspace' | 'plugin' | 'global'
  content: string
}

export interface ClaudePluginInfo {
  id: string
  name: string
  version?: string
  description?: string
  scope: string
  enabled: boolean
  installPath: string
  source: 'installed' | 'plugin-dir'
  capabilities: Array<'skills' | 'commands' | 'hooks' | 'mcp' | 'lsp'>
}

export interface McpServerSummary {
  name: string
  source?: 'cerberus' | 'workspace' | 'claude-user'
  type: 'http' | 'sse' | 'stdio'
  disabled: boolean
  status: 'connected' | 'connecting' | 'disconnected' | 'failed' | 'needs-auth' | 'disabled'
  toolCount: number
  tools: Array<{ name: string; description?: string }>
  target: string
  error?: string
}

export interface EngineConnectorSummary {
  name: string
  status: 'connected' | 'connecting' | 'needs-auth' | 'failed' | 'pending' | 'disabled'
  source: string
  scope?: string
  toolCount: number
  tools: Array<{ name: string; description?: string }>
  error?: string
  engine: string
  tiers: BackendTier[]
  authUrl?: string
}

export interface ProtocolInputField {
  key: string
  label: string
  type: 'text' | 'textarea' | 'file' | 'select'
  placeholder?: string
  required?: boolean
  options?: string[]
  defaultValue?: string
}

export interface ProtocolDef {
  id: string
  name: string
  description: string
  sourceSkill?: string
  inputs: ProtocolInputField[]
  promptTemplate: string
  createdAt: number
  updatedAt: number
}

export interface BrainUnit {
  id: BrainId
  backendTier: BackendTier
  code: string
  shortCode: string
  tierLabel: string
  role: string
  model: string
  effort: string
  backend: 'claude-sdk' | 'provider-api'
  status: BrainStatus
  startedAt: number | null
  elapsedMs: number
  toolCalls: number
  costUsd: number
  activeAction: string
  currentToolCall?: string
  currentBrief: string
}

export interface BusEdge {
  from: BrainId
  to: BrainId
}

export type TraceEventKind =
  | 'brief_in'
  | 'tool_call'
  | 'tool_result'
  | 'reasoning'
  | 'guard_block'
  | 'handover'
  | 'output'
  | 'status'
  | 'halt'

export interface TraceEvent {
  id: string
  turnId: string
  brainId: BrainId
  timestamp: string
  kind: TraceEventKind
  title: string
  detail: string
  payload?: string
  filePath?: string
}

export interface RelayHopRecord {
  from: BrainId | 'output'
  to: BrainId | 'output'
  brief: string
  artifacts: string[]
  hop: number
}

export interface RelayTurn {
  id: string
  timestamp: string
  directive: string
  status: 'running' | 'complete' | 'halted'
  path: Array<BrainId | 'output'>
  hopsUsed: number
  maxHops: number
  hops: RelayHopRecord[]
  outputBubbles: string[]
  rawText: string
  reportPath?: string
  touchedFiles: string[]
  error?: string
}

export interface RateLimitWindow {
  pct: number
  resetsAt?: number
  status?: string
}

export interface SessionStats {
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

export interface ProviderCredits {
  available: boolean
  provider: string
  remainingUsd?: number
  usedUsd?: number
  limitUsd?: number
  note?: string
}

export interface TreeNode {
  name: string
  path: string
  type: 'dir' | 'file'
  size?: number
  mtimeMs?: number
  hasChildren?: boolean
  children?: TreeNode[]
}

export interface ReportEntry {
  name: string
  path: string
  size: number
  mtimeMs: number
}

export interface LiveVisualState {
  relayPhase: 'idle' | 'brains_running' | 'output_rendering'
  activeBusEdge: string | null
  activeBrain: 'cerberus-1' | 'cerberus-2' | 'cerberus-3' | 'output' | null
  activeAction: string
  currentToolCall: string | null
  turnId: string | null
  updatedAt: number
}

export interface PreloadCheckItem {
  id: string
  label: string
  status: 'pending' | 'running' | 'ok' | 'warn' | 'err'
  detail: string
}

export interface SessionSummary {
  id: string
  title: string
  updatedAt: number
  recordCount: number
}

export interface RelayUnitSettings {
  id: RelayUnitId
  label: string
  backend: 'claude-sdk' | 'provider-api'
  provider: ProviderKind
  model: string
  baseUrl: string
  reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  maxSteps: number
  customPolicy: string
  customCapabilities?: string
  hasApiKey: boolean
  apiKeyPreview?: string
  apiKeySource: 'claude-sdk' | 'settings' | 'env' | 'none'
}

export interface PoolSlotStatus {
  configured: boolean
  ready: boolean
  warming: boolean
  model?: string
  effort?: string
}

export interface EmbeddingSettings {
  enabled: boolean
  provider: 'gemini' | 'openai-compatible'
  model: string
  dimensions: 768 | 1536 | 3072
  baseUrl: string
  hasApiKey: boolean
  apiKeyPreview?: string
  apiKeySource: 'settings' | 'env' | 'none'
}

export interface RelaySettingsData {
  engine: EngineMode
  maxHandoversPerTurn: number
  prewarmClaudePool: boolean
  personaFile: string
  persona: string
  pool: Record<string, PoolSlotStatus>
  embedding?: EmbeddingSettings
  units: Record<RelayUnitId, RelayUnitSettings>
}

export interface WorkspaceConfigData {
  ok: boolean
  workspaceRoot: string
  defaultWorkspaceRoot: string
  isDefault: boolean
  allowWorkspaceSwitch: boolean
  isolationMode: string
  recentWorkspaces: string[]
}

export interface PodStatus {
  connected: boolean
  url: string
  podId?: string
  platform?: string
  arch?: string
  shell?: 'git-bash' | 'powershell' | 'bash'
  isolationMode?: string
  workspaceRoot?: string
  allowWorkspaceSwitch?: boolean
}

export interface ClaudeAuthStatus {
  loggedIn: boolean
  email?: string
  subscription?: string
}

export interface TerminalLine {
  id: string
  kind: 'command' | 'output' | 'error' | 'system'
  text: string
  timestamp: string
}

export interface BootLogLine {
  seq: number
  ts: string
  tag: string
  level: 'info' | 'ok' | 'warn' | 'err'
  message: string
}

export interface BootCheckItem {
  id: 'pod' | 'workspace' | 'skills' | 'auth' | 'standby' | 'mcp'
  label: string
  status: 'pending' | 'running' | 'ok' | 'warn' | 'err'
  detail: string
}

export interface BootStateData {
  bootId: string
  startedAt: number
  finishedAt?: number
  ready: boolean
  allGreen: boolean
  checks: BootCheckItem[]
  logs: BootLogLine[]
}

export function tierToBrainId(tier: string): BrainId {
  if (tier === 'tier2' || tier === 'cerberus-2') return 'cerberus-2'
  if (tier === 'tier3' || tier === 'cerberus-3') return 'cerberus-3'
  return 'cerberus-1'
}

export function brainIdToShort(node: BrainId | 'output'): string {
  if (node === 'output') return 'OUT'
  return node.replace('cerberus-', 'C-')
}
