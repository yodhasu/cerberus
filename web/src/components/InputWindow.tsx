import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AtSign,
  CheckCircle2,
  Cpu,
  FileCode,
  FolderOpen,
  History,
  Loader2,
  MessageSquareText,
  Paperclip,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react'
import { PodSkillInfo, PopupId, ProtocolDef } from '../types/cerberus'

interface InputWindowProps {
  podConnected: boolean
  running: boolean
  flatFiles: Array<{ name: string; path: string; size?: number }>
  onUploadAttachment: (file: File) => Promise<{ ok: boolean; path?: string; error?: string }>
  onDispatch: (text: string) => void
  onOpenPopup: (id: PopupId) => void
  onResetSession: () => void
  onCloseAfterSend?: () => void
}

type AutocompleteItem = {
  id: string
  kind: 'command' | 'protocol' | 'skill' | 'file'
  label: string
  description: string
  value: string
  icon: React.ReactNode
}

type ActiveTrigger = {
  kind: '/' | '@'
  query: string
  node: Text
  startOffset: number
  endOffset: number
}

function fileBadgePrefix(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || ''
  if (ext === 'md') return 'M↓'
  if (ext === 'pdf') return 'PDF'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'IMG'
  if (['doc', 'docx'].includes(ext)) return 'DOC'
  if (['ppt', 'pptx'].includes(ext)) return 'PPT'
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'XLS'
  return 'FILE'
}

export function InputWindow({
  podConnected,
  running,
  flatFiles,
  onUploadAttachment,
  onDispatch,
  onOpenPopup,
  onResetSession,
  onCloseAfterSend,
}: InputWindowProps) {
  const editorRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [dragging, setDragging] = useState(false)
  const [uploadingName, setUploadingName] = useState<string | null>(null)
  const [uploadNote, setUploadNote] = useState<string | null>(null)
  const [skills, setSkills] = useState<PodSkillInfo[]>([])
  const [protocols, setProtocols] = useState<ProtocolDef[]>([])
  const [trigger, setTrigger] = useState<ActiveTrigger | null>(null)
  const [activeIdx, setActiveIdx] = useState(0)

  // Fetch available skills & protocols for `/` command autocomplete
  useEffect(() => {
    let cancelled = false
    Promise.all([
      fetch('/api/skills').then((r) => r.json()).catch(() => ({})),
      fetch('/api/protocols').then((r) => r.json()).catch(() => ({})),
    ]).then(([sk, pr]) => {
      if (cancelled) return
      if (sk?.ok && Array.isArray(sk.skills)) setSkills(sk.skills)
      if (pr?.ok && Array.isArray(pr.protocols)) setProtocols(pr.protocols)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const builtinCommands = useMemo<AutocompleteItem[]>(
    () => [
      { id: 'cmd:protocol', kind: 'command', label: 'protocol', description: 'Open Protocol skill automation runner & builder.', value: 'protocol', icon: <Zap className="w-3.5 h-3.5 text-[#FF7A1A]" /> },
      { id: 'cmd:skills', kind: 'command', label: 'skills', description: 'Inspect installed skills and shared MCP servers.', value: 'capabilities', icon: <Cpu className="w-3.5 h-3.5 text-[#5CE1FF]" /> },
      { id: 'cmd:files', kind: 'command', label: 'files', description: 'Open workspace file browser and PDF/HTML/media viewer.', value: 'files', icon: <FolderOpen className="w-3.5 h-3.5 text-[#FF9E4F]" /> },
      { id: 'cmd:terminal', kind: 'command', label: 'terminal', description: 'Open isolated workspace pod terminal.', value: 'terminal', icon: <Terminal className="w-3.5 h-3.5 text-[#FF9E4F]" /> },
      { id: 'cmd:output', kind: 'command', label: 'output', description: 'Open Output Unit dispatch feed and voice bubbles.', value: 'output', icon: <MessageSquareText className="w-3.5 h-3.5 text-[#22E58B]" /> },
      { id: 'cmd:telemetry', kind: 'command', label: 'telemetry', description: 'Inspect quotas, token usage, cache hits, and API cost.', value: 'telemetry', icon: <Activity className="w-3.5 h-3.5 text-[#FF9E4F]" /> },
      { id: 'cmd:sessions', kind: 'command', label: 'sessions', description: 'Switch or review saved relay sessions.', value: 'sessions', icon: <History className="w-3.5 h-3.5 text-[#98A3B3]" /> },
      { id: 'cmd:settings', kind: 'command', label: 'settings', description: 'Configure 3-head models, persona, and local workspace folder.', value: 'settings', icon: <Settings className="w-3.5 h-3.5 text-[#98A3B3]" /> },
      { id: 'cmd:reset', kind: 'command', label: 'reset', description: 'Start a fresh session with a clean relay trace.', value: '__reset__', icon: <RotateCcw className="w-3.5 h-3.5 text-[#FF6B6B]" /> },
      { id: 'cmd:clear', kind: 'command', label: 'clear', description: 'Clear all text and attachments in this input box.', value: '__clear__', icon: <Trash2 className="w-3.5 h-3.5 text-[#98A3B3]" /> },
    ],
    [],
  )

  const autocompleteItems = useMemo<AutocompleteItem[]>(() => {
    if (!trigger) return []
    const q = trigger.query.trim().toLowerCase()
    if (trigger.kind === '@') {
      return flatFiles
        .filter((f) => !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
        .slice(0, 14)
        .map((f) => {
          const norm = f.path.replace(/\\/g, '/')
          const idx = norm.lastIndexOf('/')
          const base = idx >= 0 ? norm.slice(idx + 1) : norm
          const dir = idx >= 0 ? norm.slice(0, idx) : '/workspace'
          return {
            id: `file:${f.path}`,
            kind: 'file' as const,
            label: base,
            description: dir,
            value: f.path,
            icon: <FileCode className="w-3.5 h-3.5 text-[#5CE1FF]" />,
          }
        })
    }

    const protoItems: AutocompleteItem[] = protocols.map((p) => ({
      id: `proto:${p.id}`,
      kind: 'protocol',
      label: p.name,
      description: p.description || 'Saved Cerberus protocol',
      value: p.id,
      icon: <Zap className="w-3.5 h-3.5 text-[#22E58B]" />,
    }))

    const skillItems: AutocompleteItem[] = skills.map((s) => ({
      id: `skill:${s.name}`,
      kind: 'skill',
      label: s.name,
      description: s.description || `Load skill ${s.name}`,
      value: s.name,
      icon: <Sparkles className="w-3.5 h-3.5 text-[#7CE8FF]" />,
    }))

    const all = [...builtinCommands, ...protoItems, ...skillItems]
    if (!q) return all.slice(0, 14)
    return all
      .filter((item) => item.label.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
      .slice(0, 14)
  }, [trigger, flatFiles, builtinCommands, protocols, skills])

  useEffect(() => {
    setActiveIdx(0)
  }, [trigger?.kind, trigger?.query])

  const createChipElement = (kind: 'file' | 'skill', value: string, labelText?: string): HTMLSpanElement => {
    const chip = document.createElement('span')
    chip.contentEditable = 'false'
    if (kind === 'file') {
      const name = value.split(/[\\/]/).pop() || value
      chip.dataset.filePath = value
      chip.className =
        'inline-flex items-center gap-1 mx-0.5 px-1.5 py-0.5 align-baseline bg-[#071D2B] border border-[#38BDF8]/65 text-[#7CE8FF] font-mono-tabular text-[12px] select-none'
      chip.title = `/workspace/${value}`

      const tag = document.createElement('span')
      tag.className = 'text-[10px] font-bold text-[#38BDF8]'
      tag.textContent = fileBadgePrefix(name)

      const label = document.createElement('span')
      label.textContent = name
      chip.appendChild(tag)
      chip.appendChild(label)
    } else {
      chip.dataset.skillName = value
      chip.className =
        'inline-flex items-center gap-1 mx-0.5 px-1.5 py-0.5 align-baseline bg-[#1B1004] border border-[#FF7A1A]/75 text-[#FFB36B] font-mono-tabular text-[12px] select-none'
      chip.title = `Load skill ${value}`

      const tag = document.createElement('span')
      tag.className = 'text-[10px] font-bold text-[#FF7A1A]'
      tag.textContent = '/'

      const label = document.createElement('span')
      label.textContent = labelText || value
      chip.appendChild(tag)
      chip.appendChild(label)
    }
    return chip
  }

  const insertChipAtCaret = (kind: 'file' | 'skill', value: string, replaceTrigger?: ActiveTrigger) => {
    const el = editorRef.current
    if (!el) return
    el.focus()

    const chip = createChipElement(kind, value)
    const sel = window.getSelection()

    if (replaceTrigger && el.contains(replaceTrigger.node)) {
      const range = document.createRange()
      range.setStart(replaceTrigger.node, replaceTrigger.startOffset)
      range.setEnd(replaceTrigger.node, replaceTrigger.endOffset)
      range.deleteContents()
      const spaceAfter = document.createTextNode(' ')
      range.insertNode(spaceAfter)
      range.insertNode(chip)
      range.setStartAfter(spaceAfter)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
      return
    }

    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0)
      range.deleteContents()
      const spaceAfter = document.createTextNode(' ')
      range.insertNode(spaceAfter)
      range.insertNode(chip)
      range.setStartAfter(spaceAfter)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
    } else {
      el.appendChild(chip)
      el.appendChild(document.createTextNode(' '))
    }
  }

  const detectActiveTrigger = () => {
    const el = editorRef.current
    const sel = window.getSelection()
    if (!el || !sel || sel.rangeCount === 0 || !sel.isCollapsed) {
      setTrigger(null)
      return
    }
    const anchor = sel.anchorNode
    if (!anchor || anchor.nodeType !== Node.TEXT_NODE || !el.contains(anchor)) {
      setTrigger(null)
      return
    }
    const textNode = anchor as Text
    const offset = sel.anchorOffset
    const before = (textNode.textContent || '').slice(0, offset)
    const match = /(?:^|\s)([/@])([^\s/@]*)$/.exec(before)
    if (!match) {
      setTrigger(null)
      return
    }
    const symbol = match[1] as '/' | '@'
    const query = match[2] || ''
    const startOffset = offset - query.length - 1
    setTrigger({ kind: symbol, query, node: textNode, startOffset, endOffset: offset })
  }

  const removeTriggerToken = (tr: ActiveTrigger) => {
    const el = editorRef.current
    if (!el || !el.contains(tr.node)) return
    const range = document.createRange()
    range.setStart(tr.node, tr.startOffset)
    range.setEnd(tr.node, tr.endOffset)
    range.deleteContents()
    range.collapse(true)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  }

  const acceptAutocomplete = (item: AutocompleteItem) => {
    const current = trigger
    setTrigger(null)
    if (item.kind === 'file') {
      insertChipAtCaret('file', item.value, current || undefined)
      return
    }
    if (item.kind === 'skill') {
      insertChipAtCaret('skill', item.value, current || undefined)
      return
    }
    if (current) removeTriggerToken(current)
    if (item.kind === 'protocol') {
      onOpenPopup('protocol')
      return
    }
    if (item.value === '__clear__') {
      if (editorRef.current) editorRef.current.innerHTML = ''
      setUploadNote(null)
      return
    }
    if (item.value === '__reset__') {
      onResetSession()
      return
    }
    onOpenPopup(item.value as PopupId)
  }

  const triggerManualPrefix = (prefix: '/' | '@') => {
    const el = editorRef.current
    if (!el) return
    el.focus()
    const sel = window.getSelection()
    const textNode = document.createTextNode(prefix)
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0)
      range.deleteContents()
      range.insertNode(textNode)
      range.setStart(textNode, 1)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
    } else {
      el.appendChild(textNode)
      const range = document.createRange()
      range.setStart(textNode, 1)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
    detectActiveTrigger()
  }

  const handleFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files)
    if (!arr.length) return
    for (const f of arr) {
      setUploadingName(f.name)
      setUploadNote(null)
      try {
        const res = await onUploadAttachment(f)
        if (res.ok && res.path) {
          insertChipAtCaret('file', res.path)
          setUploadNote(`Attached ${res.path}`)
        } else {
          setUploadNote(`Upload failed: ${res.error || 'unknown error'}`)
        }
      } catch (e) {
        setUploadNote(`Upload error: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setUploadingName(null)
      }
    }
  }

  const serializePrompt = (): string => {
    const el = editorRef.current
    if (!el) return ''
    const parts: string[] = []
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.textContent || '')
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const elem = node as HTMLElement
        if (elem.dataset.filePath) {
          parts.push(`"/workspace/${elem.dataset.filePath}"`)
        } else if (elem.dataset.skillName) {
          parts.push(`(use skill "${elem.dataset.skillName}")`)
        } else if (elem.tagName === 'BR') {
          parts.push('\n')
        } else if (elem.tagName === 'DIV' || elem.tagName === 'P') {
          if (parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) parts.push('\n')
          elem.childNodes.forEach(walk)
        } else {
          elem.childNodes.forEach(walk)
        }
      }
    }
    el.childNodes.forEach(walk)
    return parts.join('').replace(/\u00A0/g, ' ').trim()
  }

  const handleSend = () => {
    const text = serializePrompt()
    if (!text || !podConnected || running) return
    // Handle direct slash command if typed and submitted straight with Enter
    const directCmd = builtinCommands.find((c) => `/${c.label}` === text.toLowerCase())
    if (directCmd) {
      if (editorRef.current) editorRef.current.innerHTML = ''
      setTrigger(null)
      acceptAutocomplete(directCmd)
      return
    }
    onDispatch(text)
    if (editorRef.current) editorRef.current.innerHTML = ''
    setTrigger(null)
    setUploadNote(null)
    onCloseAfterSend?.()
  }

  const showAutocomplete = trigger !== null && autocompleteItems.length > 0

  return (
    <div
      className={`flex-1 min-h-0 flex flex-col bg-[#050505] relative ${
        dragging ? 'ring-2 ring-inset ring-[#5CE1FF]' : ''
      }`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        if (e.dataTransfer.files?.length) void handleFiles(e.dataTransfer.files)
      }}
    >
      {/* Top Action Strip */}
      <div className="px-2.5 sm:px-3 py-2 border-b border-[#1E2633] bg-[#0D1016] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void handleFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-2 sm:px-2.5 py-1 text-[11px] font-mono-tabular border border-[#D96B16]/70 bg-[#140A04] text-[#FF9E4F] hover:border-[#FF7A1A] flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Paperclip className="w-3.5 h-3.5 shrink-0" />
            <span>Attach</span>
          </button>
          <button
            type="button"
            onClick={() => triggerManualPrefix('@')}
            className="px-2 sm:px-2.5 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#98A3B3] hover:text-[#7CE8FF] hover:border-[#5CE1FF]/60 flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <AtSign className="w-3.5 h-3.5 shrink-0" />
            <span>Ref</span>
          </button>
          <button
            type="button"
            onClick={() => triggerManualPrefix('/')}
            className="px-2 sm:px-2.5 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#98A3B3] hover:text-[#FF9E4F] hover:border-[#FF7A1A]/60 flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <span className="font-bold text-[#FF7A1A]">/</span>
            <span>Cmd</span>
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            if (editorRef.current) editorRef.current.innerHTML = ''
            setUploadNote(null)
            setTrigger(null)
          }}
          title="Clear input"
          aria-label="Clear input"
          className="p-1 text-[#677284] hover:text-[#FF6B6B] shrink-0 cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Upload / Drop Indicator Bar */}
      {(uploadingName || uploadNote) && (
        <div className="px-3 py-1.5 border-b border-[#1E2633] bg-[#091219] flex items-center gap-2 text-[11px] font-mono-tabular shrink-0">
          {uploadingName ? (
            <>
              <Loader2 className="w-3.5 h-3.5 text-[#5CE1FF] animate-spin shrink-0" />
              <span className="text-[#7CE8FF] truncate">Uploading {uploadingName} into /workspace/.cerberus/uploads/...</span>
            </>
          ) : (
            <>
              <CheckCircle2 className="w-3.5 h-3.5 text-[#22E58B] shrink-0" />
              <span className="text-[#52F5A8] truncate">{uploadNote}</span>
            </>
          )}
        </div>
      )}

      {/* Drag-and-Drop Rendered Scrollable Textbox + Inline Command/Ref Autocomplete */}
      <div className="flex-1 min-h-0 flex flex-col relative overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto p-3.5">
          <div
            ref={editorRef}
            contentEditable
            suppressContentEditableWarning
            onInput={detectActiveTrigger}
            onClick={detectActiveTrigger}
            onKeyUp={(e) => {
              if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
                detectActiveTrigger()
              }
            }}
            onKeyDown={(e) => {
              if (showAutocomplete) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setActiveIdx((i) => (i + 1) % autocompleteItems.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setActiveIdx((i) => (i - 1 + autocompleteItems.length) % autocompleteItems.length)
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  const picked = autocompleteItems[activeIdx]
                  if (picked) acceptAutocomplete(picked)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setTrigger(null)
                  return
                }
              }

              // Enter = send directive; Shift+Enter = newline
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                handleSend()
              }
            }}
            data-placeholder="Write directive... Press Enter to send (Shift+Enter for newline). Type / for commands & skills, @ to reference files, or drag & drop attachments."
            className="min-h-full w-full font-sans text-[14px] leading-relaxed text-[#E8ECF2] focus:outline-none whitespace-pre-wrap break-words empty:before:content-[attr(data-placeholder)] empty:before:text-[#5B6473] empty:before:pointer-events-none"
          />
        </div>

        {/* Sleek Command (`/`) & File Ref (`@`) Autocomplete Box */}
        {showAutocomplete && (
          <div
            role="listbox"
            aria-label={trigger.kind === '/' ? 'Commands and skills autocomplete' : 'Workspace file reference autocomplete'}
            className="mx-2.5 mb-2 border border-[#2C3545] bg-[#0B0E14]/98 shadow-[0_12px_36px_rgba(0,0,0,0.9)] max-h-[240px] overflow-y-auto shrink-0"
          >
            <div className="px-2.5 py-1 border-b border-[#1E2633] bg-[#0F131B] flex items-center justify-between text-[10px] font-mono-tabular text-[#7D8898]">
              <span>
                {trigger.kind === '/' ? 'COMMANDS · PROTOCOLS · SKILLS' : 'WORKSPACE FILE REFS (@)'}
              </span>
              <span>↑↓ · ENTER</span>
            </div>
            {autocompleteItems.map((item, idx) => {
              const active = idx === activeIdx
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    acceptAutocomplete(item)
                  }}
                  className={`w-full px-2.5 py-1.5 text-left flex items-center gap-2.5 transition-colors cursor-pointer ${
                    active ? 'bg-[#1D2432] text-[#F5F8FC]' : 'text-[#C8D1DE] hover:bg-[#141923]'
                  }`}
                >
                  <span className="shrink-0">{item.icon}</span>
                  <span className="font-mono-tabular text-[12px] font-bold text-[#F0F4FA] shrink-0">
                    {item.label}
                  </span>
                  <span className="text-[11.5px] text-[#7E8A9C] truncate min-w-0">
                    {item.description}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {dragging && (
          <div className="absolute inset-2 border-2 border-dashed border-[#5CE1FF] bg-[#051824]/90 flex items-center justify-center pointer-events-none">
            <span className="font-display text-sm font-bold tracking-[0.16em] text-[#7CE8FF]">
              DROP FILE TO APPEND INLINE
            </span>
          </div>
        )}
      </div>

      {/* Centered Single-Action Footer (DISPATCH only) */}
      <div className="px-3 py-2.5 border-t border-dashed border-[#D96B16]/55 bg-[#0A0603] flex items-center justify-center shrink-0">
        <button
          type="button"
          disabled={!podConnected || running || Boolean(uploadingName)}
          onClick={handleSend}
          className="px-8 py-2 bg-[#FF7A1A] text-[#000000] font-display text-xs font-bold tracking-[0.16em] hover:bg-[#FF9647] disabled:opacity-40 flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
        >
          <Send className="w-3.5 h-3.5 shrink-0" />
          <span>DISPATCH</span>
        </button>
      </div>
    </div>
  )
}
