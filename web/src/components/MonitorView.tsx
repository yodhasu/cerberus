import {
  Activity,
  AlertTriangle,
  Cpu,
  FileCode,
  FileText,
  FolderOpen,
  History,
  KeyRound,
  Loader2,
  MessageSquarePlus,
  MessageSquareText,
  Settings,
  Square,
  Terminal,
  Zap,
} from 'lucide-react'
import {
  BrainId,
  BrainUnit,
  BusEdge,
  ClaudeAuthStatus,
  EngineMode,
  PodStatus,
  PopupId,
  ProviderCredits,
  RelaySettingsData,
  RelayTurn,
  SessionStats,
  WorkspaceConfigData,
  brainIdToShort,
} from '../types/cerberus'
import {
  CerberusCluster,
  RelayVisualPhase,
  VisualHexState,
  resolveBrainVisualState,
  resolveNexusVisualState,
} from './CerberusCluster'

interface MonitorViewProps {
  sessionId: string
  engine: EngineMode
  running: boolean
  pod: PodStatus
  claudeAuth: ClaudeAuthStatus
  skillsCount: number
  mcpCount: number
  mcpConnectingCount?: number
  mcpFailedCount?: number
  mcpNeedsAuthCount?: number
  stats: SessionStats
  credits: ProviderCredits
  relaySettings: RelaySettingsData | null
  workspaceConfig: WorkspaceConfigData | null
  brains: Record<BrainId, BrainUnit>
  phase: RelayVisualPhase
  turns: RelayTurn[]
  flatFiles: Array<{ name: string; path: string; size?: number }>
  activeBusEdge: BusEdge | null
  selectedInspectBrain: BrainId | 'all'
  openPopups: Set<PopupId>
  hasUnreadOutput: boolean
  onOpenPopup: (id: PopupId) => void
  onTogglePopup: (id: PopupId) => void
  onSelectBrain: (brainId: BrainId) => void
  onNexusClick: () => void
  onAbortTurn: () => void
  onClaudeLogin: () => void
  onOpenFile: (path: string) => void
  onOpenReport: (reportPath: string) => void
}

function fmtK(n: number): string {
  if (!n) return '0'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function shortWorkspacePath(raw?: string): string {
  if (!raw) return '/workspace'
  const parts = raw.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return raw
  return `~/${parts.slice(-2).join('/')}`
}

function blockClasses(state: VisualHexState): string {
  switch (state) {
    case 'working':
      return 'border-dashed border-[#5CE1FF] bg-[#061F2E] text-[#7CE8FF] animate-hex-flicker'
    case 'finished':
      return 'border-dashed border-[#22E58B]/80 bg-[#051F13] text-[#52F5A8]'
    case 'error':
      return 'border-dashed border-[#FF3B3B] bg-[#240707] text-[#FF6B6B]'
    case 'off':
    default:
      return 'border-dashed border-[#343E4F] bg-[#080A0D] text-[#8E99AA]'
  }
}

function statusDot(state: VisualHexState): { dot: string; label: string; text: string } {
  switch (state) {
    case 'working':
      return { dot: 'bg-[#5CE1FF] animate-dot-blink', label: 'WORKING', text: 'text-[#7CE8FF]' }
    case 'finished':
      return { dot: 'bg-[#22E58B]', label: 'FINISHED', text: 'text-[#52F5A8]' }
    case 'error':
      return { dot: 'bg-[#FF3B3B]', label: 'ERROR', text: 'text-[#FF6B6B]' }
    case 'off':
    default:
      return { dot: 'bg-[#5A6475]', label: 'IDLE', text: 'text-[#8E99AA]' }
  }
}

export function MonitorView({
  sessionId,
  engine,
  running,
  pod,
  claudeAuth,
  skillsCount,
  mcpCount,
  mcpConnectingCount = 0,
  mcpFailedCount = 0,
  mcpNeedsAuthCount = 0,
  stats,
  credits,
  relaySettings,
  workspaceConfig,
  brains,
  phase,
  turns,
  flatFiles,
  activeBusEdge,
  selectedInspectBrain,
  openPopups,
  hasUnreadOutput,
  onOpenPopup,
  onTogglePopup,
  onSelectBrain,
  onNexusClick,
  onAbortTurn,
  onClaudeLogin,
  onOpenFile,
  onOpenReport,
}: MonitorViewProps) {
  const currentTurn = turns[0]
  const maxHops = 0
  const currentTurnHops = currentTurn?.hopsUsed ?? 0
  const hopDisplay = `${currentTurnHops} hops`
  const latestReport =
    currentTurn?.reportPath ??
    flatFiles.find((f) => f.path.replace(/\\/g, '/').includes('.cerberus/reports/'))?.path
  const wsPath = workspaceConfig?.workspaceRoot || pod.workspaceRoot || '/workspace'

  const poolReadyCount = Object.values(relaySettings?.pool || {}).filter((p) => p.ready).length
  const poolConfiguredCount = Object.values(relaySettings?.pool || {}).filter((p) => p.configured).length
  const outBadge = statusDot(resolveNexusVisualState(phase))

  const latestOutputSnippet = currentTurn?.outputBubbles?.[0]
    ? currentTurn.outputBubbles[0].replace(/\s+/g, ' ').trim()
    : null
  const apiSpend = typeof stats.apiCostUsd === 'number' ? stats.apiCostUsd : stats.costUsd
  const claudeSubEquiv = typeof stats.claudeSubCostUsd === 'number' ? stats.claudeSubCostUsd : 0

  return (
    <div className="relative h-[100dvh] w-full flex flex-col bg-[#000000] overflow-hidden crt-scanlines">
      {/* FULL-BLEED NERV TOP HAZARD STRIPE */}
      <div aria-hidden="true" className="h-[8px] sm:h-[10px] shrink-0 hazard-stripe-x" />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div aria-hidden="true" className="hidden sm:block w-[10px] shrink-0 hazard-stripe-y" />

        {/* INNER PITCH-BLACK WORKSTATION FRAME */}
        <div className="flex-1 min-h-0 flex flex-col border border-dashed border-[#D96B16]/55 console-void-bg overflow-hidden px-2.5 sm:px-5 py-2 sm:py-3.5 gap-2 sm:gap-3">
          {/* ================================================================
              DESKTOP TOP ROW (Row 1): Symmetric corner banners leaving center open
             ================================================================ */}
          <div className="hidden lg:grid lg:grid-cols-[256px_minmax(0,1fr)_256px] xl:grid-cols-[276px_minmax(0,1fr)_276px] 2xl:grid-cols-[296px_minmax(0,1fr)_296px] gap-4 items-end shrink-0">
            <div className="flex items-baseline gap-2.5 whitespace-nowrap">
              <span className="font-display text-[30px] xl:text-[36px] leading-none font-bold text-[#FF7A1A] kanji-glow">
                質問
              </span>
              <span className="font-display text-[20px] xl:text-[25px] leading-none font-bold tracking-[0.06em] text-[#FF7A1A] kanji-glow">
                // DIRECTIVE
              </span>
            </div>

            <div aria-hidden="true" />

            <div className="flex items-baseline justify-end gap-2.5 whitespace-nowrap">
              <span className="font-display text-[30px] xl:text-[36px] leading-none font-bold text-[#FF7A1A] kanji-glow">
                解決
              </span>
              <span className="font-display text-[20px] xl:text-[25px] leading-none font-bold tracking-[0.06em] text-[#FF7A1A] kanji-glow">
                // OUTPUT
              </span>
            </div>
          </div>

          {/* ================================================================
              MOBILE / TABLET COMPACT HEADER (< lg): Icon + English Labels, strip borders
             ================================================================ */}
          <div className="lg:hidden border border-dashed border-[#D96B16]/55 bg-[#0A0603] p-2 space-y-2 shrink-0">
            <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular">
              <span className="text-[#FF7A1A] font-bold truncate">
                CERBERUS // {sessionId ? sessionId.slice(0, 6).toUpperCase() : 'INIT'}
              </span>
              <span
                className={`shrink-0 font-bold text-[10.5px] px-1.5 py-0.5 border border-dashed ${
                  pod.connected
                    ? 'border-[#22E58B]/60 bg-[#051F13] text-[#52F5A8]'
                    : 'border-[#FF3B3B]/70 bg-[#240707] text-[#FF6B6B]'
                }`}
              >
                {pod.connected ? 'ONLINE' : 'OFFLINE'}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono-tabular text-[#B8A594]">
              <span className="truncate min-w-0">{shortWorkspacePath(wsPath)}</span>
              <span className="shrink-0 text-[#D9C7B6]">
                {hopDisplay} · <span className="text-[#FF9E4F]">${apiSpend.toFixed(4)}</span>
              </span>
            </div>

            <div className="grid grid-cols-5 gap-1">
              <button
                type="button"
                onClick={() => onTogglePopup('output')}
                className={`relative py-1.5 px-1 border border-dashed flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  openPopups.has('output')
                    ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                    : 'border-[#D96B16]/55 bg-[#120903] text-[#F2D9C2]'
                }`}
              >
                {hasUnreadOutput && (
                  <span aria-hidden="true" className="absolute top-1 right-1 w-1.5 h-1.5 bg-[#22E58B]" />
                )}
                <MessageSquareText className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                <span className="text-[9px] font-mono-tabular font-semibold tracking-[0.04em] whitespace-nowrap">
                  OUTPUT
                </span>
              </button>

              <button
                type="button"
                onClick={() => onTogglePopup('telemetry')}
                className={`py-1.5 px-1 border border-dashed flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  openPopups.has('telemetry')
                    ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                    : 'border-[#D96B16]/55 bg-[#120903] text-[#F2D9C2]'
                }`}
              >
                <Activity className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                <span className="text-[9px] font-mono-tabular font-semibold tracking-[0.04em] whitespace-nowrap">
                  STATS
                </span>
              </button>

              <button
                type="button"
                onClick={() => onTogglePopup('files')}
                className={`py-1.5 px-1 border border-dashed flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  openPopups.has('files')
                    ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                    : 'border-[#D96B16]/55 bg-[#120903] text-[#F2D9C2]'
                }`}
              >
                <FolderOpen className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                <span className="text-[9px] font-mono-tabular font-semibold tracking-[0.04em] whitespace-nowrap">
                  FILES
                </span>
              </button>

              <button
                type="button"
                onClick={() => onTogglePopup('capabilities')}
                className={`relative py-1.5 px-1 border border-dashed flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  openPopups.has('capabilities')
                    ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                    : 'border-[#D96B16]/55 bg-[#120903] text-[#F2D9C2]'
                }`}
              >
                {mcpConnectingCount > 0 ? (
                  <Loader2 className="absolute top-1 right-1 w-2.5 h-2.5 text-[#5CE1FF] animate-spin" />
                ) : mcpFailedCount > 0 ? (
                  <span aria-hidden="true" className="absolute top-1 right-1 w-1.5 h-1.5 bg-[#FF3B3B]" />
                ) : mcpNeedsAuthCount > 0 ? (
                  <span aria-hidden="true" className="absolute top-1 right-1 w-1.5 h-1.5 bg-[#FF9E4F]" />
                ) : null}
                <Cpu className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                <span className="text-[9px] font-mono-tabular font-semibold tracking-[0.04em] whitespace-nowrap">
                  SKILLS
                </span>
              </button>

              <button
                type="button"
                onClick={() => onTogglePopup('sessions')}
                className={`py-1.5 px-1 border border-dashed flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  openPopups.has('sessions')
                    ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                    : 'border-[#D96B16]/55 bg-[#120903] text-[#F2D9C2]'
                }`}
              >
                <History className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                <span className="text-[9px] font-mono-tabular font-semibold tracking-[0.04em] whitespace-nowrap">
                  SESSIONS
                </span>
              </button>
            </div>
          </div>

          {/* ================================================================
              MAIN STAGE:
              - Desktop: Symmetric left & right strip-bordered rails; unboxed full-size
                bold Cerberus triangle centered on 50.0% X
              - Mobile / Tablet (< lg): Output unit section removed so the triangle
                expands full-bleed as the unmistakable centerpiece!
             ================================================================ */}
          <div className="flex-1 min-h-0 flex flex-col lg:grid lg:grid-cols-[256px_minmax(0,1fr)_256px] xl:grid-cols-[276px_minmax(0,1fr)_276px] 2xl:grid-cols-[296px_minmax(0,1fr)_296px] gap-2 lg:gap-4 items-stretch overflow-hidden">
            {/* LEFT PERIMETER (Desktop): Strip-line borders */}
            <aside className="hidden lg:flex flex-col gap-2.5 min-h-0">
              <div className="border border-dashed border-[#D96B16]/55 bg-[#0A0603] shrink-0">
                <div className="px-3 py-1.5 border-b border-dashed border-[#D96B16]/45 bg-[#1D0F05] flex items-center justify-between text-[11px] font-mono-tabular">
                  <span className="text-[#FF9E4F] font-semibold">
                    SID: {sessionId ? sessionId.slice(0, 8) : 'init'}
                  </span>
                  <span className={pod.connected ? 'text-[#22E58B] font-bold' : 'text-[#FF3B3B] font-bold'}>
                    {pod.connected ? engine.toUpperCase() : 'OFFLINE'}
                  </span>
                </div>
                <div className="p-2.5 space-y-1 text-[11px] font-mono-tabular text-[#D9C7B6]">
                  <div className="truncate" title={wsPath}>
                    Workspace: {shortWorkspacePath(wsPath)}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>Relay: {hopDisplay}</span>
                    <span className="text-[#5CE1FF]">
                      Pool {poolReadyCount}/{poolConfiguredCount}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      Tok: {fmtK(stats.tokensIn)} / {fmtK(stats.tokensOut)}
                    </span>
                    <span className="text-[#22E58B]">Cache {stats.cacheHitPct ?? 0}%</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-0.5 border-t border-dashed border-[#D96B16]/30">
                    <span className="text-[#9E7C5E]">API Spend</span>
                    <span className="text-[#FF9E4F] font-semibold">
                      ${apiSpend.toFixed(4)}
                      {claudeSubEquiv > 0 ? (
                        <span className="text-[#7D8898] font-normal ml-1">(+${claudeSubEquiv.toFixed(2)} sub)</span>
                      ) : null}
                    </span>
                  </div>
                </div>
              </div>

              {/* 3 Utility Triggers */}
              <div className="space-y-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => onTogglePopup('sessions')}
                  className={`w-full px-3 py-1.5 text-left text-[11px] font-mono-tabular border border-dashed transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                    openPopups.has('sessions')
                      ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                      : 'border-[#D96B16]/55 bg-[#120A04] text-[#E6D5C3] hover:border-[#FF7A1A]'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <History className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                    <span className="truncate">SESSIONS // HISTORY</span>
                  </span>
                  <span className="text-[10px] text-[#9E7C5E] shrink-0">↗</span>
                </button>

                <button
                  type="button"
                  onClick={() => onTogglePopup('capabilities')}
                  className={`w-full px-3 py-1.5 text-left text-[11px] font-mono-tabular border border-dashed transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                    openPopups.has('capabilities')
                      ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                      : 'border-[#D96B16]/55 bg-[#120A04] text-[#E6D5C3] hover:border-[#FF7A1A]'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Cpu className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                    <span className="truncate">SKILLS &amp; MCP</span>
                  </span>
                  <span className="flex items-center gap-1.5 text-[10px] text-[#9E7C5E] shrink-0">
                    {mcpConnectingCount > 0 && (
                      <Loader2 className="w-3 h-3 text-[#5CE1FF] animate-spin" aria-label="Connecting MCP servers" />
                    )}
                    {mcpFailedCount > 0 && (
                      <span
                        title={`${mcpFailedCount} MCP failed to connect`}
                        className="text-[#FF6B6B] font-bold inline-flex items-center gap-0.5"
                      >
                        <AlertTriangle className="w-3 h-3" />
                        {mcpFailedCount}
                      </span>
                    )}
                    {mcpNeedsAuthCount > 0 && (
                      <span
                        title={`${mcpNeedsAuthCount} connector(s) need auth`}
                        className="text-[#FFB36B] inline-flex items-center gap-0.5"
                      >
                        <KeyRound className="w-2.5 h-2.5" />
                        {mcpNeedsAuthCount}
                      </span>
                    )}
                    <span>
                      {skillsCount}S · {mcpCount}M
                    </span>
                  </span>
                </button>

                {!claudeAuth.loggedIn && engine !== 'custom' ? (
                  <button
                    type="button"
                    onClick={onClaudeLogin}
                    className="w-full px-3 py-1.5 text-left text-[11px] font-mono-tabular border border-dashed border-[#FF3B3B] bg-[#240707] text-[#FF8A8A] hover:bg-[#330A0A] flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="truncate">CLAUDE // AUTH LOGIN</span>
                    <span className="text-[10px] shrink-0">REQ</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onOpenPopup('settings')}
                    className={`w-full px-3 py-1.5 text-left text-[11px] font-mono-tabular border border-dashed transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                      openPopups.has('settings')
                        ? 'border-[#5CE1FF] bg-[#061926] text-[#7CE8FF]'
                        : 'border-[#D96B16]/55 bg-[#120A04] text-[#E6D5C3] hover:border-[#FF7A1A]'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <FolderOpen className="w-3.5 h-3.5 text-[#FF7A1A] shrink-0" />
                      <span className="truncate">WORKSPACE // CONFIG</span>
                    </span>
                    <span className="text-[10px] text-[#9E7C5E] shrink-0">
                      {workspaceConfig && !workspaceConfig.isDefault ? 'LOCAL' : 'POD'}
                    </span>
                  </button>
                )}
              </div>

              {/* STRETCHED WORKSPACE FILE TREE */}
              <div className="flex-1 min-h-0 border border-dashed border-[#D96B16]/55 bg-[#0A0603] flex flex-col overflow-hidden">
                <button
                  type="button"
                  onClick={() => onTogglePopup('files')}
                  className="px-3 py-1.5 border-b border-dashed border-[#D96B16]/45 bg-[#1D0F05] flex items-center justify-between text-[10.5px] font-mono-tabular shrink-0 cursor-pointer group"
                >
                  <span className="text-[#FF9E4F] font-bold">WORKSPACE FILE TREE</span>
                  <span className="text-[#9E7C5E] group-hover:text-[#FF7A1A]">
                    {flatFiles.length} ↗
                  </span>
                </button>
                <div className="flex-1 min-h-0 overflow-y-auto p-2 font-mono-tabular text-[11px] text-[#CBB7A4] space-y-0.5">
                  <div className="text-[#F0E2D4] truncate pb-1 border-b border-dashed border-[#D96B16]/25 mb-1">
                    {shortWorkspacePath(wsPath)}/
                  </div>
                  {flatFiles.length === 0 ? (
                    <div className="pl-2 text-[#6B5A4B]">└─ (empty workspace)</div>
                  ) : (
                    flatFiles.slice(0, 80).map((f) => {
                      const isReport = f.path.replace(/\\/g, '/').includes('.cerberus/reports')
                      return (
                        <button
                          key={f.path}
                          type="button"
                          title={f.path}
                          onClick={() => onOpenFile(f.path)}
                          className="w-full px-1.5 py-0.5 text-left hover:bg-[#1D0F05] hover:text-[#FF9E4F] flex items-center gap-1.5 truncate cursor-pointer"
                        >
                          <FileCode className="w-3 h-3 shrink-0 text-[#7A624E]" />
                          <span className={`truncate ${isReport ? 'text-[#22E58B]' : ''}`}>{f.path}</span>
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            </aside>

            {/* CENTERPIECE STAGE: Full unboxed triangle — fills center stage on Desktop & dominates Mobile/Tablet */}
            <div className="flex-1 min-h-0 w-full flex items-center justify-center p-1 sm:p-2 lg:p-0">
              <CerberusCluster
                brains={brains}
                phase={phase}
                activeBusEdge={activeBusEdge}
                maxHops={maxHops}
                currentTurnHops={currentTurnHops}
                selectedInspectBrain={selectedInspectBrain}
                traceWindowOpen={openPopups.has('trace')}
                onSelectBrain={onSelectBrain}
                onNexusClick={onNexusClick}
              />
            </div>

            {/* RIGHT PERIMETER (Desktop only): Strip-line borders */}
            <aside className="hidden lg:flex flex-col gap-2.5 min-h-0">
              <button
                type="button"
                onClick={() => onTogglePopup('telemetry')}
                className={`w-full p-3.5 border border-dashed bg-[#0A0603] transition-colors text-center shrink-0 cursor-pointer ${
                  openPopups.has('telemetry')
                    ? 'border-[#5CE1FF] bg-[#05141E]'
                    : 'border-[#D96B16]/55 hover:border-[#FF7A1A] hover:bg-[#140A03]'
                }`}
              >
                <div className="font-display text-[38px] xl:text-[42px] leading-none font-bold text-[#FF7A1A] kanji-glow tracking-[0.12em]">
                  情報
                </div>
                <div className="font-mono-tabular text-[11px] font-bold tracking-[0.18em] text-[#FF9E4F] mt-1.5">
                  // TELEMETRY
                </div>
                <div className="mt-2.5 pt-2 border-t border-dashed border-[#D96B16]/35 flex items-center justify-between gap-2 text-[10.5px] font-mono-tabular text-[#B8A594]">
                  <span>5h: {stats.limits.fiveHour ? `${stats.limits.fiveHour.pct}%` : '—'}</span>
                  <span>7d: {stats.limits.weekly ? `${stats.limits.weekly.pct}%` : '—'}</span>
                  <span className="text-[#22E58B] font-semibold" title={credits.available && typeof credits.remainingUsd === 'number' && credits.remainingUsd > 0 ? `API balance: $${credits.remainingUsd.toFixed(2)}` : 'Billed API spend (DeepSeek + Output)'}>
                    ${apiSpend.toFixed(4)}
                  </span>
                </div>
              </button>

              {/* OUTPUT UNIT // DISPATCH FEED (Desktop) */}
              <div className="flex-1 min-h-0 border border-dashed border-[#D96B16]/55 bg-[#0A0603] flex flex-col overflow-hidden">
                <button
                  type="button"
                  onClick={() => onTogglePopup('output')}
                  className="px-3 py-2 border-b border-dashed border-[#D96B16]/45 bg-[#1D0F05] flex items-center justify-between gap-2 text-left shrink-0 cursor-pointer"
                >
                  <span className="font-mono-tabular text-[11px] font-bold text-[#FF9E4F] flex items-center gap-2 min-w-0">
                    <span className={`w-2 h-2 inline-block shrink-0 ${outBadge.dot}`} />
                    <span className="truncate">OUTPUT UNIT // FEED</span>
                  </span>
                  <span
                    className={`font-mono-tabular text-[10px] font-bold shrink-0 ${
                      hasUnreadOutput ? 'text-[#22E58B]' : outBadge.text
                    }`}
                  >
                    {hasUnreadOutput ? 'NEW ↗' : outBadge.label}
                  </span>
                </button>

                <div className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-2 text-[11px] font-mono-tabular">
                  <div className="flex items-center justify-between gap-2 text-[#B8A594] shrink-0">
                    <span className="truncate min-w-0">
                      PATH:{' '}
                      <span className="text-[#F0E2D4]">
                        {currentTurn ? currentTurn.path.map(brainIdToShort).join(' → ') : 'IDLE'}
                      </span>
                    </span>
                    <span className="text-[#FF9E4F] shrink-0">{currentTurnHops} HOPS</span>
                  </div>

                  <div className="space-y-1.5 shrink-0">
                    {(['cerberus-1', 'cerberus-2', 'cerberus-3'] as const).map((id, idx) => {
                      const unit = brains[id]
                      const vst = resolveBrainVisualState(unit, phase)
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => onSelectBrain(id)}
                          className={`w-full px-2.5 py-2 border text-left transition-colors hover:brightness-120 cursor-pointer ${blockClasses(vst)}`}
                        >
                          <div className="font-bold text-[10.5px]">
                            BLOCK 0{idx + 1}: [{unit.shortCode} · {vst === 'off' ? 'IDLE' : vst.toUpperCase()}]
                          </div>
                          <div className="text-[10.5px] text-[#DCE2EC] truncate mt-0.5">{unit.activeAction}</div>
                        </button>
                      )
                    })}
                  </div>

                  {latestOutputSnippet && (
                    <button
                      type="button"
                      onClick={() => onTogglePopup('output')}
                      className="p-2 border border-dashed border-[#D96B16]/40 bg-[#0D0804] text-left hover:border-[#FF7A1A] transition-colors cursor-pointer"
                    >
                      <div className="text-[9.5px] font-bold tracking-[0.12em] text-[#FF9E4F] uppercase mb-1">
                        LATEST TRANSMISSION ↗
                      </div>
                      <p className="text-[10.5px] text-[#D4DCE6] leading-snug line-clamp-3">
                        {latestOutputSnippet}
                      </p>
                    </button>
                  )}

                  {latestReport && (
                    <button
                      type="button"
                      onClick={() => onOpenReport(latestReport)}
                      className="mt-auto w-full pt-2 border-t border-dashed border-[#D96B16]/35 flex items-center justify-between gap-2 text-left text-[10.5px] hover:text-[#FF7A1A] transition-colors shrink-0 cursor-pointer"
                    >
                      <span className="flex items-center gap-1.5 min-w-0 text-[#B8A594]">
                        <FileText className="w-3.5 h-3.5 text-[#22E58B] shrink-0" />
                        <span className="truncate">{latestReport}</span>
                      </span>
                      <span className="text-[#FF7A1A] font-bold shrink-0">[OPEN]</span>
                    </button>
                  )}
                </div>
              </div>
            </aside>
          </div>

          {/* ================================================================
              ROW 6 BOTTOM ACTION DOCK:
              Desktop: Symmetric 3-col grid => 3 buttons DEAD CENTER
              Mobile: Crisp 4-slot dock, abort stacked cleanly above if running
             ================================================================ */}
          <footer className="shrink-0 pt-0.5 space-y-1.5 lg:space-y-0">
            {running && (
              <button
                type="button"
                onClick={onAbortTurn}
                className="lg:hidden w-full h-9 bg-[#FF3B3B] text-[#000000] font-display text-xs font-bold tracking-[0.14em] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>ABORT ACTIVE RELAY</span>
              </button>
            )}

            <div className="grid grid-cols-[1fr_1fr_1fr_42px] gap-1.5 lg:grid-cols-[256px_minmax(0,1fr)_256px] xl:grid-cols-[276px_minmax(0,1fr)_276px] 2xl:grid-cols-[296px_minmax(0,1fr)_296px] lg:gap-4 items-center">
              <div className="hidden lg:flex items-center gap-2 text-[10.5px] font-mono-tabular text-[#9E7C5E] truncate">
                <span className={`w-2 h-2 shrink-0 ${pod.connected ? 'bg-[#22E58B]' : 'bg-[#FF3B3B]'}`} />
                <span className="text-[#D9C7B6] font-semibold">
                  {pod.connected ? 'POD ONLINE' : 'POD OFFLINE'}
                </span>
                <span className="text-[#6B5A4B]">·</span>
                <span className="truncate uppercase">
                  {workspaceConfig && !workspaceConfig.isDefault ? 'LOCAL FS' : pod.isolationMode || 'ISOLATED'}
                </span>
              </div>

              <div className="contents lg:grid lg:grid-cols-3 lg:gap-2.5 lg:w-full lg:max-w-[560px] lg:mx-auto">
                <button
                  type="button"
                  onClick={() => onTogglePopup('terminal')}
                  className={`h-11 px-1.5 sm:px-3 border border-dashed font-display text-[10.5px] sm:text-xs xl:text-sm font-bold tracking-[0.06em] sm:tracking-[0.12em] flex items-center justify-center gap-1.5 sm:gap-2 whitespace-nowrap transition-colors cursor-pointer ${
                    openPopups.has('terminal')
                      ? 'border-[#5CE1FF] bg-[#061F2E] text-[#7CE8FF]'
                      : 'border-[#D96B16]/70 bg-[#0E0703] text-[#FF9E4F] hover:border-[#FF7A1A] hover:bg-[#1C0F05]'
                  }`}
                >
                  <Terminal className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span>TERMINAL</span>
                </button>

                <button
                  type="button"
                  onClick={() => onTogglePopup('input')}
                  className={`h-11 px-1.5 sm:px-3 border font-display text-[10.5px] sm:text-xs xl:text-sm font-bold tracking-[0.06em] sm:tracking-[0.12em] flex items-center justify-center gap-1.5 sm:gap-2 whitespace-nowrap transition-colors cursor-pointer ${
                    openPopups.has('input')
                      ? 'border-[#5CE1FF] bg-[#061F2E] text-[#7CE8FF]'
                      : 'border-[#FF7A1A] bg-[#FF7A1A] text-[#000000] hover:bg-[#FF9647]'
                  }`}
                >
                  <MessageSquarePlus className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span>INPUT</span>
                </button>

                <button
                  type="button"
                  onClick={() => onTogglePopup('protocol')}
                  className={`h-11 px-1.5 sm:px-3 border border-dashed font-display text-[10.5px] sm:text-xs xl:text-sm font-bold tracking-[0.06em] sm:tracking-[0.12em] flex items-center justify-center gap-1.5 sm:gap-2 whitespace-nowrap transition-colors cursor-pointer ${
                    openPopups.has('protocol')
                      ? 'border-[#5CE1FF] bg-[#061F2E] text-[#7CE8FF]'
                      : 'border-[#D96B16]/70 bg-[#0E0703] text-[#FF9E4F] hover:border-[#FF7A1A] hover:bg-[#1C0F05]'
                  }`}
                >
                  <Zap className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span>PROTOCOL</span>
                </button>
              </div>

              <div className="flex items-center justify-end gap-2">
                {running && (
                  <button
                    type="button"
                    onClick={onAbortTurn}
                    className="hidden lg:flex h-11 px-3.5 bg-[#FF3B3B] text-[#000000] font-display text-xs font-bold tracking-[0.12em] hover:bg-[#FF5C5C] items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    <span>ABORT</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onTogglePopup('settings')}
                  title="System Settings"
                  aria-label="System Settings"
                  className={`w-[42px] lg:w-auto lg:px-3.5 h-11 border border-dashed flex items-center justify-center gap-2 font-display text-xs font-bold tracking-[0.12em] whitespace-nowrap transition-colors cursor-pointer ${
                    openPopups.has('settings')
                      ? 'border-[#5CE1FF] bg-[#061F2E] text-[#7CE8FF]'
                      : 'border-[#D96B16]/65 bg-[#0E0703] text-[#FF9E4F] hover:border-[#FF7A1A] hover:bg-[#1C0F05]'
                  }`}
                >
                  <Settings className="w-4 h-4 shrink-0 text-[#FF7A1A]" />
                  <span className="hidden lg:inline">SETTINGS</span>
                </button>
              </div>
            </div>
          </footer>
        </div>

        <div aria-hidden="true" className="hidden sm:block w-[10px] shrink-0 hazard-stripe-y" />
      </div>

      {/* BOTTOM HAZARD STRIPE */}
      <div aria-hidden="true" className="h-[8px] sm:h-[10px] shrink-0 hazard-stripe-x" />
    </div>
  )
}
