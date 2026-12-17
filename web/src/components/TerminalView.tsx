import React, { useEffect, useRef, useState } from 'react'
import { Play } from 'lucide-react'
import { PodStatus, TerminalLine, WorkspaceConfigData } from '../types/cerberus'

interface TerminalViewProps {
  lines: TerminalLine[]
  pod: PodStatus
  workspaceConfig: WorkspaceConfigData | null
  onRunCommand: (cmd: string) => Promise<void>
}

export function TerminalView({ lines, pod, workspaceConfig, onRunCommand }: TerminalViewProps) {
  const [cmd, setCmd] = useState('')
  const [busy, setBusy] = useState(false)
  const [history, setHistory] = useState<string[]>([])
  const [histIdx, setHistIdx] = useState(-1)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [lines.length])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = cmd.trim()
    if (!clean || busy) return
    setCmd('')
    setHistory((h) => [clean, ...h.slice(0, 49)])
    setHistIdx(-1)
    setBusy(true)
    try {
      await onRunCommand(clean)
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' && history.length > 0) {
      e.preventDefault()
      const next = Math.min(history.length - 1, histIdx + 1)
      setHistIdx(next)
      setCmd(history[next] || '')
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (histIdx <= 0) {
        setHistIdx(-1)
        setCmd('')
      } else {
        const next = histIdx - 1
        setHistIdx(next)
        setCmd(history[next] || '')
      }
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#06080B]">
      <div className="px-3.5 py-2 border-b border-[#1E2633] bg-[#10141C] flex items-center justify-between gap-2 text-[11px] font-mono-tabular shrink-0">
        <span className="text-[#98A3B3] truncate">
          pod-agent@{pod.isolationMode || 'isolated'}:{workspaceConfig?.workspaceRoot || '/workspace'}
        </span>
        <span className={pod.connected ? 'text-[#49D698]' : 'text-[#F06A6A]'}>
          {pod.connected ? pod.platform || 'online' : 'offline'}
        </span>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-3.5 font-mono-tabular text-xs space-y-1.5">
        {lines.map((l) => (
          <div
            key={l.id}
            className={
              l.kind === 'command'
                ? 'text-[#F79A43] font-semibold'
                : l.kind === 'error'
                  ? 'text-[#F06A6A] whitespace-pre-wrap break-words'
                  : l.kind === 'system'
                    ? 'text-[#677284]'
                    : 'text-[#D4DCE6] whitespace-pre-wrap break-words'
            }
          >
            {l.kind === 'command' ? `$ ${l.text}` : l.text}
          </div>
        ))}
        <div ref={endRef} />
      </div>

      <form onSubmit={submit} className="p-2.5 border-t border-[#1E2633] bg-[#0D1117] flex items-center gap-2 shrink-0">
        <span className="font-mono-tabular text-xs text-[#E87D24] pl-1">$</span>
        <input
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={busy || !pod.connected}
          placeholder="Run command inside isolated /workspace (e.g. git status, ls)..."
          className="flex-1 min-w-0 bg-transparent font-mono-tabular text-xs text-[#E6EAF0] placeholder:text-[#677284] focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy || !cmd.trim() || !pod.connected}
          className="px-3 py-1.5 bg-[#E87D24] text-[#07090C] font-display text-xs font-bold tracking-wider hover:bg-[#F79A43] disabled:opacity-40 flex items-center gap-1 cursor-pointer"
        >
          <Play className="w-3 h-3 fill-current" />
          <span>{busy ? 'RUN...' : 'EXEC'}</span>
        </button>
      </form>
    </div>
  )
}
