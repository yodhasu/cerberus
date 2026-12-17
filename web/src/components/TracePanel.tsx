import { useEffect, useRef, useState } from 'react'
import { FileText } from 'lucide-react'
import { BrainId, BrainUnit, TraceEvent, TraceEventKind } from '../types/cerberus'

interface TracePanelProps {
  selectedBrain: BrainId | 'all'
  onSelectBrain: (brain: BrainId | 'all') => void
  brains: Record<BrainId, BrainUnit>
  traces: TraceEvent[]
  activeWorkingBrain: BrainId | null
  onOpenFilePath: (path: string) => void
}

const KIND_META: Record<TraceEventKind, { label: string; color: string }> = {
  brief_in: { label: 'BRIEF IN', color: 'text-[#E6EAF0]' },
  tool_call: { label: 'POD TOOL', color: 'text-[#34BDF2]' },
  tool_result: { label: 'TOOL RESULT', color: 'text-[#49D698]' },
  reasoning: { label: 'THINKING', color: 'text-[#A9B4C4]' },
  guard_block: { label: 'GUARD BLOCK', color: 'text-[#F79A43]' },
  handover: { label: 'HANDOVER', color: 'text-[#E87D24]' },
  output: { label: 'OUTPUT UNIT', color: 'text-[#49D698]' },
  status: { label: 'SYSTEM', color: 'text-[#8E98A8]' },
  halt: { label: 'ERROR / HALT', color: 'text-[#F06A6A]' },
}

export function TracePanel({
  selectedBrain,
  onSelectBrain,
  brains,
  traces,
  activeWorkingBrain,
  onOpenFilePath,
}: TracePanelProps) {
  const [autoFollow, setAutoFollow] = useState(true)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (autoFollow && activeWorkingBrain) {
      onSelectBrain(activeWorkingBrain)
    }
  }, [activeWorkingBrain, autoFollow, onSelectBrain])

  useEffect(() => {
    if (autoFollow) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [traces.length, selectedBrain, autoFollow])

  const filtered =
    selectedBrain === 'all' ? traces : traces.filter((e) => e.brainId === selectedBrain)
  const inspected = selectedBrain !== 'all' ? brains[selectedBrain] : null

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-3 py-2 border-b border-[#1E2633] bg-[#10141C] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto max-w-full">
          {(['cerberus-1', 'cerberus-2', 'cerberus-3', 'all'] as const).map((tab) => {
            const isActive = selectedBrain === tab
            const unit = tab === 'all' ? null : brains[tab]
            const isWorking = unit?.status === 'working'
            return (
              <button
                key={tab}
                type="button"
                onClick={() => {
                  if (tab !== activeWorkingBrain) setAutoFollow(false)
                  onSelectBrain(tab)
                }}
                className={`px-2.5 py-1 text-[11px] font-mono-tabular border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isActive
                    ? 'bg-[#1B222E] border-[#E87D24] text-[#F79A43]'
                    : 'bg-[#0B0E13] border-[#263040] text-[#98A3B3] hover:text-[#E6EAF0]'
                }`}
              >
                {tab === 'all' ? '[ALL]' : `[${unit!.shortCode}${isWorking ? ' · LIVE' : ''}]`}
              </button>
            )
          })}
        </div>

        <button
          type="button"
          onClick={() => setAutoFollow((p) => !p)}
          className={`px-2.5 py-1 text-[11px] font-mono-tabular border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            autoFollow
              ? 'border-[#2EB87C] text-[#49D698] bg-[#10261D]'
              : 'border-[#263040] text-[#8E98A8] bg-[#0B0E13] hover:text-[#E6EAF0]'
          }`}
        >
          [AUTO-FOLLOW: {autoFollow ? 'ON' : 'OFF'}]
        </button>
      </div>

      {inspected && (
        <div className="px-4 py-2.5 border-b border-[#1E2633] bg-[#0D1016] text-xs shrink-0">
          <div className="font-mono-tabular text-[11px] text-[#8E98A8]">
            {inspected.code} · {inspected.model} ({inspected.effort}) · {inspected.status.toUpperCase()} ·{' '}
            {(inspected.elapsedMs / 1000).toFixed(1)}s · {inspected.toolCalls} tools
          </div>
          <p className="text-[#D8DEE8] truncate mt-0.5">{inspected.currentBrief}</p>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#1A212C] bg-[#090B0F]">
        {filtered.length === 0 ? (
          <div className="h-full min-h-[200px] flex flex-col items-center justify-center text-center px-6">
            <p className="text-sm text-[#98A3B3]">No live trace entries recorded for this unit yet.</p>
            <p className="text-xs text-[#677284] mt-1">
              Dispatch a directive from the bottom bar to observe stateless handovers and tool traces in real time.
            </p>
          </div>
        ) : (
          filtered.map((event) => {
            const meta = KIND_META[event.kind] ?? KIND_META.status
            return (
              <div key={event.id} className="px-3.5 sm:px-4 py-3 hover:bg-[#0F131A] transition-colors">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-tabular">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="text-[#677284] shrink-0">{event.timestamp}</span>
                    <span className="text-[#39465B]">·</span>
                    <span className="text-[#98A3B3] shrink-0">[{event.brainId.replace('cerberus-', 'C-')}]</span>
                    <span className="text-[#39465B]">·</span>
                    <span className={`font-semibold shrink-0 ${meta.color}`}>{meta.label}</span>
                  </div>
                  <span className="text-[#677284] shrink-0">{event.turnId}</span>
                </div>

                <p className="text-[13px] font-medium text-[#E6EAF0] mt-1">{event.title}</p>
                {event.detail && (
                  <p className="text-xs text-[#98A3B3] leading-relaxed mt-0.5 whitespace-pre-wrap break-words">
                    {event.detail}
                  </p>
                )}

                {event.payload && (
                  <pre className="mt-2 px-2.5 py-1.5 bg-[#0F131A] border border-[#1E2633] text-[11px] font-mono-tabular text-[#8E98A8] overflow-x-auto whitespace-pre-wrap">
                    {event.payload}
                  </pre>
                )}

                {event.filePath && (
                  <button
                    type="button"
                    onClick={() => onOpenFilePath(event.filePath!)}
                    className="mt-2 inline-flex items-center gap-1.5 text-xs font-mono-tabular text-[#F79A43] hover:underline cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate max-w-[320px]">Open {event.filePath}</span>
                  </button>
                )}
              </div>
            )
          })
        )}
        <div ref={endRef} />
      </div>

      <div className="px-4 py-2 border-t border-[#1E2633] bg-[#10141C] flex items-center justify-between text-[11px] font-mono-tabular text-[#677284] shrink-0">
        <span>{filtered.length} trace events</span>
        <span>External JSONL relay log backed</span>
      </div>
    </div>
  )
}
