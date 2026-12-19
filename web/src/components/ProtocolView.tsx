import { useEffect, useState } from 'react'
import { Loader2, Paperclip, Play, Plus, Sparkles, Trash2, Zap } from 'lucide-react'
import { ProtocolDef } from '../types/cerberus'
import { SplitPane } from './SplitPane'

interface ProtocolViewProps {
  sessionId: string
  podConnected: boolean
  running: boolean
  onUploadAttachment: (file: File) => Promise<{ ok: boolean; path?: string; error?: string }>
  onDispatch: (text: string) => void
  onCloseAfterRun?: () => void
}

export function ProtocolView({
  sessionId,
  podConnected,
  running,
  onUploadAttachment,
  onDispatch,
  onCloseAfterRun,
}: ProtocolViewProps) {
  const [protocols, setProtocols] = useState<ProtocolDef[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [formValues, setFormValues] = useState<Record<string, string>>({})
  const [genMode, setGenMode] = useState<'none' | 'describe' | 'session'>('none')
  const [genDesc, setGenDesc] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const loadProtocols = async () => {
    try {
      const res = await fetch('/api/protocols')
      const data = await res.json()
      if (data.ok) {
        const list = (data.protocols || []) as ProtocolDef[]
        setProtocols(list)
        if (!selectedId && list.length > 0) setSelectedId(list[0]!.id)
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    void loadProtocols()
  }, [])

  const activeProto = protocols.find((p) => p.id === selectedId) || null

  useEffect(() => {
    if (!activeProto) return
    const defaults: Record<string, string> = {}
    for (const f of activeProto.inputs) {
      defaults[f.key] = f.defaultValue || (f.type === 'select' && f.options?.[0] ? f.options[0] : '')
    }
    setFormValues(defaults)
  }, [activeProto?.id])

  const handleGenerate = async (fromSession: boolean) => {
    setBusy(true)
    setNote(fromSession ? 'Analyzing current session to synthesize repeatable protocol...' : 'Generating protocol UI & workflow...')
    try {
      const res = await fetch('/api/protocols/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromSession,
          sessionId,
          description: genDesc.trim() || undefined,
        }),
      })
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || 'Generation failed')
      setProtocols(data.protocols || [])
      if (data.protocol?.id) setSelectedId(data.protocol.id)
      setGenMode('none')
      setGenDesc('')
      setNote(`Created protocol: ${data.protocol.name}`)
    } catch (e) {
      setNote(`Error: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (id: string) => {
    const res = await fetch(`/api/protocols?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
    const data = await res.json()
    if (data.ok) {
      setProtocols(data.protocols || [])
      if (selectedId === id) setSelectedId((data.protocols || [])[0]?.id ?? null)
    }
  }

  const handleExecute = () => {
    if (!activeProto || !podConnected || running) return
    let prompt = activeProto.promptTemplate
    for (const f of activeProto.inputs) {
      const val = (formValues[f.key] || '').trim()
      prompt = prompt.replaceAll(`{{${f.key}}}`, val || '(not provided)')
    }
    const header = activeProto.sourceSkill
      ? `[PROTOCOL: ${activeProto.name} | SKILL: ${activeProto.sourceSkill}]\nLoad skill "${activeProto.sourceSkill}" first if available, then execute:\n\n`
      : `[PROTOCOL: ${activeProto.name}]\n`
    onDispatch(`${header}${prompt}`)
    onCloseAfterRun?.()
  }

  return (
    <SplitPane
      storageKey="cerberus:split:protocols"
      defaultLeftPx={250}
      minLeftPx={170}
      maxLeftPx={480}
      className="bg-[#050505]"
      leftClassName="bg-[#0A0D12]"
      left={
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="p-2.5 border-b border-[#1E2633] space-y-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setGenMode('describe')}
              className="w-full px-2.5 py-1.5 bg-[#FF7A1A] text-[#000000] font-display text-[11px] font-bold tracking-wider hover:bg-[#FF9647] flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>DESCRIBE NEW PROTOCOL</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGenerate(true)}
              className="w-full px-2.5 py-1.5 border border-[#38BDF8]/70 bg-[#061F2E] text-[#7CE8FF] font-mono-tabular text-[11px] hover:bg-[#0B2E45] flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>BUILD FROM THIS SESSION</span>
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#151B24]">
            {protocols.length === 0 ? (
              <div className="p-4 text-xs font-mono-tabular text-[#677284]">
                No protocols saved yet. Describe one above or synthesize one from a completed session.
              </div>
            ) : (
              protocols.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setGenMode('none')
                    setSelectedId(p.id)
                  }}
                  className={`w-full px-3 py-2.5 text-left transition-colors cursor-pointer ${
                    selectedId === p.id && genMode === 'none'
                      ? 'bg-[#1D0F05] border-l-2 border-[#FF7A1A] text-[#FF9E4F]'
                      : 'text-[#C4CDD8] hover:bg-[#10141C]'
                  }`}
                >
                  <div className="text-xs font-mono-tabular font-bold truncate flex items-center gap-1.5">
                    <Zap className="w-3 h-3 shrink-0 text-[#FF7A1A]" />
                    <span className="truncate">{p.name}</span>
                  </div>
                  <div className="text-[10.5px] font-mono-tabular text-[#677284] truncate mt-0.5">
                    {p.inputs.length} inputs{p.sourceSkill ? ` · skill:${p.sourceSkill}` : ''}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      }
      right={
        <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-4 space-y-4">
        {note && (
          <div className="px-3 py-2 border border-[#38BDF8]/50 bg-[#061926] text-xs font-mono-tabular text-[#7CE8FF] flex items-center gap-2">
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
            <span>{note}</span>
          </div>
        )}

        {genMode === 'describe' ? (
          <div className="space-y-3">
            <h3 className="font-display text-sm font-bold tracking-[0.12em] text-[#FF7A1A]">
              GENERATE PROTOCOL FROM DESCRIPTION
            </h3>
            <p className="text-xs text-[#98A3B3]">
              Describe the repeatable workflow and inputs you want. Cerberus will generate the input form schema and prompt template automatically.
            </p>
            <textarea
              rows={6}
              value={genDesc}
              onChange={(e) => setGenDesc(e.target.value)}
              placeholder="e.g. Weekly client chat analytics protocol: ask for Client Name, Date Range, optional Reference PDF file, and run full chat + AI analysis compiling a report in .cerberus/reports/..."
              className="w-full p-3 bg-[#0A0D12] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0] focus:border-[#FF7A1A] focus:outline-none"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy || !genDesc.trim()}
                onClick={() => void handleGenerate(false)}
                className="px-4 py-2 bg-[#FF7A1A] text-[#000000] font-display text-xs font-bold tracking-wider hover:bg-[#FF9647] disabled:opacity-40 cursor-pointer"
              >
                {busy ? 'GENERATING...' : 'GENERATE PROTOCOL'}
              </button>
              <button
                type="button"
                onClick={() => setGenMode('none')}
                className="px-3 py-2 border border-[#263040] text-xs font-mono-tabular text-[#98A3B3] hover:text-[#E6EAF0] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : activeProto ? (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#1E2633]">
              <div>
                <h3 className="font-display text-base font-bold tracking-[0.1em] text-[#FF9E4F]">
                  {activeProto.name}
                </h3>
                <p className="text-xs text-[#98A3B3] mt-1">{activeProto.description}</p>
                {activeProto.sourceSkill && (
                  <span className="inline-block mt-1.5 px-2 py-0.5 border border-[#22E58B]/50 bg-[#051F13] text-[10.5px] font-mono-tabular text-[#52F5A8]">
                    SKILL: {activeProto.sourceSkill}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleDelete(activeProto.id)}
                title="Delete protocol"
                className="p-1.5 border border-[#263040] text-[#8E98A8] hover:border-[#FF3B3B] hover:text-[#FF6B6B] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Auto-Generated Protocol Inputs */}
            <div className="space-y-3">
              {activeProto.inputs.map((field) => (
                <div key={field.key} className="space-y-1">
                  <label className="block text-[11px] font-mono-tabular text-[#B8C2D0] uppercase">
                    {field.label}
                    {field.required && <span className="text-[#FF7A1A] ml-1">*</span>}
                  </label>
                  {field.type === 'textarea' ? (
                    <textarea
                      rows={3}
                      value={formValues[field.key] || ''}
                      onChange={(e) => setFormValues((p) => ({ ...p, [field.key]: e.target.value }))}
                      placeholder={field.placeholder}
                      className="w-full p-2 bg-[#0A0D12] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0] focus:border-[#FF7A1A] focus:outline-none"
                    />
                  ) : field.type === 'select' ? (
                    <select
                      value={formValues[field.key] || ''}
                      onChange={(e) => setFormValues((p) => ({ ...p, [field.key]: e.target.value }))}
                      className="w-full px-2.5 py-2 bg-[#0A0D12] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0]"
                    >
                      {(field.options || []).map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  ) : field.type === 'file' ? (
                    <div className="flex items-center gap-2">
                      <input
                        value={formValues[field.key] || ''}
                        onChange={(e) => setFormValues((p) => ({ ...p, [field.key]: e.target.value }))}
                        placeholder={field.placeholder || '/workspace/... or upload file'}
                        className="flex-1 px-2.5 py-1.5 bg-[#0A0D12] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0]"
                      />
                      <label className="px-2.5 py-1.5 border border-[#D96B16]/70 bg-[#140A04] text-[#FF9E4F] text-xs font-mono-tabular flex items-center gap-1 cursor-pointer">
                        <Paperclip className="w-3.5 h-3.5" />
                        <span>Upload</span>
                        <input
                          type="file"
                          hidden
                          onChange={async (e) => {
                            const f = e.target.files?.[0]
                            if (!f) return
                            const res = await onUploadAttachment(f)
                            if (res.ok && res.path) {
                              setFormValues((p) => ({ ...p, [field.key]: `/workspace/${res.path}` }))
                            }
                            e.target.value = ''
                          }}
                        />
                      </label>
                    </div>
                  ) : (
                    <input
                      value={formValues[field.key] || ''}
                      onChange={(e) => setFormValues((p) => ({ ...p, [field.key]: e.target.value }))}
                      placeholder={field.placeholder}
                      className="w-full px-2.5 py-1.5 bg-[#0A0D12] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0] focus:border-[#FF7A1A] focus:outline-none"
                    />
                  )}
                </div>
              ))}
            </div>

            <details className="text-xs">
              <summary className="cursor-pointer font-mono-tabular text-[11px] text-[#677284] hover:text-[#FF9E4F]">
                View Protocol Directive Template
              </summary>
              <pre className="mt-2 p-2.5 bg-[#0A0D12] border border-[#1E2633] font-mono-tabular text-[11px] text-[#98A3B3] whitespace-pre-wrap">
                {activeProto.promptTemplate}
              </pre>
            </details>

            <button
              type="button"
              disabled={!podConnected || running}
              onClick={handleExecute}
              className="w-full py-2.5 bg-[#FF7A1A] text-[#000000] font-display text-xs font-bold tracking-[0.14em] hover:bg-[#FF9647] disabled:opacity-40 flex items-center justify-center gap-2 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>EXECUTE PROTOCOL</span>
            </button>
          </div>
        ) : (
          <div className="h-full flex flex-col items-center justify-center text-center p-6 text-xs font-mono-tabular text-[#677284]">
            Select a protocol on the left, describe a new automation, or click "BUILD FROM THIS SESSION" to turn your last completed task into a reusable protocol.
          </div>
        )}
      </div>
      }
    />
  )
}
