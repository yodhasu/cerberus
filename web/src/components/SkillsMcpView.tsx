import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  Package,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  Wrench,
} from 'lucide-react'
import {
  BackendTier,
  ClaudePluginInfo,
  EngineConnectorSummary,
  McpServerSummary,
  PodSkillInfo,
} from '../types/cerberus'
import { SplitPane } from './SplitPane'

interface SkillsMcpViewProps {
  liveServers?: McpServerSummary[]
  liveConnectors?: EngineConnectorSummary[]
}

function tierShort(t: BackendTier): string {
  return t === 'tier1' ? 'C-1' : t === 'tier2' ? 'C-2' : 'C-3'
}

export function SkillsMcpView({ liveServers, liveConnectors }: SkillsMcpViewProps) {
  const [tab, setTab] = useState<'skills' | 'plugins' | 'mcp'>('skills')
  const [skills, setSkills] = useState<PodSkillInfo[]>([])
  const [plugins, setPlugins] = useState<ClaudePluginInfo[]>([])
  const [selectedSkill, setSelectedSkill] = useState<PodSkillInfo | null>(null)
  const [loadingSkillContent, setLoadingSkillContent] = useState(false)
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>(liveServers ?? [])
  const [engineConnectors, setEngineConnectors] = useState<EngineConnectorSummary[]>(liveConnectors ?? [])
  const [mcpConfigPath, setMcpConfigPath] = useState('')
  const [mcpMsg, setMcpMsg] = useState<string | null>(null)
  const [connectingNames, setConnectingNames] = useState<Set<string>>(() => new Set())
  const [connectingAll, setConnectingAll] = useState(false)

  // Add MCP server form
  const [newName, setNewName] = useState('')
  const [newType, setNewType] = useState<'http' | 'sse' | 'stdio'>('http')
  const [newTarget, setNewTarget] = useState('')
  const [newArgs, setNewArgs] = useState('')

  // Keep synced with live WebSocket MCP status updates from harness
  useEffect(() => {
    if (liveServers) setMcpServers(liveServers)
  }, [liveServers])

  useEffect(() => {
    if (liveConnectors) setEngineConnectors(liveConnectors)
  }, [liveConnectors])

  const selectSkill = async (skill: PodSkillInfo) => {
    setSelectedSkill(skill)
    if (skill.content) return
    setLoadingSkillContent(true)
    try {
      const qs = new URLSearchParams({ name: skill.name, path: skill.path })
      const res = await fetch(`/api/skills/content?${qs.toString()}`).then((r) => r.json())
      if (res.ok && res.skill) {
        const full = res.skill as PodSkillInfo
        setSkills((prev) => prev.map((s) => (s.path === full.path && s.name === full.name ? full : s)))
        setSelectedSkill(full)
      }
    } catch {
      // ignore
    } finally {
      setLoadingSkillContent(false)
    }
  }

  const loadAll = async () => {
    try {
      const [skRes, plRes, mcpRes] = await Promise.all([
        fetch('/api/skills?metaOnly=1').then((r) => r.json()),
        fetch('/api/plugins').then((r) => r.json()).catch(() => ({ ok: false })),
        fetch('/api/mcp').then((r) => r.json()),
      ])
      if (skRes.ok) {
        const list = (skRes.skills || []) as PodSkillInfo[]
        setSkills(list)
        if (!selectedSkill && list.length > 0) void selectSkill(list[0]!)
      }
      if (plRes.ok) {
        setPlugins((plRes.plugins || []) as ClaudePluginInfo[])
      }
      if (mcpRes.ok) {
        setMcpServers(mcpRes.servers || [])
        setEngineConnectors(mcpRes.engineConnectors || [])
        setMcpConfigPath(mcpRes.configPath || '')
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    void loadAll()
  }, [])

  const setBusyName = (key: string, busy: boolean) => {
    setConnectingNames((prev) => {
      const next = new Set(prev)
      if (busy) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const handleAddMcp = async () => {
    if (!newName.trim() || !newTarget.trim()) return
    const config =
      newType === 'stdio'
        ? { type: 'stdio', command: newTarget.trim(), args: newArgs.trim() ? newArgs.trim().split(/\s+/) : [] }
        : { type: newType, url: newTarget.trim() }
    const res = await fetch('/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName.trim(), config }),
    })
    const data = await res.json()
    if (data.ok) {
      setMcpServers(data.servers || [])
      if (Array.isArray(data.engineConnectors)) setEngineConnectors(data.engineConnectors)
      setNewName('')
      setNewTarget('')
      setNewArgs('')
      setMcpMsg('MCP server saved.')
    }
  }

  const handleConnect = async (name: string) => {
    const key = `shared:${name}`
    setBusyName(key, true)
    setMcpMsg(`Connecting to ${name}...`)
    try {
      const res = await fetch('/api/mcp/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      const data = await res.json()
      if (Array.isArray(data.servers)) setMcpServers(data.servers)
      if (Array.isArray(data.engineConnectors)) setEngineConnectors(data.engineConnectors)
      setMcpMsg(data.ok ? `Connected to ${name}.` : `${name}: ${data.error || 'Connection failed'}`)
    } catch (e) {
      setMcpMsg(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusyName(key, false)
    }
  }

  const handleConnectConnector = async (name: string) => {
    const key = `conn:${name}`
    setBusyName(key, true)
    setMcpMsg(`Connecting Claude connector ${name}...`)
    try {
      const res = await fetch('/api/mcp/connect-connector', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      const data = await res.json()
      if (Array.isArray(data.servers)) setMcpServers(data.servers)
      if (Array.isArray(data.engineConnectors)) setEngineConnectors(data.engineConnectors)
      setMcpMsg(data.ok ? `Connected to ${name}.` : `${name}: ${data.error || `Status: ${data.status || 'failed'}`}`)
    } catch (e) {
      setMcpMsg(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusyName(key, false)
    }
  }

  const handleConnectAll = async () => {
    setConnectingAll(true)
    setMcpMsg('Connecting all configured MCP servers & probing engine connectors...')
    try {
      const res = await fetch('/api/mcp/connect-all', { method: 'POST' })
      const data = await res.json()
      if (Array.isArray(data.servers)) setMcpServers(data.servers)
      if (Array.isArray(data.engineConnectors)) setEngineConnectors(data.engineConnectors)
      setMcpMsg('Finished connecting all MCP servers.')
    } catch (e) {
      setMcpMsg(`Connect all failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setConnectingAll(false)
    }
  }

  const handleRemove = async (name: string) => {
    const res = await fetch(`/api/mcp?name=${encodeURIComponent(name)}`, { method: 'DELETE' })
    const data = await res.json()
    if (data.ok) setMcpServers(data.servers || [])
  }

  const allStatuses = [
    ...mcpServers.map((s) => s.status),
    ...engineConnectors.map((c) => c.status),
  ]
  const connectedCount = allStatuses.filter((s) => s === 'connected').length
  const connectingCount = allStatuses.filter((s) => s === 'connecting').length + connectingNames.size
  const needsAuthCount = allStatuses.filter((s) => s === 'needs-auth').length
  const failedCount = allStatuses.filter((s) => s === 'failed').length
  const totalMcpCount = mcpServers.length + engineConnectors.length

  const renderStatusPill = (status: string, toolCount?: number, isBusy?: boolean) => {
    if (isBusy || status === 'connecting') {
      return (
        <span className="text-[10px] px-1.5 py-0.5 border border-[#5CE1FF]/70 bg-[#061F2E] text-[#7CE8FF] inline-flex items-center gap-1">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span>CONNECTING...</span>
        </span>
      )
    }
    if (status === 'connected') {
      return (
        <span className="text-[10px] px-1.5 py-0.5 border border-[#22E58B]/70 bg-[#051F13] text-[#52F5A8] inline-flex items-center gap-1">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>CONNECTED{typeof toolCount === 'number' && toolCount > 0 ? ` · ${toolCount} tools` : ''}</span>
        </span>
      )
    }
    if (status === 'needs-auth') {
      return (
        <span className="text-[10px] px-1.5 py-0.5 border border-[#FF9E4F]/80 bg-[#241305] text-[#FFB36B] inline-flex items-center gap-1 font-bold">
          <KeyRound className="w-3 h-3 shrink-0" />
          <span>NEEDS AUTH</span>
        </span>
      )
    }
    if (status === 'failed') {
      return (
        <span className="text-[10px] px-1.5 py-0.5 border border-[#FF3B3B] bg-[#240707] text-[#FF6B6B] inline-flex items-center gap-1 font-bold">
          <AlertTriangle className="w-3 h-3 shrink-0" />
          <span>FAILED</span>
        </span>
      )
    }
    return (
      <span className="text-[10px] px-1.5 py-0.5 border border-[#263040] text-[#8E98A8] inline-flex items-center gap-1">
        <span>{status.toUpperCase()}</span>
      </span>
    )
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#050505]">
      <div className="px-3 py-2 border-b border-[#1E2633] bg-[#0D1016] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTab('skills')}
            className={`px-3 py-1 text-xs font-mono-tabular border cursor-pointer ${
              tab === 'skills'
                ? 'border-[#FF7A1A] bg-[#1D0F05] text-[#FF9E4F] font-bold'
                : 'border-[#263040] bg-[#07090C] text-[#98A3B3]'
            }`}
          >
            SKILLS ({skills.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('plugins')}
            className={`px-3 py-1 text-xs font-mono-tabular border cursor-pointer ${
              tab === 'plugins'
                ? 'border-[#FF7A1A] bg-[#1D0F05] text-[#FF9E4F] font-bold'
                : 'border-[#263040] bg-[#07090C] text-[#98A3B3]'
            }`}
          >
            PLUGINS ({plugins.filter((p) => p.enabled).length}/{plugins.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('mcp')}
            className={`px-3 py-1 text-xs font-mono-tabular border flex items-center gap-1.5 cursor-pointer ${
              tab === 'mcp'
                ? 'border-[#FF7A1A] bg-[#1D0F05] text-[#FF9E4F] font-bold'
                : 'border-[#263040] bg-[#07090C] text-[#98A3B3]'
            }`}
          >
            <span>MCP &amp; CONNECTORS ({totalMcpCount})</span>
            {connectingCount > 0 && <Loader2 className="w-3 h-3 text-[#5CE1FF] animate-spin" />}
            {failedCount > 0 && (
              <span className="px-1 bg-[#FF3B3B] text-[#000000] text-[9.5px] font-bold">{failedCount}!</span>
            )}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {tab === 'mcp' && (
            <button
              type="button"
              disabled={connectingAll}
              onClick={() => void handleConnectAll()}
              className="px-2.5 py-1 text-xs font-mono-tabular border border-[#38BDF8]/60 bg-[#061F2E] text-[#7CE8FF] hover:bg-[#0B2E45] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              {connectingAll ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plug className="w-3 h-3" />}
              <span>{connectingAll ? 'Connecting...' : 'Connect All'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-2.5 py-1 text-xs font-mono-tabular border border-[#263040] text-[#98A3B3] hover:text-[#E6EAF0] flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {tab === 'skills' ? (
        <SplitPane
          storageKey="cerberus:split:skills"
          defaultLeftPx={260}
          minLeftPx={170}
          maxLeftPx={520}
          leftClassName="bg-[#0A0D12]"
          left={
            <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#151B24]">
              {skills.length === 0 ? (
                <div className="p-4 text-xs font-mono-tabular text-[#677284]">
                  No skills found in `/workspace/**/.claude/skills`, installed plugins, or `~/.claude/skills`.
                </div>
              ) : (
                skills.map((s) => (
                  <button
                    key={`${s.scope}-${s.name}`}
                    type="button"
                    onClick={() => void selectSkill(s)}
                    className={`w-full px-3 py-2.5 text-left cursor-pointer ${
                      selectedSkill?.name === s.name
                        ? 'bg-[#1D0F05] border-l-2 border-[#FF7A1A]'
                        : 'hover:bg-[#10141C]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-mono-tabular">
                      <span className="text-[#E6EAF0] font-bold truncate">{s.name}</span>
                      <span
                        className={`text-[9.5px] px-1.5 py-0.5 border shrink-0 ${
                          s.scope === 'plugin'
                            ? 'border-[#FF7A1A]/60 text-[#FF9E4F]'
                            : s.scope === 'global'
                              ? 'border-[#38BDF8]/50 text-[#7CE8FF]'
                              : 'border-[#22E58B]/50 text-[#52F5A8]'
                        }`}
                      >
                        {(s.scope || 'workspace').toUpperCase()}
                      </span>
                    </div>
                    <div className="text-[10.5px] text-[#8E98A8] truncate mt-0.5">{s.description}</div>
                  </button>
                ))
              )}
            </div>
          }
          right={
            <div className="flex-1 min-h-0 overflow-y-auto p-4 bg-[#050505]">
              {selectedSkill ? (
                <div className="space-y-3">
                  <div className="pb-2 border-b border-[#1E2633]">
                    <div className="font-display text-sm font-bold text-[#FF9E4F]">{selectedSkill.name}</div>
                    <div className="text-[11px] font-mono-tabular text-[#677284] mt-0.5">{selectedSkill.path}</div>
                  </div>
                  {loadingSkillContent ? (
                    <div className="text-xs font-mono-tabular text-[#8E98A8]">Loading SKILL.md...</div>
                  ) : (
                    <pre className="font-mono-tabular text-xs text-[#D4DCE6] whitespace-pre-wrap break-words leading-relaxed">
                      {selectedSkill.content}
                    </pre>
                  )}
                </div>
              ) : (
                <div className="text-xs font-mono-tabular text-[#677284]">Select a skill to inspect its SKILL.md.</div>
              )}
            </div>
          }
        />
      ) : tab === 'plugins' ? (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border border-[#1E2633] bg-[#0A0D12] text-[11px] font-mono-tabular">
            <span className="text-[#52F5A8] flex items-center gap-1.5">
              <Package className="w-3.5 h-3.5" />
              <span>
                {plugins.filter((p) => p.enabled).length} enabled / {plugins.length} installed Claude Code plugins
              </span>
            </span>
            <span className="text-[#8E98A8]">
              Native in Claude SDK · skills, commands &amp; `.mcp.json` relayed to all non-Claude brains
            </span>
          </div>

          {plugins.length === 0 ? (
            <div className="p-4 border border-[#1E2633] bg-[#0A0D12] text-xs font-mono-tabular text-[#677284]">
              No Claude Code plugins found in `~/.claude/plugins/installed_plugins.json` or `CLAUDE_CODE_PLUGIN_DIRS`.
            </div>
          ) : (
            plugins.map((p) => (
              <div
                key={`${p.id}-${p.installPath}`}
                className={`p-3 border bg-[#0A0D12] space-y-1.5 ${
                  p.enabled ? 'border-[#22E58B]/40' : 'border-[#263040] opacity-70'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono-tabular text-xs">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-[#E6EAF0]">{p.name}</span>
                    {p.version && (
                      <span className="text-[10px] px-1.5 py-0.5 border border-[#263040] text-[#98A3B3]">
                        v{p.version}
                      </span>
                    )}
                    <span
                      className={`text-[9.5px] px-1.5 py-0.5 border ${
                        p.enabled
                          ? 'border-[#22E58B]/60 bg-[#051F13] text-[#52F5A8]'
                          : 'border-[#263040] text-[#8E98A8]'
                      }`}
                    >
                      {p.enabled ? 'ENABLED' : 'DISABLED'}
                    </span>
                    <span className="text-[9.5px] px-1.5 py-0.5 border border-[#38BDF8]/45 text-[#7CE8FF] uppercase">
                      {p.scope}
                    </span>
                    {p.capabilities.map((cap) => (
                      <span
                        key={cap}
                        className="text-[9.5px] px-1.5 py-0.5 border border-[#FF7A1A]/55 bg-[#1D0F05] text-[#FF9E4F] uppercase"
                      >
                        {cap}
                      </span>
                    ))}
                  </div>
                  <span className="text-[10px] text-[#677284]">{p.id}</span>
                </div>
                {p.description && <div className="text-[11px] text-[#B8C2D0]">{p.description}</div>}
                <div className="text-[10.5px] font-mono-tabular text-[#677284] truncate">{p.installPath}</div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {/* Live Health Summary Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border border-[#1E2633] bg-[#0A0D12] text-[11px] font-mono-tabular">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[#52F5A8] flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{connectedCount} Connected</span>
              </span>
              {connectingCount > 0 && (
                <span className="text-[#7CE8FF] flex items-center gap-1">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{connectingCount} Connecting</span>
                </span>
              )}
              {needsAuthCount > 0 && (
                <span className="text-[#FFB36B] flex items-center gap-1">
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>{needsAuthCount} Needs Auth</span>
                </span>
              )}
              {failedCount > 0 && (
                <span className="text-[#FF6B6B] font-bold flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>{failedCount} Failed</span>
                </span>
              )}
            </div>
            <span className="text-[#677284] truncate">
              Config: <span className="text-[#98A3B3]">{mcpConfigPath || 'data/harness/mcp.json'}</span>
            </span>
          </div>

          {mcpMsg && (
            <div className="px-3 py-1.5 border border-[#38BDF8]/50 bg-[#061926] text-xs font-mono-tabular text-[#7CE8FF]">
              {mcpMsg}
            </div>
          )}

          {/* Add MCP Server Form */}
          <div className="p-3 border border-[#263040] bg-[#0A0D12] space-y-2">
            <div className="font-display text-xs font-bold tracking-wider text-[#FF7A1A]">
              ADD / OVERRIDE SHARED MCP SERVER (ALL BRAINS)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs font-mono-tabular">
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Server name"
                className="px-2 py-1.5 bg-[#050505] border border-[#263040] text-[#E6EAF0]"
              />
              <select
                value={newType}
                onChange={(e) => setNewType(e.target.value as 'http' | 'sse' | 'stdio')}
                className="px-2 py-1.5 bg-[#050505] border border-[#263040] text-[#E6EAF0]"
              >
                <option value="http">HTTP (Streamable)</option>
                <option value="sse">SSE</option>
                <option value="stdio">stdio (CLI)</option>
              </select>
              <input
                value={newTarget}
                onChange={(e) => setNewTarget(e.target.value)}
                placeholder={newType === 'stdio' ? 'command (e.g. npx)' : 'https://...'}
                className="px-2 py-1.5 bg-[#050505] border border-[#263040] text-[#E6EAF0]"
              />
              <button
                type="button"
                onClick={() => void handleAddMcp()}
                className="px-3 py-1.5 bg-[#FF7A1A] text-[#000000] font-display font-bold flex items-center justify-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>SAVE SERVER</span>
              </button>
            </div>
            {newType === 'stdio' && (
              <input
                value={newArgs}
                onChange={(e) => setNewArgs(e.target.value)}
                placeholder="Space-separated args (e.g. -y @modelcontextprotocol/server-filesystem /path)"
                className="w-full px-2 py-1.5 bg-[#050505] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0]"
              />
            )}
          </div>

          {/* Section 1: Shared MCP Servers (ALL 3 Brains) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-mono-tabular">
              <span className="font-display text-xs font-bold tracking-[0.12em] text-[#E6EAF0]">
                SHARED MCP SERVERS ({mcpServers.length})
              </span>
              <span className="text-[#52F5A8]">AVAILABLE TO ALL BRAINS (C-1 · C-2 · C-3)</span>
            </div>

            {mcpServers.length === 0 ? (
              <div className="p-4 border border-[#1E2633] text-xs font-mono-tabular text-[#677284]">
                No shared MCP servers configured yet. Add one above or configure in ~/.claude.json.
              </div>
            ) : (
              mcpServers.map((s) => {
                const isBusy = connectingNames.has(`shared:${s.name}`) || s.status === 'connecting'
                const borderAccent =
                  s.status === 'failed'
                    ? 'border-[#FF3B3B]/70 border-l-2 border-l-[#FF3B3B]'
                    : s.status === 'needs-auth'
                      ? 'border-[#FF9E4F]/60 border-l-2 border-l-[#FF9E4F]'
                      : s.status === 'connected'
                        ? 'border-[#22E58B]/40'
                        : 'border-[#263040]'

                return (
                  <div key={s.name} className={`p-3 border bg-[#0A0D12] space-y-2 ${borderAccent}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-mono-tabular text-xs flex-wrap">
                        <span className="font-bold text-[#E6EAF0]">{s.name}</span>
                        <span className="text-[9.5px] px-1.5 py-0.5 border border-[#22E58B]/45 bg-[#051F13] text-[#52F5A8]">
                          ALL BRAINS
                        </span>
                        {s.source && (
                          <span
                            className={`text-[9.5px] px-1.5 py-0.5 border ${
                              s.source === 'claude-user'
                                ? 'border-[#38BDF8]/50 text-[#7CE8FF]'
                                : s.source === 'workspace'
                                  ? 'border-[#22E58B]/50 text-[#52F5A8]'
                                  : 'border-[#FF7A1A]/60 text-[#FF9E4F]'
                            }`}
                          >
                            {s.source === 'claude-user' ? 'CLAUDE CFG' : s.source.toUpperCase()}
                          </span>
                        )}
                        <span className="text-[10px] px-1.5 py-0.5 border border-[#263040] text-[#98A3B3]">
                          {s.type.toUpperCase()}
                        </span>
                        {renderStatusPill(s.status, s.toolCount, isBusy)}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleConnect(s.name)}
                          className="px-2.5 py-1 text-[11px] font-mono-tabular border border-[#38BDF8]/60 bg-[#061F2E] text-[#7CE8FF] hover:bg-[#0B2E45] disabled:opacity-60 flex items-center gap-1.5 cursor-pointer"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Plug className="w-3 h-3" />
                          )}
                          <span>{isBusy ? 'Connecting...' : s.status === 'failed' || s.status === 'needs-auth' ? 'Retry' : 'Connect'}</span>
                        </button>
                        {s.source === 'cerberus' && (
                          <button
                            type="button"
                            onClick={() => void handleRemove(s.name)}
                            title="Remove server from data/harness/mcp.json"
                            className="p-1 border border-[#263040] text-[#8E98A8] hover:text-[#FF6B6B] cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="text-[11px] font-mono-tabular text-[#677284] truncate">{s.target}</div>
                    {s.error && (
                      <div className="px-2.5 py-1.5 border border-[#FF3B3B]/45 bg-[#1C0606] text-[11px] font-mono-tabular text-[#FF8A8A] flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-[#FF3B3B] shrink-0 mt-0.5" />
                        <span className="break-words">{s.error}</span>
                      </div>
                    )}
                    {s.tools.length > 0 && (
                      <div className="pt-1.5 border-t border-[#1A212C] flex flex-wrap gap-1.5">
                        {s.tools.map((t) => (
                          <span
                            key={t.name}
                            title={t.description}
                            className="px-1.5 py-0.5 bg-[#050505] border border-[#1E2633] text-[10.5px] font-mono-tabular text-[#B8C2D0] flex items-center gap-1"
                          >
                            <Wrench className="w-2.5 h-2.5 text-[#FF7A1A]" />
                            {t.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>

          {/* Section 2: Engine-Exclusive Connectors (e.g. claude.ai Google Docs/Drive/Sheets, Notion, Figma) */}
          <div className="space-y-2 pt-2 border-t border-[#1E2633]">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-tabular">
              <span className="font-display text-xs font-bold tracking-[0.12em] text-[#FF9E4F]">
                ENGINE-EXCLUSIVE CONNECTORS ({engineConnectors.length})
              </span>
              <span className="text-[#8E98A8]">
                Other brains auto-delegate via handover when CONNECTED
              </span>
            </div>

            {engineConnectors.length === 0 ? (
              <div className="p-3 border border-[#1E2633] bg-[#0A0D12] text-xs font-mono-tabular text-[#677284]">
                No engine-exclusive connectors detected yet (probed automatically when Claude standbys warm up).
              </div>
            ) : (
              engineConnectors.map((c) => {
                const isBusy = connectingNames.has(`conn:${c.name}`) || c.status === 'connecting'
                const borderAccent =
                  c.status === 'failed'
                    ? 'border-[#FF3B3B]/70 border-l-2 border-l-[#FF3B3B]'
                    : c.status === 'needs-auth'
                      ? 'border-[#FF9E4F]/70 border-l-2 border-l-[#FF9E4F]'
                      : c.status === 'connected'
                        ? 'border-[#22E58B]/40'
                        : 'border-[#263040]'

                return (
                  <div key={c.name} className={`p-3 border bg-[#0A0D12] space-y-2 ${borderAccent}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-mono-tabular text-xs flex-wrap">
                        <span className="font-bold text-[#E6EAF0]">{c.name}</span>
                        <span className="text-[9.5px] px-1.5 py-0.5 border border-[#FF7A1A]/60 bg-[#1D0F05] text-[#FFB36B] font-bold">
                          {c.tiers.map(tierShort).join(' · ')} ONLY
                        </span>
                        <span className="text-[9.5px] px-1.5 py-0.5 border border-[#38BDF8]/45 text-[#7CE8FF] uppercase">
                          {c.source}
                        </span>
                        {renderStatusPill(c.status, c.toolCount, isBusy)}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {c.authUrl && c.status === 'needs-auth' && (
                          <a
                            href={c.authUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="px-2.5 py-1 text-[11px] font-mono-tabular border border-[#FF9E4F]/75 bg-[#241305] text-[#FFB36B] hover:bg-[#331B07] flex items-center gap-1"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Authorize</span>
                          </a>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleConnectConnector(c.name)}
                          className="px-2.5 py-1 text-[11px] font-mono-tabular border border-[#38BDF8]/60 bg-[#061F2E] text-[#7CE8FF] hover:bg-[#0B2E45] disabled:opacity-60 flex items-center gap-1.5 cursor-pointer"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Plug className="w-3 h-3" />
                          )}
                          <span>{isBusy ? 'Connecting...' : c.status === 'needs-auth' || c.status === 'failed' ? 'Retry' : 'Reconnect'}</span>
                        </button>
                      </div>
                    </div>

                    {c.status === 'needs-auth' && !c.error && (
                      <div className="text-[11px] font-mono-tabular text-[#D9A773]">
                        Authorization required in Claude connectors (or interactive `claude` → `/mcp`). Click Authorize, then Retry.
                      </div>
                    )}
                    {c.error && (
                      <div className="px-2.5 py-1.5 border border-[#FF3B3B]/45 bg-[#1C0606] text-[11px] font-mono-tabular text-[#FF8A8A] flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-[#FF3B3B] shrink-0 mt-0.5" />
                        <span className="break-words">{c.error}</span>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}
