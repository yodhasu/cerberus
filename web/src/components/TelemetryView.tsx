import {
  BrainId,
  BrainUnit,
  ClaudeAuthStatus,
  EngineMode,
  PodStatus,
  ProviderCredits,
  RelaySettingsData,
  SessionStats,
  WorkspaceConfigData,
} from '../types/cerberus'

interface TelemetryViewProps {
  sessionId: string
  engine: EngineMode
  pod: PodStatus
  claudeAuth: ClaudeAuthStatus
  stats: SessionStats
  credits: ProviderCredits
  guardStats: { passes: number; halts: number }
  relaySettings: RelaySettingsData | null
  workspaceConfig: WorkspaceConfigData | null
  brains: Record<BrainId, BrainUnit>
  onOpenSettings: () => void
  onPrewarm: () => void
}

function QuotaMeter({
  label,
  pct,
  sublabel,
  tone,
}: {
  label: string
  pct?: number
  sublabel: string
  tone: 'amber' | 'cyan' | 'emerald'
}) {
  const known = typeof pct === 'number' && !Number.isNaN(pct)
  const val = known ? pct : 0
  const barColor =
    val >= 85
      ? 'bg-[#D44B4B]'
      : tone === 'cyan'
        ? 'bg-[#34BDF2]'
        : tone === 'emerald'
          ? 'bg-[#2EB87C]'
          : 'bg-[#E87D24]'
  const textColor = !known
    ? 'text-[#677284]'
    : val >= 85
      ? 'text-[#F06A6A]'
      : tone === 'cyan'
        ? 'text-[#34BDF2]'
        : tone === 'emerald'
          ? 'text-[#49D698]'
          : 'text-[#F79A43]'

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular">
        <span className="text-[#98A3B3]">{label}</span>
        <span className={`font-semibold ${textColor}`}>{known ? `${val}% used` : '—'}</span>
      </div>
      <div className="h-2 bg-[#07090C] border border-[#263040] overflow-hidden">
        <div className={`h-full transition-all duration-300 ${barColor}`} style={{ width: `${Math.min(100, val)}%` }} />
      </div>
      <div className="text-[10.5px] font-mono-tabular text-[#677284]">{sublabel}</div>
    </div>
  )
}

function fmtReset(ts?: number): string {
  if (!ts) return 'Reported live by Claude SDK'
  const diffMin = Math.max(0, Math.round((ts - Date.now()) / 60000))
  if (diffMin < 60) return `Resets in ~${diffMin}m`
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  return `Resets in ~${h}h ${m}m`
}

export function TelemetryView({
  sessionId,
  engine,
  pod,
  claudeAuth,
  stats,
  credits,
  guardStats,
  relaySettings,
  workspaceConfig,
  brains,
  onOpenSettings,
  onPrewarm,
}: TelemetryViewProps) {
  const units = relaySettings?.units
  const pool = relaySettings?.pool || {}
  const apiSpend = typeof stats.apiCostUsd === 'number' ? stats.apiCostUsd : stats.costUsd
  const claudeSubEquiv = typeof stats.claudeSubCostUsd === 'number' ? stats.claudeSubCostUsd : 0

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-3.5 sm:p-4 space-y-4 bg-[#07090C]">
      {/* Executive Telemetry Summary */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="p-3 bg-[#0D1117] border border-[#E87D24]/45 space-y-1">
          <div className="text-[10.5px] font-mono-tabular text-[#98A3B3] uppercase">API Spend (Billed)</div>
          <div className="text-xl font-mono-tabular font-semibold text-[#F79A43]">
            ${apiSpend.toFixed(4)}
          </div>
          <div className="text-[11px] font-mono-tabular text-[#677284] truncate">
            {credits.available && typeof credits.remainingUsd === 'number' && credits.remainingUsd > 0
              ? `${credits.provider} bal: $${credits.remainingUsd.toFixed(2)}`
              : 'DeepSeek + Output API'}
          </div>
        </div>

        <div className="p-3 bg-[#0D1117] border border-[#263040] space-y-1">
          <div className="text-[10.5px] font-mono-tabular text-[#98A3B3] uppercase">Claude Sub Equiv</div>
          <div className="text-xl font-mono-tabular font-semibold text-[#E6EAF0]">
            ${claudeSubEquiv.toFixed(4)}
          </div>
          <div className="text-[11px] font-mono-tabular text-[#677284]">
            SID #{sessionId.slice(0, 8)} · {stats.turns} calls
          </div>
        </div>

        <div className="p-3 bg-[#0D1117] border border-[#263040] space-y-1">
          <div className="text-[10.5px] font-mono-tabular text-[#98A3B3] uppercase">Prompt Cache Hit</div>
          <div className="text-xl font-mono-tabular font-semibold text-[#49D698]">
            {stats.cacheHitPct ?? 0}%
          </div>
          <div className="text-[11px] font-mono-tabular text-[#677284]">
            {(stats.tokensIn / 1000).toFixed(1)}k in / {(stats.tokensOut / 1000).toFixed(1)}k out
          </div>
        </div>

        <div className="p-3 bg-[#0D1117] border border-[#263040] space-y-1">
          <div className="text-[10.5px] font-mono-tabular text-[#98A3B3] uppercase">Progress Guard</div>
          <div className="text-xl font-mono-tabular font-semibold text-[#34BDF2]">
            {guardStats.passes} PASS
          </div>
          <div className="text-[11px] font-mono-tabular text-[#677284]">
            {guardStats.halts} blocked · unlimited hops
          </div>
        </div>
      </section>

      {/* Claude Subscription Plan Windows */}
      <section className="p-4 bg-[#0D1117] border border-[#263040] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-xs font-bold tracking-[0.14em] text-[#E87D24] uppercase">
            Claude Subscription Quotas
          </h3>
          <span className={`text-[11px] font-mono-tabular ${claudeAuth.loggedIn ? 'text-[#49D698]' : 'text-[#F06A6A]'}`}>
            {claudeAuth.loggedIn ? claudeAuth.email || claudeAuth.subscription || 'Logged in' : 'Not logged in'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <QuotaMeter
            label="5-Hour Rolling Window"
            pct={stats.limits.fiveHour?.pct}
            sublabel={fmtReset(stats.limits.fiveHour?.resetsAt)}
            tone="cyan"
          />
          <QuotaMeter
            label="7-Day Plan Window"
            pct={stats.limits.weekly?.pct}
            sublabel={fmtReset(stats.limits.weekly?.resetsAt)}
            tone="amber"
          />
          <QuotaMeter
            label="7-Day Opus Window"
            pct={stats.limits.weeklyOpus?.pct}
            sublabel={fmtReset(stats.limits.weeklyOpus?.resetsAt)}
            tone="emerald"
          />
        </div>
      </section>

      {/* Per-Head Unit & Standby Pool Telemetry */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {(['tier1', 'tier2', 'tier3', 'output'] as const).map((tierKey) => {
          const u = units?.[tierKey]
          const brainId: BrainId | null =
            tierKey === 'tier1'
              ? 'cerberus-1'
              : tierKey === 'tier2'
                ? 'cerberus-2'
                : tierKey === 'tier3'
                  ? 'cerberus-3'
                  : null
          const b = brainId ? brains[brainId] : null
          const slot = pool[tierKey]
          const headTitle =
            tierKey === 'tier1'
              ? 'CERBERUS-1'
              : tierKey === 'tier2'
                ? 'CERBERUS-2'
                : tierKey === 'tier3'
                  ? 'CERBERUS-3'
                  : 'OUTPUT UNIT'

          return (
            <article key={tierKey} className="p-4 bg-[#0D1117] border border-[#263040] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-display text-sm font-bold tracking-[0.1em] text-[#E6EAF0]">
                  {headTitle}
                </h4>
                <span
                  className={`text-[10.5px] font-mono-tabular font-semibold ${
                    u?.backend === 'claude-sdk' ? 'text-[#34BDF2]' : 'text-[#F79A43]'
                  }`}
                >
                  {u?.backend === 'claude-sdk' ? 'CLAUDE SUB' : 'API METERED'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px] font-mono-tabular py-2 border-y border-[#1B222E]">
                <div>
                  <span className="text-[#677284]">Model: </span>
                  <span className="text-[#E6EAF0]">{u?.model ?? '—'}</span>
                </div>
                <div>
                  <span className="text-[#677284]">Effort: </span>
                  <span className="text-[#F79A43]">{u?.reasoningEffort ?? '—'}</span>
                </div>
                <div>
                  <span className="text-[#677284]">Auth: </span>
                  <span className={u?.hasApiKey ? 'text-[#49D698]' : 'text-[#F06A6A]'}>
                    {u?.backend === 'claude-sdk'
                      ? slot?.ready
                        ? 'Standby Ready'
                        : slot?.warming
                          ? 'Warming...'
                          : 'On-Demand'
                      : u?.hasApiKey
                        ? u.apiKeyPreview || 'Configured'
                        : 'Missing key'}
                  </span>
                </div>
                <div>
                  <span className="text-[#677284]">Activity: </span>
                  <span className="text-[#C4CDD8]">
                    {b ? `${b.toolCalls} tools · $${b.costUsd.toFixed(4)}` : 'Renderer'}
                  </span>
                </div>
              </div>
            </article>
          )
        })}
      </section>

      {/* Pod Runtime Bar */}
      <section className="p-4 bg-[#0D1117] border border-[#263040] flex flex-wrap items-center justify-between gap-3 text-xs font-mono-tabular">
        <div className="space-y-1 min-w-0">
          <div className="text-[#E87D24] font-display font-bold tracking-[0.12em]">POD &amp; HARNESS RUNTIME</div>
          <div className="text-[#98A3B3] truncate">
            Engine: <span className="text-[#E6EAF0]">{engine}</span> · Isolation:{' '}
            <span className="text-[#49D698]">{pod.isolationMode || 'unknown'}</span> · Root:{' '}
            <span className="text-[#E6EAF0]">{workspaceConfig?.workspaceRoot || pod.workspaceRoot || '/workspace'}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onPrewarm}
            className="px-3 py-1.5 border border-[#34BDF2]/60 bg-[#0E2433] text-[#6EE0FF] hover:bg-[#143347] cursor-pointer"
          >
            Warm Standbys
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            className="px-3 py-1.5 border border-[#E87D24]/60 bg-[#1B1209] text-[#F79A43] hover:bg-[#26190D] cursor-pointer"
          >
            Open Settings ↗
          </button>
        </div>
      </section>
    </div>
  )
}
