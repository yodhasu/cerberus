import { useState } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { SessionSummary } from '../types/cerberus'

interface SessionsViewProps {
  activeSessionId: string
  running: boolean
  sessions: SessionSummary[]
  onSwitchSession: (id: string) => void
  onResetSession: () => void
  onDeleteSession: (id: string) => Promise<{ ok: boolean; error?: string }>
  onRefresh: () => void
}

export function SessionsView({
  activeSessionId,
  running,
  sessions,
  onSwitchSession,
  onResetSession,
  onDeleteSession,
  onRefresh,
}: SessionsViewProps) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [errMsg, setErrMsg] = useState<string | null>(null)

  const handleDelete = async (id: string) => {
    setDeletingId(id)
    setErrMsg(null)
    try {
      const res = await onDeleteSession(id)
      if (!res.ok) setErrMsg(res.error || 'Failed to delete session.')
    } finally {
      setDeletingId(null)
      setConfirmId(null)
    }
  }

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

      {errMsg && (
        <div className="px-3.5 py-1.5 bg-[#2A0E0E] border-b border-[#FF3B3B]/40 text-[11px] font-mono-tabular text-[#FF7A7A] shrink-0">
          {errMsg}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#1A212C]">
        {sessions.length === 0 ? (
          <div className="p-8 text-center text-xs font-mono-tabular text-[#677284]">
            No saved sessions yet. Dispatch a directive to start one.
          </div>
        ) : (
          sessions.map((s) => {
            const active = s.id === activeSessionId
            const locked = active && running
            const confirming = confirmId === s.id
            return (
              <div
                key={s.id}
                className={`px-4 py-3 transition-colors flex items-center justify-between gap-3 ${
                  active ? 'bg-[#1A130B] border-l-2 border-[#E87D24]' : 'hover:bg-[#10141C]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSwitchSession(s.id)}
                  className="min-w-0 flex-1 text-left cursor-pointer"
                >
                  <div className={`text-xs font-mono-tabular truncate ${active ? 'text-[#F79A43] font-semibold' : 'text-[#E6EAF0]'}`}>
                    {s.title}
                  </div>
                  <div className="text-[10.5px] font-mono-tabular text-[#677284] mt-0.5">
                    ID: {s.id.slice(0, 8)} · {s.recordCount} records · {new Date(s.updatedAt).toLocaleString()}
                  </div>
                </button>
                <div className="flex items-center gap-2 shrink-0">
                  {active && (
                    <span className="text-[10px] font-mono-tabular px-2 py-0.5 border border-[#E87D24]/60 text-[#F79A43]">
                      ACTIVE
                    </span>
                  )}
                  {confirming ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={deletingId === s.id}
                        onClick={() => void handleDelete(s.id)}
                        className="px-2 py-0.5 text-[10.5px] font-mono-tabular border border-[#FF3B3B] bg-[#3A1010] text-[#FF8A8A] hover:bg-[#521515] cursor-pointer"
                      >
                        {deletingId === s.id ? 'Deleting...' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmId(null)}
                        className="px-1.5 py-0.5 text-[10.5px] font-mono-tabular border border-[#263040] text-[#8E98A8] hover:text-[#E6EAF0] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={locked}
                      title={locked ? 'Stop active turn before deleting this session' : 'Delete session'}
                      onClick={() => setConfirmId(s.id)}
                      className="p-1.5 border border-[#263040] text-[#8E98A8] hover:text-[#FF6B6B] hover:border-[#FF3B3B]/60 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
