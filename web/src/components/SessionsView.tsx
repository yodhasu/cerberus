import { Plus, RefreshCw } from 'lucide-react'
import { SessionSummary } from '../types/cerberus'

interface SessionsViewProps {
  activeSessionId: string
  sessions: SessionSummary[]
  onSwitchSession: (id: string) => void
  onResetSession: () => void
  onRefresh: () => void
}

export function SessionsView({
  activeSessionId,
  sessions,
  onSwitchSession,
  onResetSession,
  onRefresh,
}: SessionsViewProps) {
  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#07090C]">
      <div className="px-3.5 py-2.5 border-b border-[#1E2633] bg-[#10141C] flex items-center justify-between gap-2 shrink-0">
        <span className="text-xs font-mono-tabular text-[#98A3B3]">
          Shared across Relay, Claude SDK &amp; Custom engines ({sessions.length})
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onRefresh}
            className="px-2.5 py-1 text-xs font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#98A3B3] hover:text-[#E6EAF0] flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={onResetSession}
            className="px-2.5 py-1 text-xs font-mono-tabular border border-[#E87D24] bg-[#E87D24] text-[#07090C] font-semibold hover:bg-[#F79A43] flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Session</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#1A212C]">
        {sessions.length === 0 ? (
          <div className="p-8 text-center text-xs font-mono-tabular text-[#677284]">
            No saved sessions yet. Dispatch a directive to start one.
          </div>
        ) : (
          sessions.map((s) => {
            const active = s.id === activeSessionId
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onSwitchSession(s.id)}
                className={`w-full px-4 py-3 text-left transition-colors flex items-center justify-between gap-3 cursor-pointer ${
                  active ? 'bg-[#1A130B] border-l-2 border-[#E87D24]' : 'hover:bg-[#10141C]'
                }`}
              >
                <div className="min-w-0">
                  <div className={`text-xs font-mono-tabular truncate ${active ? 'text-[#F79A43] font-semibold' : 'text-[#E6EAF0]'}`}>
                    {s.title}
                  </div>
                  <div className="text-[10.5px] font-mono-tabular text-[#677284] mt-0.5">
                    ID: {s.id.slice(0, 8)} · {s.recordCount} records · {new Date(s.updatedAt).toLocaleString()}
                  </div>
                </div>
                {active && (
                  <span className="text-[10px] font-mono-tabular px-2 py-0.5 border border-[#E87D24]/60 text-[#F79A43] shrink-0">
                    ACTIVE
                  </span>
                )}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
