import { useEffect, useState } from 'react'
import { Download, ExternalLink, FileText, RefreshCw } from 'lucide-react'

interface ReportsViewProps {
  flatFiles: Array<{ name: string; path: string; size?: number }>
  selectedReportPath: string | null
  onSelectReport: (path: string) => void
  onReadFile: (path: string) => Promise<{ output: string; isError?: boolean }>
  onOpenInEditor: (path: string) => void
  onRefreshTree: () => void
}

type ReportKind = 'pdf' | 'html' | 'image' | 'text'

function detectReportKind(p: string | null): ReportKind {
  if (!p) return 'text'
  const ext = p.split('.').pop()?.toLowerCase() || ''
  if (ext === 'pdf') return 'pdf'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image'
  return 'text'
}

export function ReportsView({
  flatFiles,
  selectedReportPath,
  onSelectReport,
  onReadFile,
  onOpenInEditor,
  onRefreshTree,
}: ReportsViewProps) {
  const reports = flatFiles.filter((f) => {
    const norm = f.path.replace(/\\/g, '/').toLowerCase()
    return norm.includes('.cerberus/reports/') || (norm.endsWith('.md') && norm.includes('report'))
  })

  const activePath = selectedReportPath || reports[0]?.path || null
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
    <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[240px_1fr] bg-[#07090C] overflow-hidden">
      <div className="border-b md:border-b-0 md:border-r border-[#1E2633] bg-[#0A0D12] flex flex-col max-h-[170px] md:max-h-none">
        <div className="px-3 py-2 border-b border-[#1A212C] flex items-center justify-between text-[11px] font-mono-tabular text-[#8E98A8]">
          <span>REPORTS ({reports.length})</span>
          <button type="button" onClick={onRefreshTree} className="hover:text-[#F79A43] cursor-pointer">
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-[#151B24]">
          {reports.length === 0 ? (
            <div className="p-4 text-xs font-mono-tabular text-[#677284]">
              No reports in <span className="text-[#98A3B3]">.cerberus/reports/</span> yet.
            </div>
          ) : (
            reports.map((r) => (
              <button
                key={r.path}
                type="button"
                onClick={() => onSelectReport(r.path)}
                className={`w-full px-3 py-2.5 text-left text-xs font-mono-tabular flex items-center gap-2 cursor-pointer ${
                  activePath === r.path
                    ? 'bg-[#10241B] text-[#49D698] border-l-2 border-[#49D698]'
                    : 'text-[#B8C2D0] hover:bg-[#10141C]'
                }`}
              >
                <FileText className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{r.name}</span>
              </button>
            ))
          )}
        </div>
      </div>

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
              className="flex-1 w-full h-full min-h-[420px] border-0 bg-[#111]"
            />
          </div>
        ) : kind === 'html' && rawUrl ? (
          <iframe
            key={rawUrl}
            title={activePath || 'HTML Report'}
            src={rawUrl}
            sandbox="allow-scripts allow-same-origin"
            className="flex-1 w-full h-full min-h-[420px] border-0 bg-white"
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
    </div>
  )
}
