import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Download,
  ExternalLink,
  Eye,
  FileCode,
  FilePlus,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  Save,
  Upload,
  X,
} from 'lucide-react'
import { TreeNode, WorkspaceConfigData } from '../types/cerberus'
import { SplitPane } from './SplitPane'

interface UploadProgress {
  phase: 'uploading' | 'processing'
  loaded: number
  total: number
  pct: number
}

interface FilesViewProps {
  tree: TreeNode[]
  treeStats: { fileCount: number; totalBytes: number }
  workspaceConfig: WorkspaceConfigData | null
  selectedPath: string
  onSelectPath: (path: string) => void
  onReadFile: (path: string) => Promise<{ output: string; isError?: boolean }>
  onWriteFile: (path: string, content: string) => Promise<{ output?: string; isError?: boolean; ok?: boolean; error?: string }>
  onUploadZip: (file: File, onProgress?: (p: UploadProgress) => void) => Promise<Record<string, unknown>>
  onUploadFile: (file: File, onProgress?: (p: UploadProgress) => void) => Promise<Record<string, unknown>>
  onRefreshTree: () => void
  onLoadDir?: (dirPath: string) => Promise<void>
  onOpenSettings: () => void
}

type FileKind = 'pdf' | 'image' | 'html' | 'binary' | 'text'
type FileSortKey = 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc' | 'size-desc' | 'size-asc'

function sortTreeNodes(nodes: TreeNode[], sortKey: FileSortKey): TreeNode[] {
  const copy = [...nodes]
  copy.sort((a, b) => {
    // Always keep directories above files
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
    switch (sortKey) {
      case 'name-desc':
        return b.name.localeCompare(a.name)
      case 'mtime-desc':
        return (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.name.localeCompare(b.name)
      case 'mtime-asc':
        return (a.mtimeMs ?? 0) - (b.mtimeMs ?? 0) || a.name.localeCompare(b.name)
      case 'size-desc':
        return (b.size ?? 0) - (a.size ?? 0) || a.name.localeCompare(b.name)
      case 'size-asc':
        return (a.size ?? 0) - (b.size ?? 0) || a.name.localeCompare(b.name)
      case 'name-asc':
      default:
        return a.name.localeCompare(b.name)
    }
  })
  return copy
}

function collectDirPaths(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type === 'dir') {
      out.push(n.path)
      if (n.children) collectDirPaths(n.children, out)
    }
  }
  return out
}

function detectFileKind(p: string): FileKind {
  const ext = p.split('.').pop()?.toLowerCase() || ''
  if (ext === 'pdf') return 'pdf'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image'
  if (['html', 'htm'].includes(ext)) return 'html'
  if (['docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'zip', 'tar', 'gz', 'exe', 'bin', 'mp4', 'mp3'].includes(ext)) {
    return 'binary'
  }
  return 'text'
}

function TreeList({
  nodes,
  depth,
  selectedPath,
  expandedDirs,
  loadingDirs,
  sortKey,
  onToggleDir,
  onSelect,
}: {
  nodes: TreeNode[]
  depth: number
  selectedPath: string
  expandedDirs: Set<string>
  loadingDirs: Set<string>
  sortKey: FileSortKey
  onToggleDir: (node: TreeNode) => void
  onSelect: (path: string) => void
}) {
  const ordered = useMemo(() => sortTreeNodes(nodes, sortKey), [nodes, sortKey])
  return (
    <>
      {ordered.map((n) => {
        const isExpanded = n.type === 'dir' && expandedDirs.has(n.path)
        const isLoading = n.type === 'dir' && loadingDirs.has(n.path)
        return (
          <div key={n.path}>
            {n.type === 'dir' ? (
              <>
                <button
                  type="button"
                  onClick={() => onToggleDir(n)}
                  style={{ paddingLeft: 6 + depth * 12 }}
                  className="w-full py-1 pr-2 text-left text-[11.5px] font-mono-tabular text-[#FF7A1A] hover:bg-[#10141C] flex items-center gap-1 truncate select-none cursor-pointer"
                >
                  {isLoading ? (
                    <Loader2 className="w-3 h-3 shrink-0 animate-spin text-[#8E98A8]" />
                  ) : isExpanded ? (
                    <ChevronDown className="w-3 h-3 shrink-0 text-[#8E98A8]" />
                  ) : (
                    <ChevronRight className="w-3 h-3 shrink-0 text-[#8E98A8]" />
                  )}
                  {isExpanded ? (
                    <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <Folder className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="truncate">{n.name}</span>
                </button>
                {isExpanded && n.children && n.children.length > 0 && (
                  <TreeList
                    nodes={n.children}
                    depth={depth + 1}
                    selectedPath={selectedPath}
                    expandedDirs={expandedDirs}
                    loadingDirs={loadingDirs}
                    sortKey={sortKey}
                    onToggleDir={onToggleDir}
                    onSelect={onSelect}
                  />
                )}
                {isExpanded && n.children && n.children.length === 0 && !isLoading && (
                  <div
                    style={{ paddingLeft: 24 + depth * 12 }}
                    className="py-0.5 text-[10.5px] font-mono-tabular text-[#535E70] italic"
                  >
                    (empty)
                  </div>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={() => onSelect(n.path)}
                style={{ paddingLeft: 20 + depth * 12 }}
                className={`w-full py-1 pr-2 text-left text-[11.5px] font-mono-tabular flex items-center gap-1.5 truncate cursor-pointer ${
                  selectedPath === n.path
                    ? 'bg-[#1D0F05] text-[#FF9E4F]'
                    : 'text-[#B8C2D0] hover:bg-[#10141C] hover:text-[#E6EAF0]'
                }`}
              >
                <FileCode className="w-3.5 h-3.5 shrink-0 text-[#677284]" />
                <span className="truncate">{n.name}</span>
              </button>
            )}
          </div>
        )
      })}
    </>
  )
}

export function FilesView({
  tree,
  treeStats,
  workspaceConfig,
  selectedPath,
  onSelectPath,
  onReadFile,
  onWriteFile,
  onUploadZip,
  onUploadFile,
  onRefreshTree,
  onLoadDir,
  onOpenSettings,
}: FilesViewProps) {
  const [pathInput, setPathInput] = useState(selectedPath)
  const [content, setContent] = useState('')
  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview')
  const [status, setStatus] = useState<'ready' | 'loading' | 'dirty' | 'saving' | 'saved' | 'error'>('ready')
  const [statusMsg, setStatusMsg] = useState('Select a file')
  const [sortKey, setSortKey] = useState<FileSortKey>('name-asc')
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set())
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set())

  const handleToggleDir = async (node: TreeNode) => {
    const isCurrentlyOpen = expandedDirs.has(node.path)
    if (isCurrentlyOpen) {
      setExpandedDirs((prev) => {
        const next = new Set(prev)
        next.delete(node.path)
        return next
      })
      return
    }
    setExpandedDirs((prev) => new Set(prev).add(node.path))
    if (node.children === undefined && node.hasChildren && onLoadDir) {
      setLoadingDirs((prev) => new Set(prev).add(node.path))
      try {
        await onLoadDir(node.path)
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev)
          next.delete(node.path)
          return next
        })
      }
    }
  }
  const [uploadState, setUploadState] = useState<{
    kind: 'zip' | 'file'
    fileName: string
    state: 'uploading' | 'processing' | 'done' | 'error'
    pct: number
    loaded: number
    total: number
    message: string
  } | null>(null)
  const zipInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const fmtMb = (b: number) => (b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(1)} MB` : `${(b / 1024).toFixed(1)} KB`)

  const runUpload = async (uploadKind: 'zip' | 'file', file: File) => {
    setUploadState({
      kind: uploadKind,
      fileName: file.name,
      state: 'uploading',
      pct: 0,
      loaded: 0,
      total: file.size || 1,
      message: `Uploading ${file.name} (${fmtMb(file.size)})...`,
    })
    try {
      const handler = uploadKind === 'zip' ? onUploadZip : onUploadFile
      const res = await handler(file, (p) => {
        setUploadState({
          kind: uploadKind,
          fileName: file.name,
          state: p.phase,
          pct: p.pct,
          loaded: p.loaded,
          total: p.total,
          message:
            p.phase === 'processing'
              ? uploadKind === 'zip'
                ? `Uploaded ${file.name} — extracting into /workspace...`
                : `Saving ${file.name} to /workspace...`
              : `Uploading ${file.name}: ${fmtMb(p.loaded)} / ${fmtMb(p.total)} (${p.pct}%)`,
        })
      })
      if (res && res.ok !== false) {
        const detail =
          uploadKind === 'zip' && typeof res.extractedFiles === 'number'
            ? `Extracted ${res.extractedFiles} files (${fmtMb(Number(res.totalBytes || 0))})`
            : `Saved ${String(res.path || file.name)} (${fmtMb(Number(res.bytes || file.size))})`
        setUploadState({
          kind: uploadKind,
          fileName: file.name,
          state: 'done',
          pct: 100,
          loaded: file.size,
          total: file.size || 1,
          message: detail,
        })
      } else {
        setUploadState({
          kind: uploadKind,
          fileName: file.name,
          state: 'error',
          pct: 0,
          loaded: 0,
          total: file.size || 1,
          message: typeof res?.error === 'string' ? res.error : `Upload failed for ${file.name}`,
        })
      }
    } catch (e) {
      setUploadState({
        kind: uploadKind,
        fileName: file.name,
        state: 'error',
        pct: 0,
        loaded: 0,
        total: file.size || 1,
        message: e instanceof Error ? e.message : String(e),
      })
    }
  }

  const kind = detectFileKind(pathInput)
  const rawUrl = pathInput.trim() ? `/api/files/raw?path=${encodeURIComponent(pathInput.trim())}` : ''

  const loadFile = async (p: string) => {
    if (!p) return
    setPathInput(p)
    const k = detectFileKind(p)
    if (k === 'pdf' || k === 'image' || k === 'binary') {
      setViewMode('preview')
      setStatus('ready')
      setStatusMsg(k.toUpperCase())
      return
    }
    if (k === 'html') setViewMode('preview')
    else setViewMode('code')

    setStatus('loading')
    setStatusMsg('Loading...')
    try {
      const res = await onReadFile(p)
      if (res.isError) {
        setContent('')
        setStatus('error')
        setStatusMsg(res.output || 'Read failed')
      } else {
        setContent(res.output ?? '')
        setStatus('ready')
        setStatusMsg('Loaded')
      }
    } catch (e) {
      setStatus('error')
      setStatusMsg(e instanceof Error ? e.message : 'Read failed')
    }
  }

  useEffect(() => {
    if (selectedPath) void loadFile(selectedPath)
  }, [selectedPath])

  const handleSave = async () => {
    const clean = pathInput.trim()
    if (!clean) return
    setStatus('saving')
    setStatusMsg('Saving...')
    const res = await onWriteFile(clean, content)
    if (res.isError || res.ok === false) {
      setStatus('error')
      setStatusMsg(res.output || res.error || 'Save failed')
    } else {
      onSelectPath(clean)
      setStatus('saved')
      setStatusMsg('Saved')
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#050505]">
      <div className="px-3 py-2 border-b border-[#1E2633] bg-[#0D1016] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0 text-[11px] font-mono-tabular">
          <span className="text-[#98A3B3] truncate max-w-[300px]" title={workspaceConfig?.workspaceRoot}>
            Root: <span className="text-[#E6EAF0]">{workspaceConfig?.workspaceRoot || '/workspace'}</span>
          </span>
          <button type="button" onClick={onOpenSettings} className="text-[#FF9E4F] hover:underline shrink-0 cursor-pointer">
            [Switch Folder]
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <input ref={zipInputRef} type="file" accept=".zip" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void runUpload('zip', f); e.target.value = '' }} />
          <input ref={fileInputRef} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void runUpload('file', f); e.target.value = '' }} />
          <button
            type="button"
            disabled={uploadState?.state === 'uploading' || uploadState?.state === 'processing'}
            onClick={() => zipInputRef.current?.click()}
            className="px-2 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#C4CDD8] hover:border-[#FF7A1A] disabled:opacity-50 flex items-center gap-1 cursor-pointer"
          >
            <Upload className="w-3 h-3" /><span>.zip</span>
          </button>
          <button
            type="button"
            disabled={uploadState?.state === 'uploading' || uploadState?.state === 'processing'}
            onClick={() => fileInputRef.current?.click()}
            className="px-2 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#C4CDD8] hover:border-[#FF7A1A] disabled:opacity-50 flex items-center gap-1 cursor-pointer"
          >
            <FilePlus className="w-3 h-3" /><span>Upload</span>
          </button>
          <button type="button" onClick={() => { window.location.href = '/api/workspace/export' }} className="px-2 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#C4CDD8] hover:border-[#FF7A1A] flex items-center gap-1 cursor-pointer">
            <Download className="w-3 h-3" /><span>Export</span>
          </button>
          <button type="button" onClick={onRefreshTree} className="px-2 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#C4CDD8] hover:border-[#FF7A1A] cursor-pointer" title="Refresh tree">
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
      </div>

      {uploadState && (
        <div
          className={`px-3 py-2 border-b text-[11px] font-mono-tabular shrink-0 space-y-1.5 ${
            uploadState.state === 'error'
              ? 'border-[#FF3B3B]/60 bg-[#1F0707] text-[#FF8A8A]'
              : uploadState.state === 'done'
                ? 'border-[#22E58B]/50 bg-[#051C12] text-[#52F5A8]'
                : 'border-[#38BDF8]/50 bg-[#061926] text-[#7CE8FF]'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {uploadState.state === 'error' ? (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[#FF3B3B]" />
              ) : uploadState.state === 'done' ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-[#22E58B]" />
              ) : (
                <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[#5CE1FF]" />
              )}
              <span className="truncate">{uploadState.message}</span>
            </div>
            {(uploadState.state === 'done' || uploadState.state === 'error') && (
              <button
                type="button"
                onClick={() => setUploadState(null)}
                className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
                title="Dismiss"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {(uploadState.state === 'uploading' || uploadState.state === 'processing') && (
            <div className="w-full h-1.5 bg-[#0D1117] border border-[#1E2633] overflow-hidden">
              <div
                className={`h-full transition-all duration-150 ${
                  uploadState.state === 'processing' ? 'bg-[#38BDF8] animate-pulse w-full' : 'bg-[#FF7A1A]'
                }`}
                style={uploadState.state === 'uploading' ? { width: `${uploadState.pct}%` } : undefined}
              />
            </div>
          )}
        </div>
      )}

      <SplitPane
        storageKey="cerberus:split:files"
        defaultLeftPx={260}
        minLeftPx={170}
        maxLeftPx={540}
        leftClassName="bg-[#090B0F]"
        left={
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="px-2.5 py-1.5 border-b border-[#1A212C] text-[10.5px] font-mono-tabular text-[#677284] flex items-center justify-between gap-1 shrink-0">
              <span>FILES ({treeStats.fileCount})</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  title="Expand loaded folders"
                  onClick={() => setExpandedDirs(new Set(collectDirPaths(tree)))}
                  className="p-0.5 text-[#8E98A8] hover:text-[#FF7A1A] cursor-pointer"
                >
                  <ChevronsUpDown className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  title="Collapse all folders"
                  onClick={() => setExpandedDirs(new Set())}
                  className="p-0.5 text-[#8E98A8] hover:text-[#FF7A1A] cursor-pointer"
                >
                  <ChevronsDownUp className="w-3 h-3" />
                </button>
                <span className="text-[10px]">{(treeStats.totalBytes / 1024).toFixed(0)}KB</span>
              </div>
            </div>
            <div className="px-2 py-1 border-b border-[#151B24] flex items-center gap-1.5 text-[10.5px] font-mono-tabular text-[#8E98A8] shrink-0">
              <ArrowUpDown className="w-3 h-3 shrink-0 text-[#677284]" />
              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as FileSortKey)}
                aria-label="Sort files"
                className="flex-1 min-w-0 bg-[#050505] border border-[#1E2633] text-[10.5px] text-[#C4CDD8] px-1.5 py-0.5 focus:outline-none focus:border-[#FF7A1A]"
              >
                <option value="name-asc">Name (A–Z)</option>
                <option value="name-desc">Name (Z–A)</option>
                <option value="mtime-desc">Modified (Newest)</option>
                <option value="mtime-asc">Modified (Oldest)</option>
                <option value="size-desc">Size (Largest)</option>
                <option value="size-asc">Size (Smallest)</option>
              </select>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto py-1">
              {tree.length === 0 ? (
                <div className="px-3 py-4 text-xs font-mono-tabular text-[#677284]">Workspace is empty.</div>
              ) : (
                <TreeList
                  nodes={tree}
                  depth={0}
                  selectedPath={selectedPath}
                  expandedDirs={expandedDirs}
                  loadingDirs={loadingDirs}
                  sortKey={sortKey}
                  onToggleDir={(n) => void handleToggleDir(n)}
                  onSelect={(p) => {
                    onSelectPath(p)
                    void loadFile(p)
                  }}
                />
              )}
            </div>
          </div>
        }
        right={
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="px-3 py-2 border-b border-[#1E2633] bg-[#0D1117] flex items-center gap-2 shrink-0">
              <input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                placeholder="path/to/file.ts"
                className="flex-1 min-w-0 px-2.5 py-1 bg-[#050505] border border-[#263040] font-mono-tabular text-xs text-[#E6EAF0] focus:border-[#FF7A1A] focus:outline-none"
              />
              {kind === 'html' && (
                <button
                  type="button"
                  onClick={() => setViewMode((m) => (m === 'preview' ? 'code' : 'preview'))}
                  className="px-2 py-1 text-[11px] font-mono-tabular border border-[#38BDF8]/60 bg-[#061F2E] text-[#7CE8FF] flex items-center gap-1 cursor-pointer"
                >
                  <Eye className="w-3 h-3" />
                  <span>{viewMode === 'preview' ? 'Code' : 'Render'}</span>
                </button>
              )}
              {rawUrl && (kind === 'pdf' || kind === 'image' || kind === 'html' || kind === 'binary') && (
                <>
                  <a
                    href={rawUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="px-2 py-1 text-[11px] font-mono-tabular border border-[#263040] text-[#C4CDD8] hover:border-[#FF7A1A] flex items-center gap-1"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Open</span>
                  </a>
                  <a
                    href={rawUrl}
                    download
                    className="px-2 py-1 text-[11px] font-mono-tabular border border-[#263040] text-[#C4CDD8] hover:border-[#FF7A1A] flex items-center gap-1"
                  >
                    <Download className="w-3 h-3" />
                    <span>Save</span>
                  </a>
                </>
              )}
              <span className="text-[10.5px] font-mono-tabular px-2 py-0.5 border border-[#263040] text-[#8E98A8] shrink-0">
                {statusMsg}
              </span>
              {(kind === 'text' || (kind === 'html' && viewMode === 'code')) && (
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  className="px-2.5 py-1 bg-[#FF7A1A] text-[#000000] font-display text-xs font-bold tracking-wider hover:bg-[#FF9647] flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>SAVE</span>
                </button>
              )}
            </div>

            {kind === 'pdf' && rawUrl ? (
              <div className="flex-1 min-h-0 flex flex-col bg-[#111]">
                <iframe
                  key={rawUrl}
                  title={pathInput}
                  src={rawUrl}
                  className="flex-1 w-full h-full min-h-[320px] border-0 bg-[#111]"
                />
              </div>
            ) : kind === 'image' && rawUrl ? (
              <div className="flex-1 min-h-0 overflow-auto p-6 flex items-center justify-center bg-[#080A0D]">
                <img src={rawUrl} alt={pathInput} className="max-w-full max-h-full object-contain border border-[#263040]" />
              </div>
            ) : kind === 'html' && viewMode === 'preview' && rawUrl ? (
              <iframe title={pathInput} src={rawUrl} sandbox="allow-scripts allow-same-origin" className="flex-1 w-full bg-white" />
            ) : kind === 'binary' && rawUrl ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3 bg-[#050505]">
                <div className="font-display text-sm font-bold text-[#FF9E4F]">{pathInput}</div>
                <p className="text-xs font-mono-tabular text-[#8E98A8] max-w-md">
                  Binary document ({pathInput.split('.').pop()?.toUpperCase()}). Open or download directly from the workspace pod.
                </p>
                <a
                  href={rawUrl}
                  download
                  className="px-4 py-2 bg-[#FF7A1A] text-[#000000] font-display text-xs font-bold tracking-wider inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>DOWNLOAD / OPEN FILE</span>
                </a>
              </div>
            ) : (
              <textarea
                value={content}
                onChange={(e) => {
                  setContent(e.target.value)
                  setStatus('dirty')
                  setStatusMsg('Unsaved *')
                }}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault()
                    void handleSave()
                  }
                }}
                spellCheck={false}
                placeholder="Select any file (code, markdown, PDF, image, HTML slides, docx/pptx) from /workspace."
                className="flex-1 min-h-0 w-full overflow-y-auto p-3.5 bg-[#050505] text-[#E6EAF0] font-mono-tabular text-xs leading-relaxed resize-none focus:outline-none"
              />
            )}
          </div>
        }
      />
    </div>
  )
}
