import { useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, FileText } from 'lucide-react'
import { BrainId, RelayTurn, brainIdToShort } from '../types/cerberus'

interface OutputPanelProps {
  turns: RelayTurn[]
  isRelayRunning: boolean
  onOpenReport: (reportPath: string) => void
  onOpenFile: (filePath: string) => void
  onInspectBrain: (brainId: BrainId | 'all') => void
}

export function OutputPanel({
  turns,
  isRelayRunning,
  onOpenReport,
  onOpenFile,
  onInspectBrain,
}: OutputPanelProps) {
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({})

  const toggleExpand = (turnId: string) => {
    setExpandedTurns((prev) => ({ ...prev, [turnId]: !prev[turnId] }))
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#0B0E13]">
      <div className="px-4 py-2 border-b border-[#1E2633] bg-[#10141C] flex items-center justify-between gap-3 shrink-0 text-[11px] font-mono-tabular">
        <span className="text-[#8E98A8] truncate">Output Unit voice bubbles · Internal handovers collapsed</span>
        <span className="text-[#98A3B3] shrink-0">
          {turns.length} {turns.length === 1 ? 'turn' : 'turns'}
        </span>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[#1D2430] min-h-0">
        {turns.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center p-8 text-center">
            <p className="text-sm text-[#98A3B3]">No directives dispatched yet.</p>
            <p className="text-xs text-[#677284] mt-1.5 max-w-[290px]">
              Send a directive from the bottom bar to view synthesized Output Unit bubbles and linked RCA reports.
            </p>
          </div>
        ) : (
          turns.map((turn) => {
            const isExpanded = Boolean(expandedTurns[turn.id])
            const routeText = turn.path.map(brainIdToShort).join(' → ')
            const statusText =
              turn.status === 'running'
                ? 'IN PROGRESS'
                : turn.status === 'halted'
                  ? 'HALTED / ERROR'
                  : 'COMPLETED'
            const statusColor =
              turn.status === 'running'
                ? 'text-[#F49746]'
                : turn.status === 'halted'
                  ? 'text-[#F06A6A]'
                  : 'text-[#49D698]'

            return (
              <article key={turn.id} className="p-4 space-y-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular">
                    <div className="flex items-center gap-2 text-[#8E98A8]">
                      <span className="text-[#E4E8EE] font-medium">#{turn.id}</span>
                      <span>·</span>
                      <span>{turn.timestamp}</span>
                    </div>
                    <span className={`font-semibold ${statusColor}`}>{statusText}</span>
                  </div>
                  <p className="text-xs text-[#98A3B3] leading-relaxed">
                    Directive: <span className="text-[#D4DCE6]">{turn.directive}</span>
                  </p>
                </div>

                {/* Collapsible Relay Path & Handover Strip */}
                <div className="border border-[#202836] bg-[#0B0E13]">
                  <button
                    type="button"
                    onClick={() => toggleExpand(turn.id)}
                    className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-[11px] font-mono-tabular text-[#98A3B3] hover:text-[#E4E8EE] hover:bg-[#10151D] transition-colors cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5 min-w-0 truncate">
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-[#E87D24] shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-[#677284] shrink-0" aria-hidden="true" />
                      )}
                      <span className="text-[#D4DCE6] truncate">{routeText}</span>
                    </span>
                    <span className="text-[#677284] shrink-0">
                      {turn.hopsUsed} hops
                      {turn.touchedFiles.length > 0 ? ` · ${turn.touchedFiles.length} files` : ''}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="px-3 py-2.5 border-t border-[#1D2430] space-y-2 text-[11px] font-mono-tabular">
                      {turn.hops.length === 0 ? (
                        <p className="text-[#677284]">Handled directly without inter-tier handover.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {turn.hops.map((hop, idx) => (
                            <li key={`${turn.id}-hop-${idx}`} className="text-[#98A3B3]">
                              <span className="text-[#F49746]">
                                {brainIdToShort(hop.from)} → {brainIdToShort(hop.to)}:
                              </span>{' '}
                              {hop.brief.slice(0, 180)}
                            </li>
                          ))}
                        </ul>
                      )}

                      {turn.touchedFiles.length > 0 && (
                        <div className="pt-1.5 border-t border-[#19202B] flex flex-wrap gap-x-3 gap-y-1">
                          {turn.touchedFiles.map((filePath) => (
                            <button
                              key={filePath}
                              type="button"
                              onClick={() => onOpenFile(filePath)}
                              className="text-[#8E98A8] hover:text-[#F49746] underline decoration-[#354154] underline-offset-2 cursor-pointer"
                            >
                              {filePath}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => onInspectBrain('all')}
                          className="text-[#F49746] hover:underline cursor-pointer"
                        >
                          Open live trace window ↗
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Output Unit Bubbles */}
                {turn.error && (
                  <div className="px-3.5 py-2.5 bg-[#241012] border border-[#D44B4B]/70 text-xs font-mono-tabular text-[#FFB3BC]">
                    {turn.error}
                  </div>
                )}

                {turn.status === 'running' && turn.outputBubbles.length === 0 ? (
                  <div className="px-3.5 py-3 bg-[#141922] border border-[#252E3C] text-xs font-mono-tabular text-[#98A3B3]">
                    {isRelayRunning
                      ? 'Relay in progress — Output Unit awaiting finishTask()...'
                      : 'Processing directive...'}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {turn.outputBubbles.map((bubble, index) => (
                      <div
                        key={`${turn.id}-b-${index}`}
                        className="px-3.5 py-2.5 bg-[#141922] border border-[#232C3A] text-[13.5px] leading-[1.6] text-[#E4E8EE] whitespace-pre-wrap break-words"
                      >
                        {bubble}
                      </div>
                    ))}
                  </div>
                )}

                {turn.reportPath && (
                  <button
                    type="button"
                    onClick={() => onOpenReport(turn.reportPath!)}
                    className="w-full px-3.5 py-2.5 bg-[#131C19] border border-[#2F9E70]/60 hover:border-[#49BD8C] hover:bg-[#17241F] transition-colors flex items-center justify-between gap-3 text-left cursor-pointer group"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <FileText className="w-4 h-4 text-[#49BD8C] shrink-0" aria-hidden="true" />
                      <div className="min-w-0">
                        <div className="text-[11px] font-mono-tabular text-[#49BD8C]">
                          Deep Analysis Report Ready
                        </div>
                        <div className="text-xs font-mono-tabular text-[#E4E8EE] truncate">
                          {turn.reportPath}
                        </div>
                      </div>
                    </div>
                    <ArrowUpRight className="w-4 h-4 text-[#8E98A8] group-hover:text-[#49BD8C] shrink-0" />
                  </button>
                )}
              </article>
            )
          })
        )}
      </div>
    </div>
  )
}
