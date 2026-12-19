import { useCallback, useEffect, useRef, useState } from 'react'
import { RotateCcw, ShieldCheck, Trash2 } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { PodStatus, WorkspaceConfigData } from '../types/cerberus'

interface TerminalViewProps {
  pod: PodStatus
  workspaceConfig: WorkspaceConfigData | null
}

export function TerminalView({ pod, workspaceConfig }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'disconnected'>('disconnected')
  const [reconnectSeq, setReconnectSeq] = useState(0)

  const connectPty = useCallback(() => {
    setReconnectSeq((n) => n + 1)
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: {
        background: '#06080B',
        foreground: '#DCE4EE',
        cursor: '#FF7A1A',
        selectionBackground: '#FF7A1A44',
        black: '#0D1117',
        red: '#F06A6A',
        green: '#49D698',
        yellow: '#F79A43',
        blue: '#5CE1FF',
        magenta: '#C084FC',
        cyan: '#38BDF8',
        white: '#E6EAF0',
      },
      scrollback: 5000,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    fit.fit()
    termRef.current = term
    fitRef.current = fit

    let disposed = false
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/ws/terminal?cols=${term.cols}&rows=${term.rows}`
    setConnState('connecting')
    const ws = new WebSocket(url)
    wsRef.current = ws

    ws.onopen = () => {
      if (disposed) return
      setConnState('connected')
      fit.fit()
      ws.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
      term.focus()
    }

    ws.onmessage = (ev) => {
      if (disposed) return
      try {
        const msg = JSON.parse(String(ev.data)) as { t?: string; data?: string; code?: number }
        if (msg.t === 'output' && typeof msg.data === 'string') {
          term.write(msg.data)
        } else if (msg.t === 'exit') {
          term.writeln(`\r\n\x1b[33m[shell exited${typeof msg.code === 'number' ? ` (code ${msg.code})` : ''}]\x1b[0m`)
        }
      } catch {
        term.write(String(ev.data))
      }
    }

    ws.onclose = () => {
      if (!disposed) setConnState('disconnected')
    }

    ws.onerror = () => {
      if (!disposed) setConnState('disconnected')
    }

    const inputDisp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: 'input', data }))
      }
    })

    const ro = new ResizeObserver(() => {
      if (disposed) return
      try {
        fit.fit()
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
        }
      } catch {
        // ignore layout race
      }
    })
    ro.observe(el)

    return () => {
      disposed = true
      ro.disconnect()
      inputDisp.dispose()
      try {
        ws.close()
      } catch {
        // ignore
      }
      term.dispose()
      termRef.current = null
      fitRef.current = null
      wsRef.current = null
    }
  }, [reconnectSeq])

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#06080B]">
      <div className="px-3.5 py-2 border-b border-[#1E2633] bg-[#10141C] flex items-center justify-between gap-2 text-[11px] font-mono-tabular shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[#98A3B3] truncate">
            workspace@{pod.isolationMode || 'isolated'}:{workspaceConfig?.workspaceRoot || '/workspace'}
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] border border-[#263040] bg-[#0B0E13] text-[#8E98A8] shrink-0">
            <ShieldCheck className="w-3 h-3 text-[#49D698]" />
            <span>no-sudo · pod-contained</span>
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className={
              connState === 'connected'
                ? 'text-[#49D698]'
                : connState === 'connecting'
                  ? 'text-[#F79A43]'
                  : 'text-[#F06A6A]'
            }
          >
            {connState === 'connected' ? 'PTY ONLINE' : connState === 'connecting' ? 'CONNECTING...' : 'DISCONNECTED'}
          </span>
          <button
            type="button"
            title="Clear screen"
            onClick={() => termRef.current?.clear()}
            className="p-1 border border-[#263040] text-[#98A3B3] hover:text-[#E6EAF0] cursor-pointer"
          >
            <Trash2 className="w-3 h-3" />
          </button>
          <button
            type="button"
            title="Reconnect shell"
            onClick={connectPty}
            className="px-2 py-0.5 border border-[#263040] text-[#98A3B3] hover:text-[#FF7A1A] hover:border-[#FF7A1A]/60 flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      <div
        ref={containerRef}
        onClick={() => termRef.current?.focus()}
        className="flex-1 min-h-0 w-full p-2 overflow-hidden bg-[#06080B]"
      />
    </div>
  )
}
