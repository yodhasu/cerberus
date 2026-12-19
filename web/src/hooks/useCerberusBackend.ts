import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RelayVisualPhase } from '../components/CerberusCluster'
import {
  BootStateData,
  BrainId,
  BrainUnit,
  BusEdge,
  ClaudeAuthStatus,
  EngineConnectorSummary,
  EngineMode,
  LiveVisualState,
  McpServerSummary,
  PodStatus,
  PreloadCheckItem,
  ProviderCredits,
  RelaySettingsData,
  RelayTurn,
  ReportEntry,
  SessionStats,
  SessionSummary,
  TerminalLine,
  TraceEvent,
  TreeNode,
  WorkspaceConfigData,
  tierToBrainId,
} from '../types/cerberus'

function nowStamp(): string {
  return new Date().toTimeString().slice(0, 8)
}

function makeUid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function createInitialBrains(): Record<BrainId, BrainUnit> {
  return {
    'cerberus-1': {
      id: 'cerberus-1',
      backendTier: 'tier1',
      code: 'CERBERUS-1',
      shortCode: 'C-1',
      tierLabel: 'TIER 1',
      role: 'TRIAGE & ROUTING',
      model: 'haiku',
      effort: 'medium',
      backend: 'claude-sdk',
      status: 'standby',
      startedAt: null,
      elapsedMs: 0,
      toolCalls: 0,
      costUsd: 0,
      activeAction: 'Awaiting directive',
      currentBrief: 'Frontline filter: quick ops, git/bash, routing policy.',
    },
    'cerberus-2': {
      id: 'cerberus-2',
      backendTier: 'tier2',
      code: 'CERBERUS-2',
      shortCode: 'C-2',
      tierLabel: 'TIER 2',
      role: 'WORKHORSE EXECUTION',
      model: 'deepseek-flash',
      effort: 'medium',
      backend: 'provider-api',
      status: 'standby',
      startedAt: null,
      elapsedMs: 0,
      toolCalls: 0,
      costUsd: 0,
      activeAction: 'Standby · Workhorse ready',
      currentBrief: 'Diagnostics, prompt/tool changes, multi-file edits & verification.',
    },
    'cerberus-3': {
      id: 'cerberus-3',
      backendTier: 'tier3',
      code: 'CERBERUS-3',
      shortCode: 'C-3',
      tierLabel: 'TIER 3',
      role: 'DEEP RCA & SYNTHESIS',
      model: 'opus',
      effort: 'high',
      backend: 'claude-sdk',
      status: 'standby',
      startedAt: null,
      elapsedMs: 0,
      toolCalls: 0,
      costUsd: 0,
      activeAction: 'Standby · Deep RCA ready',
      currentBrief: 'Heavy analytical tasks, deep RCA & markdown report synthesis.',
    },
  }
}

function emptyStats(): SessionStats {
  return {
    tokensIn: 0,
    tokensOut: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheHitPct: 0,
    costUsd: 0,
    turns: 0,
    apiMs: 0,
    limits: {},
  }
}

export function flattenTreeFiles(nodes: TreeNode[]): Array<{ name: string; path: string; size?: number }> {
  const out: Array<{ name: string; path: string; size?: number }> = []
  const walk = (list: TreeNode[]) => {
    for (const n of list) {
      if (n.type === 'file') out.push({ name: n.name, path: n.path, size: n.size })
      else if (n.children) walk(n.children)
    }
  }
  walk(nodes)
  return out
}

export function useCerberusBackend() {
  const [wsConnected, setWsConnected] = useState(false)
  const [sessionId, setSessionId] = useState('')
  const [engine, setEngine] = useState<EngineMode>('relay')
  const [running, setRunning] = useState(false)
  const [pod, setPod] = useState<PodStatus>({ connected: false, url: '' })
  const [claudeAuth, setClaudeAuth] = useState<ClaudeAuthStatus>({ loggedIn: false })
  const [skillsCount, setSkillsCount] = useState(0)
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([])
  const [engineConnectors, setEngineConnectors] = useState<EngineConnectorSummary[]>([])
  const [bootState, setBootState] = useState<BootStateData | null>(null)
  const [stats, setStats] = useState<SessionStats>(emptyStats)
  const [credits, setCredits] = useState<ProviderCredits>({ available: false, provider: 'deepseek' })

  const [relaySettings, setRelaySettings] = useState<RelaySettingsData | null>(null)
  const [workspaceConfig, setWorkspaceConfig] = useState<WorkspaceConfigData | null>(null)
  const [tree, setTree] = useState<TreeNode[]>([])
  const [treeStats, setTreeStats] = useState({ fileCount: 0, totalBytes: 0 })
  const [reports, setReports] = useState<ReportEntry[]>([])
  const [preloadChecks, setPreloadChecks] = useState<PreloadCheckItem[]>([
    { id: 'ui-files', label: 'UI FILES', status: 'pending', detail: 'Waiting...' },
    { id: 'ui-reports', label: 'UI REPORTS', status: 'pending', detail: 'Waiting...' },
    { id: 'ui-sessions', label: 'UI SESSIONS', status: 'pending', detail: 'Waiting...' },
    { id: 'ui-mcp', label: 'UI MCP', status: 'pending', detail: 'Waiting...' },
    { id: 'ui-plugins', label: 'UI PLUGINS', status: 'pending', detail: 'Waiting...' },
    { id: 'ui-skills', label: 'UI SKILLS', status: 'pending', detail: 'Waiting...' },
  ])
  const [preloadReady, setPreloadReady] = useState(false)
  const [sessions, setSessions] = useState<SessionSummary[]>([])

  const [brains, setBrains] = useState<Record<BrainId, BrainUnit>>(createInitialBrains)
  const [relayPhase, setRelayPhase] = useState<RelayVisualPhase>('idle')
  const [activeBusEdge, setActiveBusEdge] = useState<BusEdge | null>(null)
  const [turns, setTurns] = useState<RelayTurn[]>([])
  const [traces, setTraces] = useState<TraceEvent[]>([])
  const [guardStats, setGuardStats] = useState({ passes: 0, halts: 0 })
  const [terminalLines, setTerminalLines] = useState<TerminalLine[]>([
    {
      id: 'init-1',
      kind: 'system',
      text: 'Isolated pod-agent shell ready. Commands execute strictly inside active /workspace with secrets stripped.',
      timestamp: nowStamp(),
    },
  ])

  const wsRef = useRef<WebSocket | null>(null)
  const activeTurnIdRef = useRef<string>('')
  const activeBrainRef = useRef<BrainId>('cerberus-1')
  const engineRef = useRef<EngineMode>('relay')
  engineRef.current = engine

  const appendTrace = useCallback((ev: Omit<TraceEvent, 'id' | 'timestamp'> & { timestamp?: string }) => {
    setTraces((prev) => [
      ...prev.slice(-299),
      {
        ...ev,
        id: makeUid('tr'),
        timestamp: ev.timestamp ?? nowStamp(),
      },
    ])
  }, [])

  const appendTerminal = useCallback((kind: TerminalLine['kind'], text: string) => {
    setTerminalLines((prev) => [...prev.slice(-199), { id: makeUid('term'), kind, text, timestamp: nowStamp() }])
  }, [])

  const mergeSubdirChildren = useCallback((nodes: TreeNode[], targetPath: string, children: TreeNode[]): TreeNode[] => {
    return nodes.map((n) => {
      if (n.path === targetPath && n.type === 'dir') {
        return { ...n, children, hasChildren: children.length > 0 }
      }
      if (n.children && targetPath.startsWith(`${n.path}/`)) {
        return { ...n, children: mergeSubdirChildren(n.children, targetPath, children) }
      }
      return n
    })
  }, [])

  const refreshTree = useCallback(async () => {
    try {
      const res = await fetch('/api/files/tree?depth=2')
      const data = await res.json()
      if (data.ok) {
        setTree(data.tree || [])
        setTreeStats({ fileCount: data.fileCount || 0, totalBytes: data.totalBytes || 0 })
      }
    } catch {
      // ignore offline pod
    }
  }, [])

  const loadTreeSubdir = useCallback(
    async (subPath: string) => {
      try {
        const res = await fetch(`/api/files/tree?depth=2&path=${encodeURIComponent(subPath)}`)
        const data = await res.json()
        if (data.ok && Array.isArray(data.tree)) {
          setTree((prev) => mergeSubdirChildren(prev, subPath, data.tree as TreeNode[]))
        }
      } catch {
        // ignore
      }
    },
    [mergeSubdirChildren],
  )

  const refreshReports = useCallback(async () => {
    try {
      const res = await fetch('/api/reports')
      const data = await res.json()
      if (data.ok && Array.isArray(data.reports)) {
        setReports(data.reports as ReportEntry[])
      }
    } catch {
      // ignore
    }
  }, [])

  const refreshSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions')
      const data = await res.json()
      if (data.ok) {
        setSessions(data.sessions || [])
      }
    } catch {
      // ignore
    }
  }, [])

  const refreshCredits = useCallback(async () => {
    try {
      const res = await fetch('/api/credits')
      const data = await res.json()
      if (data.credits) setCredits(data.credits)
      if (data.limits) {
        setStats((prev) => ({ ...prev, limits: { ...prev.limits, ...data.limits } }))
      }
    } catch {
      // ignore
    }
  }, [])

  const refreshWorkspaceConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/workspace/config')
      const data = await res.json()
      if (data.ok) setWorkspaceConfig(data)
    } catch {
      // ignore
    }
  }, [])

  const refreshRelaySettings = useCallback(async () => {
    try {
      const res = await fetch('/api/relay/settings')
      const data = await res.json()
      if (data.ok) {
        setRelaySettings(data)
        setBrains((prev) => ({
          'cerberus-1': {
            ...prev['cerberus-1'],
            model: data.units?.tier1?.model ?? prev['cerberus-1'].model,
            effort: data.units?.tier1?.reasoningEffort ?? prev['cerberus-1'].effort,
            backend: data.units?.tier1?.backend ?? prev['cerberus-1'].backend,
          },
          'cerberus-2': {
            ...prev['cerberus-2'],
            model: data.units?.tier2?.model ?? prev['cerberus-2'].model,
            effort: data.units?.tier2?.reasoningEffort ?? prev['cerberus-2'].effort,
            backend: data.units?.tier2?.backend ?? prev['cerberus-2'].backend,
          },
          'cerberus-3': {
            ...prev['cerberus-3'],
            model: data.units?.tier3?.model ?? prev['cerberus-3'].model,
            effort: data.units?.tier3?.reasoningEffort ?? prev['cerberus-3'].effort,
            backend: data.units?.tier3?.backend ?? prev['cerberus-3'].backend,
          },
        }))
      }
    } catch {
      // ignore
    }
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/status')
      const data = await res.json()
      if (!data.ok) return
      setSessionId(data.sessionId || '')
      setEngine(data.engine || 'relay')
      setRunning(Boolean(data.harness?.running))
      setPod(data.pod || { connected: false, url: '' })
      setClaudeAuth(data.claudeAuth || { loggedIn: false })
      setSkillsCount(data.harness?.skillsCount || 0)
      setMcpServers(Array.isArray(data.harness?.mcpServers) ? data.harness.mcpServers : [])
      setEngineConnectors(Array.isArray(data.harness?.engineConnectors) ? data.harness.engineConnectors : [])
      if (data.stats) setStats(data.stats)
    } catch {
      // ignore
    }
  }, [])

  const hydrateSessionHistory = useCallback(async (sid?: string) => {
    try {
      const [histRes, logRes] = await Promise.all([
        fetch('/api/session/history').then((r) => r.json()).catch(() => null),
        fetch(`/api/relay/log${sid ? `?sessionId=${encodeURIComponent(sid)}` : ''}`).then((r) => r.json()).catch(() => null),
      ])
      if (histRes?.stats) setStats(histRes.stats)

      const entries = (logRes?.entries || []) as Array<Record<string, unknown>>
      if (entries.length > 0) {
        const turnMap = new Map<string, RelayTurn>()
        const rebuiltTraces: TraceEvent[] = []
        const brainTotals: Record<BrainId, { toolCalls: number; costUsd: number }> = {
          'cerberus-1': { toolCalls: 0, costUsd: 0 },
          'cerberus-2': { toolCalls: 0, costUsd: 0 },
          'cerberus-3': { toolCalls: 0, costUsd: 0 },
        }
        let passes = 0

        for (const e of entries) {
          const tid = String(e.turnId || 'turn')
          const ts = e.ts ? new Date(Number(e.ts)).toTimeString().slice(0, 8) : nowStamp()
          const kind = String(e.kind || '')
          if (kind === 'user_task') {
            turnMap.set(tid, {
              id: tid.slice(0, 8),
              timestamp: ts,
              directive: String(e.text || ''),
              status: 'complete',
              path: ['cerberus-1'],
              hopsUsed: 0,
              maxHops: 5,
              hops: [],
              outputBubbles: [],
              rawText: '',
              touchedFiles: [],
            })
          } else if (kind === 'handover') {
            passes += 1
            const from = tierToBrainId(String(e.from))
            const to = tierToBrainId(String(e.to))
            const artifacts = Array.isArray(e.artifacts) ? e.artifacts.map(String) : []
            const t = turnMap.get(tid)
            if (t) {
              t.hopsUsed += 1
              t.path = [...t.path, to]
              t.hops.push({ from, to, brief: String(e.brief || ''), artifacts, hop: t.hopsUsed })
              for (const a of artifacts) {
                if (!t.touchedFiles.includes(a)) t.touchedFiles.push(a)
              }
            }
            rebuiltTraces.push({
              id: `hist-${e.seq}`,
              turnId: tid.slice(0, 8),
              brainId: from,
              timestamp: ts,
              kind: 'handover',
              title: `Handover ${from.replace('cerberus-', 'C-')} -> ${to.replace('cerberus-', 'C-')}`,
              detail: String(e.brief || '').slice(0, 320),
            })
          } else if (kind === 'tool_call') {
            const brainId = tierToBrainId(String(e.tier))
            const inputObj = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<string, unknown>
            const fp = typeof inputObj.file_path === 'string' ? inputObj.file_path : undefined
            rebuiltTraces.push({
              id: `hist-${e.seq}`,
              turnId: tid.slice(0, 8),
              brainId,
              timestamp: ts,
              kind: 'tool_call',
              title: `Tool: ${String(e.name || '')}`,
              detail: JSON.stringify(inputObj).slice(0, 260),
              filePath: fp,
            })
          } else if (kind === 'unit_done') {
            const brainId = tierToBrainId(String(e.tier))
            brainTotals[brainId].toolCalls += typeof e.toolCalls === 'number' ? e.toolCalls : 0
            brainTotals[brainId].costUsd += typeof e.costUsd === 'number' ? e.costUsd : 0
          } else if (kind === 'finish') {
            const t = turnMap.get(tid)
            if (t && typeof e.reportPath === 'string' && e.reportPath) {
              t.reportPath = e.reportPath
            }
          } else if (kind === 'output') {
            const t = turnMap.get(tid)
            if (t) {
              t.path = [...t.path, 'output']
              t.rawText = String(e.rawText || '')
              t.outputBubbles = Array.isArray(e.bubbles) ? e.bubbles.map(String) : [t.rawText]
            }
          }
        }

        setTurns([...turnMap.values()].reverse())
        setTraces(rebuiltTraces.slice(-200))
        setGuardStats({ passes, halts: 0 })
        setBrains((prev) => ({
          'cerberus-1': { ...prev['cerberus-1'], toolCalls: brainTotals['cerberus-1'].toolCalls, costUsd: brainTotals['cerberus-1'].costUsd },
          'cerberus-2': { ...prev['cerberus-2'], toolCalls: brainTotals['cerberus-2'].toolCalls, costUsd: brainTotals['cerberus-2'].costUsd },
          'cerberus-3': { ...prev['cerberus-3'], toolCalls: brainTotals['cerberus-3'].toolCalls, costUsd: brainTotals['cerberus-3'].costUsd },
        }))
        return
      }

      // Fallback: build turns from shared transcript records (claude-code / custom sessions)
      const recs = (histRes?.records || []) as Array<Record<string, unknown>>
      if (recs.length > 0) {
        const built: RelayTurn[] = []
        let cur: RelayTurn | null = null
        for (const r of recs) {
          const ts = r.ts ? new Date(Number(r.ts)).toTimeString().slice(0, 8) : nowStamp()
          if (r.type === 'user') {
            if (cur) built.push(cur)
            cur = {
              id: String(r.uuid || makeUid('t')).slice(0, 8),
              timestamp: ts,
              directive: String(r.text || ''),
              status: 'complete',
              path: ['cerberus-1', 'output'],
              hopsUsed: 0,
              maxHops: 5,
              hops: [],
              outputBubbles: [],
              rawText: '',
              touchedFiles: [],
            }
          } else if (r.type === 'assistant' && cur) {
            const txt = String(r.text || '')
            cur.rawText = cur.rawText ? `${cur.rawText}\n\n${txt}` : txt
            cur.outputBubbles = cur.rawText
              .split(/^\s*---BUBBLE---\s*$/m)
              .map((b) => b.trim())
              .filter(Boolean)
          }
        }
        if (cur) built.push(cur)
        setTurns(built.reverse())
      } else {
        setTurns([])
      }
    } catch {
      // ignore
    }
  }, [])

  const refreshBoot = useCallback(async () => {
    try {
      const res = await fetch('/api/boot')
      const data = await res.json()
      if (data.ok && data.boot) setBootState(data.boot as BootStateData)
    } catch {
      // ignore
    }
  }, [])

  const recheckBoot = useCallback(async () => {
    try {
      const res = await fetch('/api/boot/recheck', { method: 'POST' })
      const data = await res.json()
      if (data.ok && data.boot) setBootState(data.boot as BootStateData)
    } catch {
      // ignore
    }
  }, [])

  const setPreloadItem = useCallback((id: string, status: PreloadCheckItem['status'], detail: string) => {
    setPreloadChecks((prev) => prev.map((item) => (item.id === id ? { ...item, status, detail } : item)))
  }, [])

  const refreshAll = useCallback(async () => {
    setPreloadReady(false)
    setPreloadChecks((prev) => prev.map((item) => ({ ...item, status: 'running', detail: 'Preloading...' })))
    await Promise.all([refreshStatus(), refreshBoot()])
    await Promise.allSettled([
      refreshRelaySettings(),
      refreshWorkspaceConfig(),
      refreshTree().then(() => setPreloadItem('ui-files', 'ok', 'Workspace tree ready')),
      refreshReports().then(() => setPreloadItem('ui-reports', 'ok', 'Reports indexed')),
      refreshSessions().then(() => setPreloadItem('ui-sessions', 'ok', 'Sessions synced')),
      refreshCredits(),
      fetch('/api/mcp')
        .then((r) => r.json())
        .then((d) => {
          if (d?.ok) {
            setMcpServers(d.servers || [])
            setEngineConnectors(d.engineConnectors || [])
            setPreloadItem('ui-mcp', 'ok', `${(d.servers || []).length} MCP`)
          } else {
            setPreloadItem('ui-mcp', 'warn', 'Partial')
          }
        })
        .catch(() => setPreloadItem('ui-mcp', 'warn', 'Offline')),
      fetch('/api/plugins')
        .then((r) => r.json())
        .then((d) => setPreloadItem('ui-plugins', d?.ok ? 'ok' : 'warn', `${(d?.plugins || []).length} plugins`))
        .catch(() => setPreloadItem('ui-plugins', 'warn', 'Offline')),
      fetch('/api/skills?metaOnly=1')
        .then((r) => r.json())
        .then((d) => {
          if (d?.ok && Array.isArray(d.skills)) setSkillsCount(d.skills.length)
          setPreloadItem('ui-skills', d?.ok ? 'ok' : 'warn', `${(d?.skills || []).length} skills`)
        })
        .catch(() => setPreloadItem('ui-skills', 'warn', 'Offline')),
    ])
    setPreloadReady(true)
  }, [
    refreshStatus,
    refreshBoot,
    refreshRelaySettings,
    refreshWorkspaceConfig,
    refreshTree,
    refreshReports,
    refreshSessions,
    refreshCredits,
    setPreloadItem,
  ])

  // Live elapsed timer tick for any working brain
  useEffect(() => {
    const id = window.setInterval(() => {
      setBrains((prev) => {
        let changed = false
        const next = { ...prev }
        const now = Date.now()
        for (const k of ['cerberus-1', 'cerberus-2', 'cerberus-3'] as BrainId[]) {
          const b = prev[k]
          if (b.status === 'working' && b.startedAt) {
            changed = true
            next[k] = { ...b, elapsedMs: now - b.startedAt }
          }
        }
        return changed ? next : prev
      })
    }, 150)
    return () => window.clearInterval(id)
  }, [])

  // WebSocket real-time event stream
  useEffect(() => {
    let disposed = false
    let retryTimer: number | undefined

    const connect = () => {
      if (disposed) return
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`)
      wsRef.current = ws

      ws.onopen = () => setWsConnected(true)
      ws.onclose = () => {
        setWsConnected(false)
        if (!disposed) retryTimer = window.setTimeout(connect, 1500)
      }

      ws.onmessage = (msgEv) => {
        let ev: Record<string, unknown>
        try {
          ev = JSON.parse(String(msgEv.data)) as Record<string, unknown>
        } catch {
          return
        }

        const t = String(ev.t || '')

        if (t === 'hello') {
          if (typeof ev.sessionId === 'string') setSessionId(ev.sessionId)
          if (typeof ev.engine === 'string') setEngine(ev.engine as EngineMode)
          if (typeof ev.running === 'boolean') setRunning(ev.running)
          if (ev.stats) setStats(ev.stats as SessionStats)
          const live = ev.liveState as LiveVisualState | null | undefined
          if (ev.running && live) {
            setRelayPhase(live.relayPhase || 'brains_running')
            if (live.activeBusEdge && live.activeBusEdge.includes('->')) {
              const [from, to] = live.activeBusEdge.split('->')
              if (from && to && from !== 'output' && to !== 'output') {
                setActiveBusEdge({ from: from as BrainId, to: to as BrainId })
              } else {
                setActiveBusEdge(null)
              }
            } else {
              setActiveBusEdge(null)
            }
            const activeBrain =
              live.activeBrain === 'cerberus-1' || live.activeBrain === 'cerberus-2' || live.activeBrain === 'cerberus-3'
                ? live.activeBrain
                : 'cerberus-1'
            activeBrainRef.current = activeBrain
            if (live.turnId) activeTurnIdRef.current = live.turnId.slice(0, 8)
            setBrains((prev) => ({
              'cerberus-1': {
                ...prev['cerberus-1'],
                status: activeBrain === 'cerberus-1' ? 'working' : 'standby',
                startedAt: activeBrain === 'cerberus-1' ? live.updatedAt || Date.now() : null,
                activeAction: activeBrain === 'cerberus-1' ? live.activeAction || 'Working...' : 'Standby',
                currentToolCall: activeBrain === 'cerberus-1' ? live.currentToolCall || undefined : undefined,
              },
              'cerberus-2': {
                ...prev['cerberus-2'],
                status: activeBrain === 'cerberus-2' ? 'working' : 'standby',
                startedAt: activeBrain === 'cerberus-2' ? live.updatedAt || Date.now() : null,
                activeAction: activeBrain === 'cerberus-2' ? live.activeAction || 'Working...' : 'Standby',
                currentToolCall: activeBrain === 'cerberus-2' ? live.currentToolCall || undefined : undefined,
              },
              'cerberus-3': {
                ...prev['cerberus-3'],
                status: activeBrain === 'cerberus-3' ? 'working' : 'standby',
                startedAt: activeBrain === 'cerberus-3' ? live.updatedAt || Date.now() : null,
                activeAction: activeBrain === 'cerberus-3' ? live.activeAction || 'Working...' : 'Standby',
                currentToolCall: activeBrain === 'cerberus-3' ? live.currentToolCall || undefined : undefined,
              },
            }))
          }
          return
        }

        if (t === 'stats' && ev.stats) {
          setStats(ev.stats as SessionStats)
          return
        }

        if (t === 'relay_turn_start') {
          const tid = String(ev.turnId || makeUid('turn')).slice(0, 8)
          activeTurnIdRef.current = tid
          activeBrainRef.current = 'cerberus-1'
          setRunning(true)
          setRelayPhase('brains_running')
          setActiveBusEdge(null)
          setBrains((prev) => ({
            'cerberus-1': { ...prev['cerberus-1'], status: 'working', startedAt: Date.now(), elapsedMs: 0, toolCalls: 0, activeAction: 'Triage & routing...', currentToolCall: undefined },
            'cerberus-2': { ...prev['cerberus-2'], status: 'standby', startedAt: null, elapsedMs: 0, toolCalls: 0, activeAction: 'Standby', currentToolCall: undefined },
            'cerberus-3': { ...prev['cerberus-3'], status: 'standby', startedAt: null, elapsedMs: 0, toolCalls: 0, activeAction: 'Standby', currentToolCall: undefined },
          }))
          setTurns((prev) => [
            {
              id: tid,
              timestamp: nowStamp(),
              directive: String(ev.directive || ''),
              status: 'running',
              path: ['cerberus-1'],
              hopsUsed: 0,
              maxHops: Number(ev.maxHandovers || 5),
              hops: [],
              outputBubbles: [],
              rawText: '',
              touchedFiles: [],
            },
            ...prev,
          ])
          return
        }

        if (t === 'relay_unit_start') {
          const brainId = tierToBrainId(String(ev.tier))
          const tid = String(ev.turnId || activeTurnIdRef.current).slice(0, 8)
          activeBrainRef.current = brainId
          const brief = String(ev.brief || '')
          setBrains((prev) => ({
            ...prev,
            [brainId]: {
              ...prev[brainId],
              status: 'working',
              startedAt: Date.now(),
              elapsedMs: 0,
              model: String(ev.model || prev[brainId].model),
              effort: String(ev.effort || prev[brainId].effort),
              activeAction: `Executing (${String(ev.model || prev[brainId].model)})`,
              currentBrief: brief || prev[brainId].currentBrief,
              currentToolCall: undefined,
            },
          }))
          appendTrace({
            turnId: tid,
            brainId,
            kind: 'brief_in',
            title: `${brainId.toUpperCase()} spawned (${String(ev.model || '')})`,
            detail: brief.slice(0, 280),
          })
          return
        }

        if (t === 'relay_handover') {
          const from = tierToBrainId(String(ev.from))
          const to = tierToBrainId(String(ev.to))
          const tid = String(ev.turnId || activeTurnIdRef.current).slice(0, 8)
          const brief = String(ev.brief || '')
          const artifacts = Array.isArray(ev.artifacts) ? ev.artifacts.map(String) : []
          const hop = Number(ev.hop || 1)
          setActiveBusEdge({ from, to })
          setGuardStats((g) => ({ ...g, passes: g.passes + 1 }))
          setTurns((prev) =>
            prev.map((turn) =>
              turn.id === tid
                ? {
                    ...turn,
                    hopsUsed: hop,
                    path: [...turn.path, to],
                    hops: [...turn.hops, { from, to, brief, artifacts, hop }],
                    touchedFiles: [...new Set([...turn.touchedFiles, ...artifacts])],
                  }
                : turn,
            ),
          )
          appendTrace({
            turnId: tid,
            brainId: from,
            kind: 'handover',
            title: `HANDOVER ${from.replace('cerberus-', 'C-')} -> ${to.replace('cerberus-', 'C-')} (Hop ${hop})`,
            detail: brief.slice(0, 320),
            payload: artifacts.length ? `artifacts: ${artifacts.join(', ')}` : undefined,
          })
          return
        }

        if (t === 'relay_guard_block') {
          const from = tierToBrainId(String(ev.from))
          const to = tierToBrainId(String(ev.to))
          const tid = String(ev.turnId || activeTurnIdRef.current).slice(0, 8)
          const reason = String(ev.reason || 'Bounce blocked by RelayProgressGuard')
          setGuardStats((g) => ({ ...g, halts: g.halts + 1 }))
          appendTrace({
            turnId: tid,
            brainId: from,
            kind: 'guard_block',
            title: `GUARD BLOCKED ${from.replace('cerberus-', 'C-')} -> ${to.replace('cerberus-', 'C-')}`,
            detail: reason,
          })
          return
        }

        if (t === 'relay_unit_done') {
          const brainId = tierToBrainId(String(ev.tier))
          const status = ev.status === 'halted' ? 'halted' : 'complete'
          setBrains((prev) => ({
            ...prev,
            [brainId]: {
              ...prev[brainId],
              status,
              startedAt: null,
              elapsedMs: Number(ev.durationMs ?? prev[brainId].elapsedMs),
              toolCalls: Number(ev.toolCalls ?? prev[brainId].toolCalls),
              costUsd: prev[brainId].costUsd + Number(ev.costUsd || 0),
              activeAction: status === 'halted' ? 'Halted on error' : `Done (${Number(ev.toolCalls || 0)} tools)`,
              currentToolCall: undefined,
            },
          }))
          return
        }

        if (t === 'relay_output_start') {
          const tid = String(ev.turnId || activeTurnIdRef.current).slice(0, 8)
          setRelayPhase('output_rendering')
          setActiveBusEdge(null)
          setTurns((prev) =>
            prev.map((turn) =>
              turn.id === tid
                ? {
                    ...turn,
                    path: turn.path.at(-1) === 'output' ? turn.path : [...turn.path, 'output'],
                    reportPath: typeof ev.reportPath === 'string' ? ev.reportPath : turn.reportPath,
                  }
                : turn,
            ),
          )
          appendTrace({
            turnId: tid,
            brainId: activeBrainRef.current,
            kind: 'output',
            title: `Output Unit rendering (${String(ev.model || 'gpt-6-luna')})`,
            detail: ev.reportPath ? `Linked report: ${String(ev.reportPath)}` : 'Synthesizing concise voice bubbles...',
            filePath: typeof ev.reportPath === 'string' ? ev.reportPath : undefined,
          })
          return
        }

        if (t === 'relay_output_done') {
          const tid = String(ev.turnId || activeTurnIdRef.current).slice(0, 8)
          setRelayPhase('all_finished')
          const bubbles = Array.isArray(ev.bubbles) ? ev.bubbles.map(String) : []
          const rawText = String(ev.rawText || '')
          const reportPath = typeof ev.reportPath === 'string' ? ev.reportPath : undefined
          setTurns((prev) =>
            prev.map((turn) =>
              turn.id === tid
                ? {
                    ...turn,
                    status: 'complete',
                    rawText,
                    outputBubbles: bubbles.length ? bubbles : rawText ? [rawText] : [],
                    reportPath: reportPath ?? turn.reportPath,
                  }
                : turn,
            ),
          )
          return
        }

        if (t === 'tool_start') {
          const rawName = String(ev.name || '')
          const m = rawName.match(/^(tier[123]):(.+)$/)
          const brainId = m ? tierToBrainId(m[1]!) : activeBrainRef.current
          const toolName = m ? m[2]! : rawName
          const inputObj = (ev.input && typeof ev.input === 'object' ? ev.input : {}) as Record<string, unknown>
          const fp = typeof inputObj.file_path === 'string' ? inputObj.file_path : undefined
          setBrains((prev) => ({
            ...prev,
            [brainId]: {
              ...prev[brainId],
              toolCalls: prev[brainId].toolCalls + 1,
              activeAction: `Running ${toolName}()`,
              currentToolCall: fp ? `${toolName}(${fp.split(/[\\/]/).pop()})` : `${toolName}()`,
            },
          }))
          if (fp) {
            const tid = activeTurnIdRef.current
            setTurns((prev) =>
              prev.map((turn) =>
                turn.id === tid && !turn.touchedFiles.includes(fp)
                  ? { ...turn, touchedFiles: [...turn.touchedFiles, fp] }
                  : turn,
              ),
            )
          }
          appendTrace({
            turnId: activeTurnIdRef.current || 'live',
            brainId,
            kind: 'tool_call',
            title: `Executing ${toolName}()`,
            detail: fp ? `Target: ${fp}` : JSON.stringify(inputObj).slice(0, 220),
            payload: JSON.stringify(inputObj, null, 2).slice(0, 500),
            filePath: fp,
          })
          return
        }

        if (t === 'tool_done') {
          const rawName = String(ev.name || '')
          const m = rawName.match(/^(tier[123]):(.+)$/)
          const brainId = m ? tierToBrainId(m[1]!) : activeBrainRef.current
          const toolName = m ? m[2]! : rawName
          const ok = ev.ok !== false
          appendTrace({
            turnId: activeTurnIdRef.current || 'live',
            brainId,
            kind: ok ? 'tool_result' : 'halt',
            title: `${toolName}() ${ok ? 'OK' : 'ERROR'} (${Number(ev.durationMs || 0)}ms)`,
            detail: String(ev.output || '').slice(0, 260),
          })
          void refreshTree()
          return
        }

        if (t === 'reasoning_delta') {
          const chunk = String(ev.text || '')
          if (!chunk) return
          const brainId = activeBrainRef.current
          const tid = activeTurnIdRef.current || 'live'
          setTraces((prev) => {
            const last = prev.at(-1)
            if (last && last.kind === 'reasoning' && last.brainId === brainId && last.turnId === tid) {
              const updated = [...prev]
              updated[updated.length - 1] = { ...last, detail: (last.detail + chunk).slice(-1400) }
              return updated
            }
            return [
              ...prev.slice(-299),
              {
                id: makeUid('think'),
                turnId: tid,
                brainId,
                timestamp: nowStamp(),
                kind: 'reasoning',
                title: `${brainId.toUpperCase()} internal reasoning`,
                detail: chunk,
              },
            ]
          })
          return
        }

        if (t === 'text_delta') {
          const chunk = String(ev.text || '')
          if (!chunk) return
          const tid = activeTurnIdRef.current
          if (!tid) return
          setTurns((prev) =>
            prev.map((turn) => {
              if (turn.id !== tid) return turn
              const rawText = turn.rawText + chunk
              const outputBubbles = rawText
                .split(/^\s*---BUBBLE---\s*$/m)
                .map((b) => b.trim())
                .filter(Boolean)
              return { ...turn, rawText, outputBubbles }
            }),
          )
          return
        }

        if (t === 'status') {
          appendTrace({
            turnId: activeTurnIdRef.current || 'sys',
            brainId: activeBrainRef.current,
            kind: 'status',
            title: 'Harness Status',
            detail: String(ev.message || ''),
          })
          return
        }

        if (t === 'boot_update') {
          if (ev.boot) setBootState(ev.boot as BootStateData)
          return
        }

        if (t === 'mcp_update') {
          if (Array.isArray(ev.servers)) setMcpServers(ev.servers as McpServerSummary[])
          if (Array.isArray(ev.engineConnectors)) setEngineConnectors(ev.engineConnectors as EngineConnectorSummary[])
          return
        }

        if (t === 'turn_done') {
          setRunning(false)
          setActiveBusEdge(null)
          const tid = activeTurnIdRef.current
          const ok = ev.ok === true
          setRelayPhase(ok ? 'all_finished' : 'error')
          const errText = typeof ev.error === 'string' ? ev.error : ev.interrupted ? 'Turn aborted by operator.' : undefined
          setBrains((prev) => {
            const next = { ...prev }
            for (const k of ['cerberus-1', 'cerberus-2', 'cerberus-3'] as BrainId[]) {
              if (next[k].status === 'working') {
                next[k] = {
                  ...next[k],
                  status: ok ? 'complete' : 'halted',
                  startedAt: null,
                  activeAction: ok ? 'Completed' : errText || 'Halted',
                  currentToolCall: undefined,
                }
              }
            }
            return next
          })
          if (tid) {
            setTurns((prev) =>
              prev.map((turn) =>
                turn.id === tid
                  ? {
                      ...turn,
                      status: ok ? 'complete' : 'halted',
                      error: errText,
                    }
                  : turn,
              ),
            )
          }
          if (errText) {
            appendTrace({
              turnId: tid || 'sys',
              brainId: activeBrainRef.current,
              kind: 'halt',
              title: ev.interrupted ? 'Turn Aborted' : 'Turn Error',
              detail: errText,
            })
          }
          void Promise.all([refreshTree(), refreshSessions(), refreshCredits(), refreshRelaySettings()])
        }
      }
    }

    connect()
    return () => {
      disposed = true
      if (retryTimer) window.clearTimeout(retryTimer)
      wsRef.current?.close()
    }
  }, [appendTrace, refreshCredits, refreshRelaySettings, refreshSessions, refreshTree])

  useEffect(() => {
    void refreshAll().then(() => hydrateSessionHistory())
  }, [refreshAll, hydrateSessionHistory])

  const resetSession = useCallback(async () => {
    const res = await fetch('/api/session/reset', { method: 'POST' })
    const data = await res.json()
    if (data.ok) {
      setSessionId(data.sessionId)
      if (data.stats) setStats(data.stats)
      setTurns([])
      setTraces([])
      setRelayPhase('idle')
      setBrains((prev) => {
        const fresh = createInitialBrains()
        for (const k of ['cerberus-1', 'cerberus-2', 'cerberus-3'] as BrainId[]) {
          fresh[k].model = prev[k].model
          fresh[k].effort = prev[k].effort
          fresh[k].backend = prev[k].backend
        }
        return fresh
      })
      setActiveBusEdge(null)
      await refreshSessions()
    }
  }, [refreshSessions])

  const switchSession = useCallback(
    async (targetId: string) => {
      const res = await fetch('/api/session/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: targetId }),
      })
      const data = await res.json()
      if (data.ok) {
        setSessionId(data.sessionId)
        if (data.stats) setStats(data.stats)
        await Promise.all([hydrateSessionHistory(data.sessionId), refreshSessions()])
      }
    },
    [hydrateSessionHistory, refreshSessions],
  )

  const prewarmStandbys = useCallback(async () => {
    await fetch('/api/relay/prewarm', { method: 'POST' })
    window.setTimeout(() => void refreshRelaySettings(), 900)
  }, [refreshRelaySettings])

  const switchEngine = useCallback(
    async (nextEngine: EngineMode) => {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine: nextEngine }),
      })
      const data = await res.json()
      if (data.ok) {
        setEngine(data.engine)
        await Promise.all([refreshStatus(), refreshRelaySettings()])
      }
    },
    [refreshRelaySettings, refreshStatus],
  )

  const dispatchDirective = useCallback(
    async (rawText: string) => {
      const text = rawText.trim()
      if (!text) return

      // Handle built-in slash commands
      if (text.startsWith('/')) {
        const [cmd, arg] = text.split(/\s+/)
        const lower = (cmd || '').toLowerCase()
        if (lower === '/new' || lower === '/clear') {
          await resetSession()
          return
        }
        if (lower === '/prewarm') {
          await prewarmStandbys()
          return
        }
        if (lower === '/export') {
          window.location.href = '/api/workspace/export'
          return
        }
        if (lower === '/engine' && (arg === 'relay' || arg === 'claude-code' || arg === 'custom')) {
          await switchEngine(arg)
          return
        }
        if (lower === '/status') {
          await refreshAll()
          return
        }
      }

      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return

      // If not in relay mode, seed a turn optimistically since single engines don't emit relay_turn_start
      if (engineRef.current !== 'relay') {
        const tid = makeUid('turn').slice(0, 8)
        activeTurnIdRef.current = tid
        activeBrainRef.current = 'cerberus-1'
        setRunning(true)
        setBrains((prev) => ({
          ...prev,
          'cerberus-1': {
            ...prev['cerberus-1'],
            status: 'working',
            startedAt: Date.now(),
            elapsedMs: 0,
            activeAction: `Running (${engineRef.current})`,
          },
        }))
        setTurns((prev) => [
          {
            id: tid,
            timestamp: nowStamp(),
            directive: text,
            status: 'running',
            path: ['cerberus-1', 'output'],
            hopsUsed: 0,
            maxHops: 1,
            hops: [],
            outputBubbles: [],
            rawText: '',
            touchedFiles: [],
          },
          ...prev,
        ])
      }

      wsRef.current.send(JSON.stringify({ t: 'chat', text }))
    },
    [prewarmStandbys, refreshAll, resetSession, switchEngine],
  )

  const abortTurn = useCallback(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ t: 'abort' }))
    }
  }, [])

  const saveRelaySettings = useCallback(
    async (payload: Record<string, unknown>) => {
      const res = await fetch('/api/relay/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || 'Failed to save settings')
      await Promise.all([refreshStatus(), refreshRelaySettings(), refreshCredits()])
      return data
    },
    [refreshCredits, refreshRelaySettings, refreshStatus],
  )

  const selectWorkspace = useCallback(
    async (opts: { path?: string; reset?: boolean }) => {
      const res = await fetch('/api/workspace/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      })
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || 'Workspace switch failed')
      await Promise.all([refreshWorkspaceConfig(), refreshStatus(), refreshTree()])
      return data
    },
    [refreshStatus, refreshTree, refreshWorkspaceConfig],
  )

  const browseWorkspace = useCallback(async (dir?: string) => {
    const res = await fetch('/api/workspace/browse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dir ? { dir } : {}),
    })
    return (await res.json()) as {
      ok: boolean
      dir: string
      parent: string | null
      dirs: Array<{ name: string; path: string }>
      error?: string
    }
  }, [])

  const readFile = useCallback(async (filePath: string) => {
    const res = await fetch('/api/files/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: filePath, raw: true }),
    })
    return (await res.json()) as { output: string; isError?: boolean }
  }, [])

  const writeFile = useCallback(
    async (filePath: string, content: string) => {
      const res = await fetch('/api/files/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_path: filePath, content }),
      })
      const data = (await res.json()) as { output?: string; isError?: boolean; ok?: boolean; error?: string }
      await refreshTree()
      return data
    },
    [refreshTree],
  )

  const postFileWithProgress = useCallback(
    (
      url: string,
      file: File,
      onProgress?: (p: { phase: 'uploading' | 'processing'; loaded: number; total: number; pct: number }) => void,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', url, true)
        xhr.upload.onprogress = (ev) => {
          const total = ev.lengthComputable && ev.total > 0 ? ev.total : file.size || 1
          const loaded = Math.min(ev.loaded, total)
          const pct = Math.min(100, Math.round((loaded / total) * 100))
          onProgress?.({ phase: pct >= 100 ? 'processing' : 'uploading', loaded, total, pct })
        }
        xhr.upload.onload = () => {
          onProgress?.({ phase: 'processing', loaded: file.size, total: file.size || 1, pct: 100 })
        }
        xhr.onload = () => {
          let parsed: Record<string, unknown> = {}
          try {
            parsed = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>
          } catch {
            parsed = { ok: false, error: xhr.responseText?.slice(0, 200) || `HTTP ${xhr.status}` }
          }
          if (xhr.status < 200 || xhr.status >= 300) {
            resolve({
              ...parsed,
              ok: false,
              error: typeof parsed.error === 'string' && parsed.error ? parsed.error : `Upload failed (HTTP ${xhr.status})`,
            })
          } else {
            resolve(parsed)
          }
        }
        xhr.onerror = () => resolve({ ok: false, error: 'Network error during upload (connection closed or timed out).' })
        xhr.onabort = () => resolve({ ok: false, error: 'Upload aborted.' })
        xhr.send(file)
      }),
    [],
  )

  const uploadZip = useCallback(
    async (
      file: File,
      onProgress?: (p: { phase: 'uploading' | 'processing'; loaded: number; total: number; pct: number }) => void,
    ) => {
      const data = await postFileWithProgress('/api/workspace/upload-zip', file, onProgress)
      if (data.ok !== false) await refreshTree()
      return data
    },
    [postFileWithProgress, refreshTree],
  )

  const uploadFile = useCallback(
    async (
      file: File,
      onProgress?: (p: { phase: 'uploading' | 'processing'; loaded: number; total: number; pct: number }) => void,
    ) => {
      const data = await postFileWithProgress(
        `/api/workspace/upload-file?path=${encodeURIComponent(file.name)}`,
        file,
        onProgress,
      )
      if (data.ok !== false) await refreshTree()
      return data
    },
    [postFileWithProgress, refreshTree],
  )

  const uploadAttachment = useCallback(
    async (file: File): Promise<{ ok: boolean; path?: string; error?: string }> => {
      const safeName = file.name.replace(/[^a-zA-Z0-9._ -]/g, '_')
      const relPath = `.cerberus/uploads/${safeName}`
      const res = await fetch(`/api/workspace/upload-file?path=${encodeURIComponent(relPath)}`, {
        method: 'POST',
        body: file,
      })
      const data = (await res.json()) as { ok: boolean; path?: string; error?: string }
      await refreshTree()
      return { ok: Boolean(data.ok), path: data.path || relPath, error: data.error }
    },
    [refreshTree],
  )

  const runShellCommand = useCallback(
    async (command: string) => {
      const clean = command.trim()
      if (!clean) return
      appendTerminal('command', clean)
      try {
        const res = await fetch('/api/exec', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command: clean }),
        })
        const data = (await res.json()) as { output?: string; isError?: boolean; error?: string }
        appendTerminal(data.isError ? 'error' : 'output', data.output || data.error || '(no output)')
        await refreshTree()
      } catch (e) {
        appendTerminal('error', e instanceof Error ? e.message : String(e))
      }
    },
    [appendTerminal, refreshTree],
  )

  const claudeLogin = useCallback(async () => {
    const res = await fetch('/api/claude/login', { method: 'POST' })
    const data = await res.json()
    appendTrace({
      turnId: 'auth',
      brainId: 'cerberus-1',
      kind: 'status',
      title: 'Claude Login',
      detail: data.message || 'Started Claude login flow.',
    })
    return data
  }, [appendTrace])

  const activeWorkingBrain = useMemo<BrainId | null>(() => {
    for (const k of ['cerberus-1', 'cerberus-2', 'cerberus-3'] as BrainId[]) {
      if (brains[k].status === 'working') return k
    }
    return null
  }, [brains])

  const flatFiles = useMemo(() => flattenTreeFiles(tree), [tree])

  const deleteSession = useCallback(
    async (id: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch(`/api/sessions?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
        const data = await res.json()
        if (!data.ok) return { ok: false, error: data.error || 'Delete failed' }
        if (Array.isArray(data.sessions)) setSessions(data.sessions)
        if (data.switched && typeof data.activeSessionId === 'string') {
          setSessionId(data.activeSessionId)
          if (data.stats) setStats(data.stats as SessionStats)
          await refreshStatus()
        }
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    },
    [refreshStatus],
  )

  return {
    wsConnected,
    sessionId,
    engine,
    running,
    pod,
    claudeAuth,
    skillsCount,
    mcpServers,
    engineConnectors,
    bootState,
    preloadChecks,
    preloadReady,
    recheckBoot,
    stats,
    credits,
    relaySettings,
    workspaceConfig,
    tree,
    flatFiles,
    reports,
    treeStats,
    sessions,
    brains,
    relayPhase,
    activeWorkingBrain,
    activeBusEdge,
    turns,
    traces,
    guardStats,
    terminalLines,
    dispatchDirective,
    abortTurn,
    resetSession,
    switchSession,
    deleteSession,
    switchEngine,
    prewarmStandbys,
    saveRelaySettings,
    selectWorkspace,
    browseWorkspace,
    readFile,
    writeFile,
    uploadZip,
    uploadFile,
    uploadAttachment,
    runShellCommand,
    claudeLogin,
    refreshAll,
    refreshTree,
    loadTreeSubdir,
    refreshReports,
    refreshRelaySettings,
    refreshWorkspaceConfig,
  }
}
