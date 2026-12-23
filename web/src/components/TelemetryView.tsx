import { useCallback, useEffect, useState } from 'react'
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
  onSendDirective?: (text: string) => void
}

interface SkillCandidateRow {
  candidateId: string
  sourceReportId: string
  title: string
  state: string
  baselineCost: number
  candidateCost: number | null
  procedure: string[]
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
  onSendDirective,
}: TelemetryViewProps) {
  const units = relaySettings?.units
  const pool = relaySettings?.pool || {}
  const apiSpend = typeof stats.apiCostUsd === 'number' ? stats.apiCostUsd : stats.costUsd
  const claudeSubEquiv = typeof stats.claudeSubCostUsd === 'number' ? stats.claudeSubCostUsd : 0
  const [candidates, setCandidates] = useState<SkillCandidateRow[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [scoringAll, setScoringAll] = useState(false)
  const [scoreNote, setScoreNote] = useState('')

  const loadCandidates = useCallback(async (archived = showArchived) => {
    try {
      const res = await fetch(`/api/skill-candidates?includeArchived=${archived ? '1' : '0'}`)
      const data = (await res.json()) as { ok?: boolean; candidates?: SkillCandidateRow[] }
      if (data.ok && Array.isArray(data.candidates)) setCandidates(data.candidates)
    } catch {
      // ignore
    }
  }, [showArchived])

  useEffect(() => {
    void loadCandidates(showArchived)
  }, [loadCandidates, showArchived])

  const handleScoreAll = async () => {
    setScoringAll(true)
    setScoreNote('Scoring all sessions...')
    try {
      const res = await fetch('/api/score-action/all', { method: 'POST' })
      const data = (await res.json()) as { ok?: boolean; sessions?: number; scored?: number; candidates?: SkillCandidateRow[] }
      if (data.ok) {
        if (Array.isArray(data.candidates)) setCandidates(data.candidates)
        else await loadCandidates()
        setScoreNote(`Scored ${data.scored ?? 0} turns across ${data.sessions ?? 0} sessions`)
      }
    } catch (e) {
      setScoreNote(e instanceof Error ? e.message : 'Scoring failed')
    } finally {
      setScoringAll(false)
    }
  }

  const handleMarkOptimized = async (candidateId: string) => {
    await fetch('/api/skill-candidates/mark-optimized', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId }),
    }).catch(() => {})
    await loadCandidates()
  }

  const handleOneClickOptimize = (c: SkillCandidateRow) => {
    const prompt = `Investigate scored trajectory ${c.candidateId} (report ${c.sourceReportId}, task: "${c.title}", baseline cost ${c.baselineCost} -> ${c.candidateCost ?? '?'}). Use score_action / read_relay_log to inspect the bottleneck, apply or validate the optimization, and then call skill_candidates({ action: "mark_optimized", candidateId: "${c.candidateId}" }) so it clears from the active queue while preserving logs.`
    onSendDirective?.(prompt)
  }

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

      {/* Trajectory Optimization Queue (One-Click Optimize) */}
      <section className="p-4 bg-[#0D1117] border border-[#263040] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#1B222E]">
          <div className="space-y-0.5">
            <div className="font-display text-xs font-bold tracking-[0.14em] text-[#E87D24] uppercase">
              TRAJECTORY OPTIMIZATION QUEUE ({candidates.length})
            </div>
            {scoreNote && <div className="text-[11px] font-mono-tabular text-[#8E98A8]">{scoreNote}</div>}
          </div>
          <div className="flex items-center gap-2 text-xs font-mono-tabular">
            <button
              type="button"
              onClick={() => setShowArchived((v) => !v)}
              className="px-2.5 py-1 border border-[#263040] bg-[#10141C] text-[#98A3B3] hover:text-[#E6EAF0] cursor-pointer"
            >
              {showArchived ? 'Hide Archive' : 'Show Archive'}
            </button>
            <button
              type="button"
              disabled={scoringAll}
              onClick={() => void handleScoreAll()}
              className="px-3 py-1 border border-[#34BDF2]/60 bg-[#0E2433] text-[#6EE0FF] hover:bg-[#143347] disabled:opacity-40 cursor-pointer"
            >
              {scoringAll ? 'Scoring...' : 'Score All Sessions'}
            </button>
          </div>
        </div>

        {candidates.length === 0 ? (
          <div className="text-xs font-mono-tabular text-[#677284]">
            No active optimization candidates. Click &quot;Score All Sessions&quot; to analyze recorded relay logs.
          </div>
        ) : (
          <div className="space-y-2 max-h-[240px] overflow-y-auto pr-1">
            {candidates.map((c) => {
              const isDone = c.state === 'optimized' || c.state === 'promoted'
              return (
                <div
                  key={c.candidateId}
                  className="p-2.5 bg-[#07090C] border border-[#263040] flex flex-wrap items-center justify-between gap-2 text-xs font-mono-tabular"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-[#E6EAF0] truncate" title={c.title}>
                      {c.title}
                    </div>
                    <div className="text-[11px] text-[#8E98A8]">
                      {c.candidateId} · cost {c.baselineCost} → {c.candidateCost ?? '?'} ·{' '}
                      <span className={isDone ? 'text-[#49D698]' : 'text-[#F79A43]'}>{c.state}</span>
                    </div>
                  </div>
                  {!isDone && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleOneClickOptimize(c)}
                        className="px-2.5 py-1 bg-[#E87D24] text-[#07090C] font-display text-[11px] font-bold tracking-wider hover:bg-[#F79A43] cursor-pointer"
                      >
                        ⚡ OPTIMIZE
                      </button>
                      <button
                        type="button"
                        title="Mark as optimized (removes from active list, keeps logs)"
                        onClick={() => void handleMarkOptimized(c.candidateId)}
                        className="px-2 py-1 border border-[#263040] bg-[#10141C] text-[#98A3B3] hover:text-[#49D698] cursor-pointer"
                      >
                        ✓
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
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
