import { useCallback, useEffect, useState } from 'react'
import { ArrowUp, Database, Flame, Folder, FolderOpen, RefreshCw, RotateCcw, Save, Zap } from 'lucide-react'
import {
  EngineMode,
  ProviderKind,
  RelaySettingsData,
  RelayUnitId,
  WorkspaceConfigData,
} from '../types/cerberus'

interface SettingsViewProps {
  relaySettings: RelaySettingsData | null
  workspaceConfig: WorkspaceConfigData | null
  onSaveSettings: (payload: Record<string, unknown>) => Promise<unknown>
  onPrewarm: () => Promise<void>
  onSelectWorkspace: (opts: { path?: string; reset?: boolean }) => Promise<unknown>
  onBrowseWorkspace: (dir?: string) => Promise<{
    ok: boolean
    dir: string
    parent: string | null
    dirs: Array<{ name: string; path: string }>
    error?: string
  }>
}

type DraftUnit = {
  backend: 'claude-sdk' | 'provider-api'
  provider: ProviderKind
  model: string
  reasoningEffort: string
  baseUrl: string
  maxSteps: number
  apiKey: string
  clearApiKey: boolean
  customPolicy: string
  customCapabilities: string
}

type DraftEmbedding = {
  enabled: boolean
  provider: 'gemini' | 'openai-compatible'
  model: string
  dimensions: 768 | 1536 | 3072
  baseUrl: string
  apiKey: string
  clearApiKey: boolean
}

type DetectedModelRow = {
  id: string
  displayName: string
  description?: string
}

type ModelDetectState = {
  loading: boolean
  source: 'live' | 'catalog' | 'idle'
  models: DetectedModelRow[]
  error?: string
}

type DetectKey = RelayUnitId | 'embedding'

const CUSTOM_SENTINEL = '__custom__'

const UNIT_META: Array<{ id: RelayUnitId; title: string; allowClaude: boolean; hasPolicy: boolean }> = [
  { id: 'tier1', title: 'HEAD 1 · CERBERUS-1 (Triage & Simple Ops)', allowClaude: true, hasPolicy: true },
  { id: 'tier2', title: 'HEAD 2 · CERBERUS-2 (Workhorse Execution)', allowClaude: true, hasPolicy: true },
  { id: 'tier3', title: 'HEAD 3 · CERBERUS-3 (Deep RCA & Analytics)', allowClaude: true, hasPolicy: true },
  { id: 'output', title: 'OUTPUT UNIT (Persona Voice Renderer)', allowClaude: false, hasPolicy: false },
]

const EMPTY_DETECT: ModelDetectState = { loading: false, source: 'idle', models: [] }

export function SettingsView({
  relaySettings,
  workspaceConfig,
  onSaveSettings,
  onPrewarm,
  onSelectWorkspace,
  onBrowseWorkspace,
}: SettingsViewProps) {
  const [engine, setEngine] = useState<EngineMode>('relay')
  const [maxHandovers, setMaxHandovers] = useState(0)
  const [prewarm, setPrewarm] = useState(true)
  const [persona, setPersona] = useState('')
  const [units, setUnits] = useState<Record<RelayUnitId, DraftUnit>>({
    tier1: { backend: 'claude-sdk', provider: 'anthropic', model: 'haiku', reasoningEffort: 'medium', baseUrl: '', maxSteps: 12, apiKey: '', clearApiKey: false, customPolicy: '', customCapabilities: '' },
    tier2: { backend: 'provider-api', provider: 'openai-chat', model: 'deepseek-flash', reasoningEffort: 'medium', baseUrl: 'https://api.deepseek.com/v1', maxSteps: 20, apiKey: '', clearApiKey: false, customPolicy: '', customCapabilities: '' },
    tier3: { backend: 'claude-sdk', provider: 'anthropic', model: 'opus', reasoningEffort: 'high', baseUrl: '', maxSteps: 25, apiKey: '', clearApiKey: false, customPolicy: '', customCapabilities: '' },
    output: { backend: 'provider-api', provider: 'openai-responses', model: 'gpt-6-luna', reasoningEffort: 'low', baseUrl: 'https://api.openai.com/v1', maxSteps: 1, apiKey: '', clearApiKey: false, customPolicy: '', customCapabilities: '' },
  })
  const [embedding, setEmbedding] = useState<DraftEmbedding>({
    enabled: true,
    provider: 'gemini',
    model: 'gemini-embedding-2',
    dimensions: 1536,
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: '',
    clearApiKey: false,
  })
  const [detected, setDetected] = useState<Record<DetectKey, ModelDetectState>>({
    tier1: EMPTY_DETECT,
    tier2: EMPTY_DETECT,
    tier3: EMPTY_DETECT,
    output: EMPTY_DETECT,
    embedding: EMPTY_DETECT,
  })
  const [customModelMode, setCustomModelMode] = useState<Record<DetectKey, boolean>>({
    tier1: false,
    tier2: false,
    tier3: false,
    output: false,
    embedding: false,
  })
  const [embTest, setEmbTest] = useState<{ running: boolean; ok?: boolean; text?: string }>({ running: false })
  const [statusMsg, setStatusMsg] = useState('Synced')
  const [statusTone, setStatusTone] = useState<'ok' | 'warn' | 'err'>('ok')

  // Local workspace picker state
  const [wsPathInput, setWsPathInput] = useState('')
  const [browseOpen, setBrowseOpen] = useState(false)
  const [browseDir, setBrowseDir] = useState('')
  const [browseParent, setBrowseParent] = useState<string | null>(null)
  const [browseDirs, setBrowseDirs] = useState<Array<{ name: string; path: string }>>([])
  const [browseErr, setBrowseErr] = useState('')

  const detectModelsFor = useCallback(
    async (
      key: DetectKey,
      opts: {
        backend: 'claude-sdk' | 'provider-api'
        provider?: ProviderKind | 'openai-compatible'
        baseUrl?: string
        apiKey?: string
        kind?: 'chat' | 'embedding'
        refresh?: boolean
      },
    ) => {
      setDetected((prev) => ({
        ...prev,
        [key]: { ...prev[key], loading: true, error: undefined },
      }))
      try {
        const res = await fetch('/api/models/detect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            unitId: key,
            backend: opts.backend,
            provider: opts.provider,
            baseUrl: opts.baseUrl,
            ...(opts.apiKey?.trim() ? { apiKey: opts.apiKey.trim() } : {}),
            kind: opts.kind ?? (key === 'embedding' ? 'embedding' : 'chat'),
            refresh: opts.refresh === true,
          }),
        })
        const data = (await res.json()) as {
          ok?: boolean
          source?: 'live' | 'catalog'
          models?: DetectedModelRow[]
          error?: string
        }
        setDetected((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            source: data.source ?? 'catalog',
            models: Array.isArray(data.models) ? data.models : [],
            error: data.ok ? undefined : data.error,
          },
        }))
      } catch (e) {
        setDetected((prev) => ({
          ...prev,
          [key]: {
            ...prev[key],
            loading: false,
            source: 'catalog',
            error: e instanceof Error ? e.message : 'Model detect failed',
          },
        }))
      }
    },
    [],
  )

  useEffect(() => {
    if (!relaySettings) return
    setEngine(relaySettings.engine)
    setMaxHandovers(relaySettings.maxHandoversPerTurn)
    setPrewarm(relaySettings.prewarmClaudePool)
    setPersona(relaySettings.persona)
    const nextUnits: Record<RelayUnitId, DraftUnit> = {
      tier1: {
        backend: relaySettings.units.tier1.backend,
        provider: relaySettings.units.tier1.provider,
        model: relaySettings.units.tier1.model,
        reasoningEffort: relaySettings.units.tier1.reasoningEffort,
        baseUrl: relaySettings.units.tier1.baseUrl,
        maxSteps: relaySettings.units.tier1.maxSteps,
        apiKey: '',
        clearApiKey: false,
        customPolicy: relaySettings.units.tier1.customPolicy,
        customCapabilities: relaySettings.units.tier1.customCapabilities ?? '',
      },
      tier2: {
        backend: relaySettings.units.tier2.backend,
        provider: relaySettings.units.tier2.provider,
        model: relaySettings.units.tier2.model,
        reasoningEffort: relaySettings.units.tier2.reasoningEffort,
        baseUrl: relaySettings.units.tier2.baseUrl,
        maxSteps: relaySettings.units.tier2.maxSteps,
        apiKey: '',
        clearApiKey: false,
        customPolicy: relaySettings.units.tier2.customPolicy,
        customCapabilities: relaySettings.units.tier2.customCapabilities ?? '',
      },
      tier3: {
        backend: relaySettings.units.tier3.backend,
        provider: relaySettings.units.tier3.provider,
        model: relaySettings.units.tier3.model,
        reasoningEffort: relaySettings.units.tier3.reasoningEffort,
        baseUrl: relaySettings.units.tier3.baseUrl,
        maxSteps: relaySettings.units.tier3.maxSteps,
        apiKey: '',
        clearApiKey: false,
        customPolicy: relaySettings.units.tier3.customPolicy,
        customCapabilities: relaySettings.units.tier3.customCapabilities ?? '',
      },
      output: {
        backend: relaySettings.units.output.backend,
        provider: relaySettings.units.output.provider,
        model: relaySettings.units.output.model,
        reasoningEffort: relaySettings.units.output.reasoningEffort,
        baseUrl: relaySettings.units.output.baseUrl,
        maxSteps: relaySettings.units.output.maxSteps,
        apiKey: '',
        clearApiKey: false,
        customPolicy: '',
        customCapabilities: '',
      },
    }
    setUnits(nextUnits)

    const nextEmb: DraftEmbedding = {
      enabled: relaySettings.embedding?.enabled ?? true,
      provider: relaySettings.embedding?.provider ?? 'gemini',
      model: relaySettings.embedding?.model || 'gemini-embedding-2',
      dimensions: relaySettings.embedding?.dimensions ?? 1536,
      baseUrl: relaySettings.embedding?.baseUrl || 'https://generativelanguage.googleapis.com',
      apiKey: '',
      clearApiKey: false,
    }
    setEmbedding(nextEmb)

    // Auto-detect available models for all 4 units + embedding on load
    for (const id of ['tier1', 'tier2', 'tier3', 'output'] as const) {
      const u = nextUnits[id]
      void detectModelsFor(id, { backend: u.backend, provider: u.provider, baseUrl: u.baseUrl })
    }
    void detectModelsFor('embedding', {
      backend: 'provider-api',
      provider: nextEmb.provider,
      baseUrl: nextEmb.baseUrl,
      kind: 'embedding',
    })
  }, [relaySettings, detectModelsFor])

  useEffect(() => {
    if (workspaceConfig?.workspaceRoot) {
      setWsPathInput(workspaceConfig.workspaceRoot)
    }
  }, [workspaceConfig?.workspaceRoot])

  const patchUnit = (id: RelayUnitId, patch: Partial<DraftUnit>) => {
    setUnits((prev) => {
      const updated = { ...prev[id], ...patch }
      if ('backend' in patch || 'provider' in patch) {
        void detectModelsFor(id, {
          backend: updated.backend,
          provider: updated.provider,
          baseUrl: updated.baseUrl,
          apiKey: updated.apiKey,
        })
      }
      return { ...prev, [id]: updated }
    })
  }

  const patchEmbedding = (patch: Partial<DraftEmbedding>) => {
    setEmbedding((prev) => {
      const next = { ...prev, ...patch }
      if (patch.provider === 'gemini' && (!prev.baseUrl || prev.baseUrl.includes('openai.com'))) {
        next.baseUrl = 'https://generativelanguage.googleapis.com'
      } else if (patch.provider === 'openai-compatible' && prev.baseUrl.includes('googleapis.com')) {
        next.baseUrl = 'https://api.openai.com/v1'
      }
      if ('provider' in patch) {
        void detectModelsFor('embedding', {
          backend: 'provider-api',
          provider: next.provider,
          baseUrl: next.baseUrl,
          apiKey: next.apiKey,
          kind: 'embedding',
        })
      }
      return next
    })
  }

  const handleTestEmbedding = async () => {
    setEmbTest({ running: true, text: 'Testing...' })
    try {
      const res = await fetch('/api/embedding/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: embedding.provider,
          model: embedding.model,
          dimensions: embedding.dimensions,
          baseUrl: embedding.baseUrl,
          ...(embedding.apiKey.trim() ? { apiKey: embedding.apiKey.trim() } : {}),
        }),
      })
      const data = (await res.json()) as { ok: boolean; model?: string; dimensions?: number; latencyMs?: number; error?: string }
      if (data.ok) {
        setEmbTest({ running: false, ok: true, text: `OK · ${data.dimensions}d · ${data.latencyMs}ms` })
      } else {
        setEmbTest({ running: false, ok: false, text: data.error || 'Probe failed' })
      }
    } catch (e) {
      setEmbTest({ running: false, ok: false, text: e instanceof Error ? e.message : 'Probe failed' })
    }
  }

  const handleSave = async () => {
    setStatusTone('warn')
    setStatusMsg('Saving...')
    try {
      const serializedUnits: Record<string, Record<string, unknown>> = {}
      for (const m of UNIT_META) {
        const u = units[m.id]
        serializedUnits[m.id] = {
          backend: u.backend,
          provider: u.provider,
          model: u.model,
          reasoningEffort: u.reasoningEffort,
          baseUrl: u.baseUrl,
          maxSteps: u.maxSteps,
          ...(u.clearApiKey ? { clearApiKey: true } : u.apiKey.trim() ? { apiKey: u.apiKey.trim() } : {}),
          ...(m.hasPolicy ? { customPolicy: u.customPolicy, customCapabilities: u.customCapabilities } : {}),
        }
      }
      await onSaveSettings({
        engine,
        maxHandoversPerTurn: maxHandovers,
        prewarmClaudePool: prewarm,
        persona,
        embedding: {
          enabled: embedding.enabled,
          provider: embedding.provider,
          model: embedding.model,
          dimensions: embedding.dimensions,
          baseUrl: embedding.baseUrl,
          ...(embedding.clearApiKey ? { clearApiKey: true } : embedding.apiKey.trim() ? { apiKey: embedding.apiKey.trim() } : {}),
        },
        units: serializedUnits,
      })
      setStatusTone('ok')
      setStatusMsg('Saved to disk')
    } catch (e) {
      setStatusTone('err')
      setStatusMsg(e instanceof Error ? e.message : 'Save failed')
    }
  }

  const openBrowse = async (dir?: string) => {
    setBrowseOpen(true)
    setBrowseErr('')
    try {
      const res = await onBrowseWorkspace(dir ?? (wsPathInput.trim() || undefined))
      if (!res.ok) throw new Error(res.error || 'Browse failed')
      setBrowseDir(res.dir)
      setBrowseParent(res.parent)
      setBrowseDirs(res.dirs || [])
    } catch (e) {
      setBrowseErr(e instanceof Error ? e.message : 'Browse failed')
    }
  }

  const applyWorkspace = async (path?: string) => {
    const target = (path ?? wsPathInput).trim()
    if (!target) return
    setStatusTone('warn')
    setStatusMsg('Switching workspace...')
    try {
      await onSelectWorkspace({ path: target })
      setBrowseOpen(false)
      setStatusTone('ok')
      setStatusMsg('Workspace switched')
    } catch (e) {
      setStatusTone('err')
      setStatusMsg(e instanceof Error ? e.message : 'Workspace switch failed')
    }
  }

  const resetWorkspace = async () => {
    setStatusTone('warn')
    setStatusMsg('Resetting...')
    try {
      await onSelectWorkspace({ reset: true })
      setBrowseOpen(false)
      setStatusTone('ok')
      setStatusMsg('Reset to default pod')
    } catch (e) {
      setStatusTone('err')
      setStatusMsg(e instanceof Error ? e.message : 'Reset failed')
    }
  }

  const renderModelPicker = (
    key: DetectKey,
    value: string,
    onChange: (nextModel: string) => void,
    onRefresh: () => void,
    label = 'Model',
  ) => {
    const det = detected[key]
    const inList = det.models.some((m) => m.id === value)
    const isCustom = customModelMode[key] || (det.models.length > 0 && !inList && Boolean(value))
    const badge = det.loading
      ? 'detecting...'
      : det.source === 'live'
        ? `${det.models.length} live`
        : det.models.length
          ? `${det.models.length} catalog`
          : 'manual'

    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] text-[#8E98A8] uppercase">{label}</span>
          <div className="flex items-center gap-1.5">
            <span
              title={det.error || undefined}
              className={`text-[9.5px] font-mono-tabular ${
                det.source === 'live' ? 'text-[#49D698]' : det.error ? 'text-[#F79A43]' : 'text-[#677284]'
              }`}
            >
              {badge}
            </span>
            <button
              type="button"
              title="Re-detect available models"
              onClick={onRefresh}
              disabled={det.loading}
              className="text-[#8E98A8] hover:text-[#F79A43] disabled:opacity-40 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${det.loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
        {det.models.length > 0 && !isCustom ? (
          <select
            value={inList ? value : CUSTOM_SENTINEL}
            onChange={(e) => {
              if (e.target.value === CUSTOM_SENTINEL) {
                setCustomModelMode((prev) => ({ ...prev, [key]: true }))
              } else {
                setCustomModelMode((prev) => ({ ...prev, [key]: false }))
                onChange(e.target.value)
              }
            }}
            className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
          >
            {det.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id}
              </option>
            ))}
            <option value={CUSTOM_SENTINEL}>Custom model ID...</option>
          </select>
        ) : (
          <div className="flex gap-1">
            <input
              value={value}
              onChange={(e) => onChange(e.target.value)}
              placeholder="Model ID..."
              className="flex-1 min-w-0 px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
            />
            {det.models.length > 0 && (
              <button
                type="button"
                title="Pick from detected models"
                onClick={() => {
                  setCustomModelMode((prev) => ({ ...prev, [key]: false }))
                  if (!inList && det.models[0]) onChange(det.models[0].id)
                }}
                className="px-2 py-1 text-[10px] border border-[#263040] bg-[#10141C] text-[#98A3B3] hover:text-[#E6EAF0] cursor-pointer"
              >
                List
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-3.5 sm:p-4 space-y-4 bg-[#07090C]">
      {/* Global Control Bar */}
      <div className="p-3 bg-[#0D1117] border border-[#E87D24]/55 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-xs font-mono-tabular">
          <label className="flex items-center gap-1.5 text-[#98A3B3]">
            <span>ENGINE</span>
            <select
              value={engine}
              onChange={(e) => setEngine(e.target.value as EngineMode)}
              className="px-2 py-1 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
            >
              <option value="relay">Cerberus 3-Head Relay</option>
              <option value="claude-code">Claude SDK (Single)</option>
              <option value="custom">Custom Harness (Single API)</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-[#98A3B3]">
            <span>MAX HOPS (0=∞)</span>
            <input
              type="number"
              min={0}
              max={200}
              value={maxHandovers}
              onChange={(e) => setMaxHandovers(Math.max(0, Number(e.target.value) || 0))}
              className="w-16 px-2 py-1 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
            />
          </label>

          <label className="flex items-center gap-1.5 text-[#98A3B3] cursor-pointer">
            <input type="checkbox" checked={prewarm} onChange={(e) => setPrewarm(e.target.checked)} />
            <span>Pre-warm Claude standbys</span>
          </label>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`text-[11px] font-mono-tabular px-2 py-1 border ${
              statusTone === 'err'
                ? 'border-[#D44B4B] text-[#F06A6A]'
                : statusTone === 'warn'
                  ? 'border-[#E87D24] text-[#F79A43]'
                  : 'border-[#2EB87C]/70 text-[#49D698]'
            }`}
          >
            {statusMsg}
          </span>
          <button
            type="button"
            onClick={() => void onPrewarm()}
            className="px-2.5 py-1.5 text-xs font-mono-tabular border border-[#34BDF2]/60 bg-[#0E2433] text-[#6EE0FF] hover:bg-[#143347] flex items-center gap-1 cursor-pointer"
          >
            <Flame className="w-3.5 h-3.5" />
            <span>Warm Pool</span>
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            className="px-3.5 py-1.5 bg-[#E87D24] text-[#07090C] font-display text-xs font-bold tracking-wider hover:bg-[#F79A43] flex items-center gap-1.5 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>SAVE ALL</span>
          </button>
        </div>
      </div>

      {/* Local Workspace Folder Picker */}
      <section className="p-3.5 bg-[#0D1117] border border-[#263040] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display text-xs font-bold tracking-[0.14em] text-[#E87D24] uppercase flex items-center gap-1.5">
            <FolderOpen className="w-4 h-4" />
            <span>Local Workspace Folder</span>
          </h3>
          <span
            className={`text-[10.5px] font-mono-tabular px-2 py-0.5 border ${
              !workspaceConfig?.allowWorkspaceSwitch
                ? 'border-[#E87D24]/60 text-[#F79A43]'
                : workspaceConfig?.isDefault
                  ? 'border-[#263040] text-[#8E98A8]'
                  : 'border-[#2EB87C]/70 text-[#49D698]'
            }`}
          >
            {!workspaceConfig?.allowWorkspaceSwitch
              ? `Locked (${workspaceConfig?.isolationMode || 'container'})`
              : workspaceConfig?.isDefault
                ? 'Default Pod Folder'
                : 'Local Folder Active'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={wsPathInput}
            onChange={(e) => setWsPathInput(e.target.value)}
            disabled={!workspaceConfig?.allowWorkspaceSwitch}
            placeholder="C:\Users\mybook\Documents\Work\your-repo"
            className="flex-1 min-w-[220px] px-2.5 py-1.5 bg-[#07090C] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0] focus:border-[#E87D24] focus:outline-none disabled:opacity-50"
          />
          <button
            type="button"
            disabled={!workspaceConfig?.allowWorkspaceSwitch}
            onClick={() => (browseOpen ? setBrowseOpen(false) : void openBrowse())}
            className="px-3 py-1.5 text-xs font-mono-tabular border border-[#263040] bg-[#10141C] text-[#E6EAF0] hover:border-[#E87D24] disabled:opacity-40 cursor-pointer"
          >
            Browse...
          </button>
          <button
            type="button"
            disabled={!workspaceConfig?.allowWorkspaceSwitch}
            onClick={() => void applyWorkspace()}
            className="px-3 py-1.5 text-xs font-display font-bold tracking-wider bg-[#E87D24] text-[#07090C] hover:bg-[#F79A43] disabled:opacity-40 cursor-pointer"
          >
            USE FOLDER
          </button>
          <button
            type="button"
            disabled={!workspaceConfig?.allowWorkspaceSwitch}
            onClick={() => void resetWorkspace()}
            className="px-2.5 py-1.5 text-xs font-mono-tabular border border-[#263040] bg-[#10141C] text-[#98A3B3] hover:text-[#E6EAF0] disabled:opacity-40 flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset</span>
          </button>
        </div>

        {(workspaceConfig?.recentWorkspaces?.length ?? 0) > 0 && workspaceConfig?.allowWorkspaceSwitch && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono-tabular">
            <span className="text-[#677284]">Recent:</span>
            {workspaceConfig!.recentWorkspaces.map((p) => (
              <button
                key={p}
                type="button"
                title={p}
                onClick={() => void applyWorkspace(p)}
                className="px-2 py-0.5 border border-[#263040] bg-[#0B0E13] text-[#C4CDD8] hover:border-[#E87D24] hover:text-[#F79A43] cursor-pointer"
              >
                {p.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || p}
              </button>
            ))}
          </div>
        )}

        {browseOpen && (
          <div className="border border-[#263040] bg-[#07090C] p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular">
              <span className="text-[#98A3B3] truncate">{browseDir}</span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={!browseParent}
                  onClick={() => browseParent && void openBrowse(browseParent)}
                  className="px-2 py-1 border border-[#263040] bg-[#10141C] text-[#E6EAF0] disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                >
                  <ArrowUp className="w-3 h-3" />
                  <span>Up</span>
                </button>
                <button
                  type="button"
                  onClick={() => void applyWorkspace(browseDir)}
                  className="px-2.5 py-1 bg-[#2EB87C] text-[#07090C] font-bold cursor-pointer"
                >
                  Select This Folder
                </button>
              </div>
            </div>
            {browseErr ? (
              <div className="text-xs font-mono-tabular text-[#F06A6A]">{browseErr}</div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 max-h-[160px] overflow-y-auto">
                {browseDirs.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    onClick={() => void openBrowse(d.path)}
                    className="px-2 py-1 text-left text-[11.5px] font-mono-tabular border border-[#1E2633] bg-[#0D1117] text-[#C4CDD8] hover:border-[#E87D24] hover:text-[#F79A43] flex items-center gap-1.5 truncate cursor-pointer"
                  >
                    <Folder className="w-3 h-3 shrink-0 text-[#E87D24]" />
                    <span className="truncate">{d.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Memory & RAG Embedding Config (Gemini Embedding 2) */}
      <section className="p-3.5 bg-[#0D1117] border border-[#34BDF2]/45 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#1B222E]">
          <h3 className="font-display text-xs font-bold tracking-[0.12em] text-[#6EE0FF] uppercase flex items-center gap-1.5">
            <Database className="w-4 h-4" />
            <span>Memory &amp; RAG Embedding (Ontology Graph)</span>
          </h3>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] font-mono-tabular text-[#98A3B3] cursor-pointer">
              <input
                type="checkbox"
                checked={embedding.enabled}
                onChange={(e) => patchEmbedding({ enabled: e.target.checked })}
              />
              <span>Enabled</span>
            </label>
            <span
              className={`text-[10.5px] font-mono-tabular px-2 py-0.5 border ${
                embedding.clearApiKey
                  ? 'border-[#E87D24]/60 text-[#F79A43]'
                  : relaySettings?.embedding?.hasApiKey
                    ? 'border-[#2EB87C]/70 text-[#49D698]'
                    : 'border-[#D44B4B]/70 text-[#F06A6A]'
              }`}
            >
              {embedding.clearApiKey
                ? 'Will Clear'
                : relaySettings?.embedding?.hasApiKey
                  ? relaySettings.embedding.apiKeyPreview || 'Key Set'
                  : 'No Key'}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs font-mono-tabular">
          <label className="space-y-1">
            <span className="text-[10px] text-[#8E98A8] uppercase block">Provider</span>
            <select
              value={embedding.provider}
              onChange={(e) => patchEmbedding({ provider: e.target.value as DraftEmbedding['provider'] })}
              className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
            >
              <option value="gemini">Gemini API (gemini-embedding-2)</option>
              <option value="openai-compatible">OpenAI-Compatible (/embeddings)</option>
            </select>
          </label>

          {renderModelPicker(
            'embedding',
            embedding.model,
            (nextModel) => patchEmbedding({ model: nextModel }),
            () =>
              void detectModelsFor('embedding', {
                backend: 'provider-api',
                provider: embedding.provider,
                baseUrl: embedding.baseUrl,
                apiKey: embedding.apiKey,
                kind: 'embedding',
                refresh: true,
              }),
            'Embedding Model',
          )}

          <label className="space-y-1">
            <span className="text-[10px] text-[#8E98A8] uppercase block">Dimensions (MRL)</span>
            <select
              value={embedding.dimensions}
              onChange={(e) => patchEmbedding({ dimensions: Number(e.target.value) as 768 | 1536 | 3072 })}
              className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
            >
              <option value={768}>768 (compact)</option>
              <option value={1536}>1536 (recommended)</option>
              <option value={3072}>3072 (max fidelity)</option>
            </select>
          </label>

          <label className="space-y-1">
            <span className="text-[10px] text-[#8E98A8] uppercase block">Base URL</span>
            <input
              value={embedding.baseUrl}
              onChange={(e) => patchEmbedding({ baseUrl: e.target.value })}
              onBlur={() =>
                void detectModelsFor('embedding', {
                  backend: 'provider-api',
                  provider: embedding.provider,
                  baseUrl: embedding.baseUrl,
                  apiKey: embedding.apiKey,
                  kind: 'embedding',
                })
              }
              placeholder="https://generativelanguage.googleapis.com"
              className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
            />
          </label>

          <div className="sm:col-span-2 lg:col-span-4 space-y-1">
            <span className="text-[10px] text-[#8E98A8] uppercase block">
              Embedding API Key (saved in relay-settings.json; falls back to GEMINI_API_KEY env)
            </span>
            <div className="flex flex-wrap gap-1.5">
              <input
                type="password"
                value={embedding.apiKey}
                onChange={(e) => patchEmbedding({ apiKey: e.target.value, clearApiKey: false })}
                placeholder={relaySettings?.embedding?.hasApiKey ? 'Saved — enter new key to replace' : 'Paste Gemini API key...'}
                className="flex-1 min-w-[200px] px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
              />
              <button
                type="button"
                onClick={() => void handleTestEmbedding()}
                disabled={embTest.running}
                className="px-2.5 py-1 border border-[#34BDF2]/60 bg-[#0E2433] text-[#6EE0FF] hover:bg-[#143347] disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                <Zap className="w-3 h-3" />
                <span>{embTest.running ? 'Testing...' : 'Test Connection'}</span>
              </button>
              <button
                type="button"
                onClick={() => patchEmbedding({ apiKey: '', clearApiKey: true })}
                className="px-2.5 py-1 border border-[#263040] bg-[#10141C] text-[#98A3B3] hover:text-[#F06A6A] cursor-pointer"
              >
                Clear
              </button>
            </div>
            {embTest.text && (
              <div
                className={`text-[11px] font-mono-tabular ${
                  embTest.ok ? 'text-[#49D698]' : embTest.running ? 'text-[#F79A43]' : 'text-[#F06A6A]'
                }`}
              >
                {embTest.text}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 4 Unit Config Cards */}
      <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {UNIT_META.map((m) => {
          const u = units[m.id]
          const live = relaySettings?.units?.[m.id]
          const slot = relaySettings?.pool?.[m.id]
          const isApi = u.backend === 'provider-api'

          return (
            <div key={m.id} className="p-3.5 bg-[#0D1117] border border-[#263040] space-y-3">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#1B222E]">
                <span className="font-display text-xs font-bold tracking-[0.08em] text-[#E6EAF0]">{m.title}</span>
                <span
                  className={`text-[10.5px] font-mono-tabular px-2 py-0.5 border shrink-0 ${
                    !isApi
                      ? slot?.ready
                        ? 'border-[#2EB87C]/70 text-[#49D698]'
                        : 'border-[#E87D24]/60 text-[#F79A43]'
                      : live?.hasApiKey && !u.clearApiKey
                        ? 'border-[#2EB87C]/70 text-[#49D698]'
                        : 'border-[#D44B4B]/70 text-[#F06A6A]'
                  }`}
                >
                  {!isApi
                    ? slot?.ready
                      ? 'Standby Ready'
                      : slot?.warming
                        ? 'Warming...'
                        : 'Claude Sub'
                    : u.clearApiKey
                      ? 'Will Clear'
                      : live?.hasApiKey
                        ? live.apiKeyPreview || 'Key Set'
                        : 'No Key'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs font-mono-tabular">
                <label className="space-y-1">
                  <span className="text-[10px] text-[#8E98A8] uppercase block">Backend</span>
                  <select
                    value={u.backend}
                    onChange={(e) => patchUnit(m.id, { backend: e.target.value as DraftUnit['backend'] })}
                    className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                  >
                    {m.allowClaude && <option value="claude-sdk">Claude Subscription (SDK)</option>}
                    <option value="provider-api">Direct Provider API</option>
                  </select>
                </label>

                {isApi ? (
                  <label className="space-y-1">
                    <span className="text-[10px] text-[#8E98A8] uppercase block">Provider</span>
                    <select
                      value={u.provider}
                      onChange={(e) => patchUnit(m.id, { provider: e.target.value as ProviderKind })}
                      className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                    >
                      <option value="openai-chat">openai-chat (DeepSeek)</option>
                      <option value="openai-responses">openai-responses (OpenAI)</option>
                      <option value="anthropic">anthropic</option>
                      <option value="gemini">gemini</option>
                    </select>
                  </label>
                ) : (
                  <label className="space-y-1">
                    <span className="text-[10px] text-[#8E98A8] uppercase block">Max Steps</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={u.maxSteps}
                      onChange={(e) => patchUnit(m.id, { maxSteps: Number(e.target.value) || 12 })}
                      className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                    />
                  </label>
                )}

                {renderModelPicker(
                  m.id,
                  u.model,
                  (nextModel) => patchUnit(m.id, { model: nextModel }),
                  () =>
                    void detectModelsFor(m.id, {
                      backend: u.backend,
                      provider: u.provider,
                      baseUrl: u.baseUrl,
                      apiKey: u.apiKey,
                      refresh: true,
                    }),
                  'Model ID',
                )}

                <label className="space-y-1">
                  <span className="text-[10px] text-[#8E98A8] uppercase block">Reasoning Effort</span>
                  <select
                    value={u.reasoningEffort}
                    onChange={(e) => patchUnit(m.id, { reasoningEffort: e.target.value })}
                    className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                  >
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                    <option value="max">max</option>
                  </select>
                </label>

                {isApi && (
                  <>
                    <label className="space-y-1">
                      <span className="text-[10px] text-[#8E98A8] uppercase block">Base URL</span>
                      <input
                        value={u.baseUrl}
                        onChange={(e) => patchUnit(m.id, { baseUrl: e.target.value })}
                        onBlur={() =>
                          void detectModelsFor(m.id, {
                            backend: u.backend,
                            provider: u.provider,
                            baseUrl: u.baseUrl,
                            apiKey: u.apiKey,
                          })
                        }
                        placeholder="https://api.deepseek.com/v1"
                        className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[10px] text-[#8E98A8] uppercase block">Max Steps</span>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={u.maxSteps}
                        onChange={(e) => patchUnit(m.id, { maxSteps: Number(e.target.value) || 20 })}
                        className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                      />
                    </label>
                    <div className="col-span-2 space-y-1">
                      <span className="text-[10px] text-[#8E98A8] uppercase block">
                        API Key (saved locally in relay-settings.json; blank keeps current)
                      </span>
                      <div className="flex gap-1.5">
                        <input
                          type="password"
                          value={u.apiKey}
                          onChange={(e) => patchUnit(m.id, { apiKey: e.target.value, clearApiKey: false })}
                          placeholder={live?.hasApiKey ? 'Saved — enter new key to replace' : 'Paste API key...'}
                          className="flex-1 px-2 py-1.5 bg-[#07090C] border border-[#263040] text-[#E6EAF0]"
                        />
                        <button
                          type="button"
                          onClick={() => patchUnit(m.id, { apiKey: '', clearApiKey: true })}
                          className="px-2.5 py-1 border border-[#263040] bg-[#10141C] text-[#98A3B3] hover:text-[#F06A6A] cursor-pointer"
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>

              {m.hasPolicy && (
                <div className="space-y-2">
                  <label className="block space-y-1">
                    <span className="text-[10px] font-mono-tabular text-[#8E98A8] uppercase block">
                      Declared Exclusive Capabilities (advertised to sibling brains for delegation)
                    </span>
                    <input
                      value={u.customCapabilities}
                      onChange={(e) => patchUnit(m.id, { customCapabilities: e.target.value })}
                      placeholder="e.g. Google Workspace connectors, Codex sandbox, vision analysis (auto-probed connectors added automatically)"
                      className="w-full px-2 py-1.5 bg-[#07090C] border border-[#263040] font-mono-tabular text-[11px] text-[#E6EAF0] focus:border-[#E87D24] focus:outline-none"
                    />
                  </label>
                  <details className="text-xs">
                    <summary className="cursor-pointer font-mono-tabular text-[11px] text-[#8E98A8] hover:text-[#F79A43]">
                      Custom Workflow Policy Override (optional)
                    </summary>
                    <textarea
                      value={u.customPolicy}
                      onChange={(e) => patchUnit(m.id, { customPolicy: e.target.value })}
                      rows={3}
                      placeholder="Leave blank to use default tier boundary rules..."
                      className="mt-2 w-full p-2 bg-[#07090C] border border-[#263040] font-mono-tabular text-[11px] text-[#E6EAF0] focus:border-[#E87D24] focus:outline-none"
                    />
                  </details>
                </div>
              )}
            </div>
          )
        })}
      </section>

      {/* Output Unit Persona Editor */}
      <section className="p-3.5 bg-[#0D1117] border border-[#263040] space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display text-xs font-bold tracking-[0.14em] text-[#E87D24] uppercase">
            Output Unit Persona (output-persona.md)
          </h3>
          <span className="text-[10.5px] font-mono-tabular text-[#677284] truncate">
            {relaySettings?.personaFile || 'data/harness/output-persona.md'}
          </span>
        </div>
        <textarea
          value={persona}
          onChange={(e) => setPersona(e.target.value)}
          rows={7}
          spellCheck={false}
          className="w-full p-2.5 bg-[#07090C] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0] leading-relaxed focus:border-[#E87D24] focus:outline-none"
        />
      </section>
    </div>
  )
}
