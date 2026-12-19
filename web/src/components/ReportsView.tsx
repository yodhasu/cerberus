import { useEffect, useMemo, useState } from 'react'
import { ArrowUpDown, Download, ExternalLink, FileText, RefreshCw } from 'lucide-react'
import { ReportEntry } from '../types/cerberus'
import { SplitPane } from './SplitPane'

interface ReportsViewProps {
  reports: ReportEntry[]
  selectedReportPath: string | null
  onSelectReport: (path: string) => void
  onReadFile: (path: string) => Promise<{ output: string; isError?: boolean }>
  onOpenInEditor: (path: string) => void
  onRefreshReports: () => void
}

type ReportKind = 'pdf' | 'html' | 'image' | 'text'
type ReportSortKey = 'mtime-desc' | 'mtime-asc' | 'name-asc' | 'name-desc' | 'size-desc' | 'size-asc'

function detectReportKind(p: string | null): ReportKind {
  if (!p) return 'text'
  const ext = p.split('.').pop()?.toLowerCase() || ''
  if (ext === 'pdf') return 'pdf'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image'
  return 'text'
}

export function ReportsView({
  reports,
  selectedReportPath,
  onSelectReport,
  onReadFile,
  onOpenInEditor,
  onRefreshReports,
}: ReportsViewProps) {
  const [sortKey, setSortKey] = useState<ReportSortKey>('mtime-desc')

  const sortedReports = useMemo(() => {
    const copy = [...reports]
    copy.sort((a, b) => {
      switch (sortKey) {
        case 'mtime-asc':
          return a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name)
        case 'name-asc':
          return a.name.localeCompare(b.name)
        case 'name-desc':
          return b.name.localeCompare(a.name)
        case 'size-desc':
          return b.size - a.size || a.name.localeCompare(b.name)
        case 'size-asc':
          return a.size - b.size || a.name.localeCompare(b.name)
        case 'mtime-desc':
        default:
          return b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name)
      }
    })
    return copy
  }, [reports, sortKey])

  const activePath = selectedReportPath || sortedReports[0]?.path || null
  const kind = detectReportKind(activePath)
  const rawUrl = activePath ? `/api/files/raw?path=${encodeURIComponent(activePath)}` : ''

  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!activePath || kind !== 'text') {
      setContent('')
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void onReadFile(activePath).then((res) => {
      if (cancelled) return
      setContent(res.output || '')
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [activePath, kind, onReadFile])

  return (
    <SplitPane
      storageKey="cerberus:split:reports"
      defaultLeftPx={260}
      minLeftPx={170}
      maxLeftPx={520}
      className="bg-[#07090C]"
      leftClassName="bg-[#0A0D12]"
      left={
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-3 py-2 border-b border-[#1A212C] flex items-center justify-between text-[11px] font-mono-tabular text-[#8E98A8] shrink-0">
            <span>REPORTS ({sortedReports.length})</span>
            <button type="button" onClick={onRefreshReports} className="hover:text-[#F79A43] cursor-pointer" title="Refresh reports">
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>
          <div className="px-2 py-1 border-b border-[#151B24] flex items-center gap-1.5 text-[10.5px] font-mono-tabular text-[#8E98A8] shrink-0">
            <ArrowUpDown className="w-3 h-3 shrink-0 text-[#677284]" />
            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as ReportSortKey)}
              aria-label="Sort reports"
              className="flex-1 min-w-0 bg-[#050505] border border-[#1E2633] text-[10.5px] text-[#C4CDD8] px-1.5 py-0.5 focus:outline-none focus:border-[#FF7A1A]"
            >
              <option value="mtime-desc">Newest First</option>
              <option value="mtime-asc">Oldest First</option>
              <option value="name-asc">Name (A–Z)</option>
              <option value="name-desc">Name (Z–A)</option>
              <option value="size-desc">Size (Largest)</option>
              <option value="size-asc">Size (Smallest)</option>
            </select>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#151B24]">
            {sortedReports.length === 0 ? (
              <div className="p-4 text-xs font-mono-tabular text-[#677284]">
                No reports in <span className="text-[#98A3B3]">.cerberus/reports/</span> yet.
              </div>
            ) : (
              sortedReports.map((r) => (
                <button
                  key={r.path}
                  type="button"
                  onClick={() => onSelectReport(r.path)}
                  className={`w-full px-3 py-2 text-left text-xs font-mono-tabular flex flex-col gap-0.5 cursor-pointer ${
                    activePath === r.path
                      ? 'bg-[#10241B] text-[#49D698] border-l-2 border-[#49D698]'
                      : 'text-[#B8C2D0] hover:bg-[#10141C]'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{r.name}</span>
                  </div>
                  <div className="text-[10px] text-[#677284] pl-5 truncate">
                    {(r.size / 1024).toFixed(1)} KB{r.mtimeMs ? ` · ${new Date(r.mtimeMs).toLocaleDateString()}` : ''}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      }
      right={
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-4 py-2 border-b border-[#1E2633] bg-[#10141C] flex items-center justify-between gap-2 shrink-0">
            <span className="text-xs font-mono-tabular text-[#E6EAF0] truncate">
              {activePath || 'No report selected'}
            </span>
            {activePath && (
              <div className="flex items-center gap-1.5 shrink-0">
                {kind !== 'text' && rawUrl && (
                  <>
                    <a
                      href={rawUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="px-2.5 py-1 text-[11px] font-mono-tabular border border-[#38BDF8]/60 bg-[#061F2E] text-[#7CE8FF] hover:bg-[#0B2E45] flex items-center gap-1"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Open</span>
                    </a>
                    <a
                      href={rawUrl}
                      download
                      className="px-2.5 py-1 text-[11px] font-mono-tabular border border-[#263040] bg-[#0B0E13] text-[#C4CDD8] hover:border-[#FF7A1A] flex items-center gap-1"
                    >
                      <Download className="w-3 h-3" />
                      <span>Download</span>
                    </a>
                  </>
                )}
                {kind === 'text' && (
                  <button
                    type="button"
                    onClick={() => onOpenInEditor(activePath)}
                    className="px-2.5 py-1 text-[11px] font-mono-tabular border border-[#E87D24]/60 bg-[#1B1209] text-[#F79A43] hover:bg-[#26190D] flex items-center gap-1 cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Edit File</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {kind === 'pdf' && rawUrl ? (
            <div className="flex-1 min-h-0 flex flex-col bg-[#111]">
              <iframe
                key={rawUrl}
                title={activePath || 'PDF Report'}
                src={rawUrl}
                className="flex-1 w-full h-full min-h-[320px] border-0 bg-[#111]"
              />
            </div>
          ) : kind === 'html' && rawUrl ? (
            <iframe
              key={rawUrl}
              title={activePath || 'HTML Report'}
              src={rawUrl}
              sandbox="allow-scripts allow-same-origin"
              className="flex-1 w-full h-full min-h-[320px] border-0 bg-white"
            />
          ) : kind === 'image' && rawUrl ? (
            <div className="flex-1 min-h-0 overflow-auto p-6 flex items-center justify-center bg-[#080A0D]">
              <img src={rawUrl} alt={activePath || 'Report image'} className="max-w-full max-h-full object-contain border border-[#263040]" />
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto p-4 bg-[#07090C]">
              {loading ? (
                <div className="text-xs font-mono-tabular text-[#8E98A8]">Loading report...</div>
              ) : !activePath ? (
                <div className="text-xs font-mono-tabular text-[#677284]">
                  Select a report on the left to inspect it.
                </div>
              ) : (
                <pre className="font-mono-tabular text-xs leading-relaxed text-[#DDE3EC] whitespace-pre-wrap break-words">
                  {content}
                </pre>
              )}
            </div>
          )}
        </div>
      }
    />
  )
}
