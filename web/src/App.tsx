import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { BootSequence } from './components/BootSequence'
import { InputWindow } from './components/InputWindow'
import { MonitorView } from './components/MonitorView'
import { NaviWindow } from './components/NaviWindow'
import { OutputPanel } from './components/OutputPanel'
import { SessionsView } from './components/SessionsView'
import { TracePanel } from './components/TracePanel'
import { useCerberusBackend } from './hooks/useCerberusBackend'
import { BrainId, PopupId } from './types/cerberus'

const FilesView = lazy(() => import('./components/FilesView').then((m) => ({ default: m.FilesView })))
const ProtocolView = lazy(() => import('./components/ProtocolView').then((m) => ({ default: m.ProtocolView })))
const ReportsView = lazy(() => import('./components/ReportsView').then((m) => ({ default: m.ReportsView })))
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })))
const SkillsMcpView = lazy(() => import('./components/SkillsMcpView').then((m) => ({ default: m.SkillsMcpView })))
const TelemetryView = lazy(() => import('./components/TelemetryView').then((m) => ({ default: m.TelemetryView })))
const TerminalView = lazy(() => import('./components/TerminalView').then((m) => ({ default: m.TerminalView })))

const POPUP_FALLBACK = (
  <div className="flex-1 flex items-center justify-center bg-[#06080B] text-xs font-mono-tabular text-[#8E98A8]">
    Loading module...
  </div>
)

export default function App() {
  const backend = useCerberusBackend()

  // Show retro CRT boot diagnostics on every fresh harness launch (skipped only if already completed for this bootId in this tab)
  const [bootDismissed, setBootDismissed] = useState(false)
  const [justEnteredMain, setJustEnteredMain] = useState(false)

  useEffect(() => {
    const bid = backend.bootState?.bootId
    if (!bid) return
    try {
      if (window.sessionStorage.getItem(`cerberus:booted:${bid}`) === '1') {
        setBootDismissed(true)
      }
    } catch {
      // ignore
    }
  }, [backend.bootState?.bootId])

  const handleBootComplete = useCallback(() => {
    const bid = backend.bootState?.bootId
    if (bid) {
      try {
        window.sessionStorage.setItem(`cerberus:booted:${bid}`, '1')
      } catch {
        // ignore
      }
    }
    setBootDismissed(true)
    setJustEnteredMain(true)
    void backend.refreshAll()
  }, [backend])

  // Single-brain base screen: all Copland OS / NAVI popups start closed by default
  const [windowOrder, setWindowOrder] = useState<PopupId[]>([])
  const [hasUnreadOutput, setHasUnreadOutput] = useState(false)
  const [selectedInspectBrain, setSelectedInspectBrain] = useState<BrainId | 'all'>('cerberus-1')
  const [selectedFilePath, setSelectedFilePath] = useState('')
  const [selectedReportPath, setSelectedReportPath] = useState<string | null>(null)

  const openPopups = new Set<PopupId>(windowOrder)
  const focusedPopup: PopupId | null = windowOrder.length > 0 ? windowOrder[windowOrder.length - 1]! : null

  const prevRunningRef = useRef(false)
  useEffect(() => {
    if (prevRunningRef.current && !backend.running && !windowOrder.includes('output')) {
      setHasUnreadOutput(true)
    }
    prevRunningRef.current = backend.running
  }, [backend.running, windowOrder])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && windowOrder.length > 0) {
        setWindowOrder((prev) => prev.slice(0, -1))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [windowOrder.length])

  const openOrFocusPopup = useCallback((id: PopupId) => {
    if (id === 'output') setHasUnreadOutput(false)
    setWindowOrder((prev) => [...prev.filter((w) => w !== id), id])
  }, [])

  const closePopup = useCallback((id: PopupId) => {
    setWindowOrder((prev) => prev.filter((w) => w !== id))
  }, [])

  const togglePopup = useCallback((id: PopupId) => {
    setWindowOrder((prev) => {
      const isOpen = prev.includes(id)
      const isTop = prev[prev.length - 1] === id
      if (isOpen && isTop) return prev.filter((w) => w !== id)
      if (id === 'output') setHasUnreadOutput(false)
      return [...prev.filter((w) => w !== id), id]
    })
  }, [])

  const handleNexusClick = useCallback(() => {
    if (windowOrder.length > 0) setWindowOrder([])
    else openOrFocusPopup('output')
  }, [openOrFocusPopup, windowOrder.length])

  const handleOpenTraceForBrain = useCallback(
    (brain: BrainId | 'all') => {
      setSelectedInspectBrain(brain)
      openOrFocusPopup('trace')
    },
    [openOrFocusPopup],
  )

  const handleOpenReport = useCallback(
    (reportPath: string) => {
      setSelectedReportPath(reportPath)
      openOrFocusPopup('reports')
    },
    [openOrFocusPopup],
  )

  const handleOpenFile = useCallback(
    (filePath: string) => {
      setSelectedFilePath(filePath)
      openOrFocusPopup('files')
    },
    [openOrFocusPopup],
  )

  const handleOpenFileFromTrace = useCallback(
    (filePath: string) => {
      if (filePath.replace(/\\/g, '/').includes('.cerberus/reports/')) handleOpenReport(filePath)
      else handleOpenFile(filePath)
    },
    [handleOpenFile, handleOpenReport],
  )

  const getZIndex = (id: PopupId) => {
    const idx = windowOrder.indexOf(id)
    return idx === -1 ? 20 : 30 + idx
  }

  const inspectedUnit = selectedInspectBrain !== 'all' ? backend.brains[selectedInspectBrain] : null
  const traceActive =
    inspectedUnit?.status === 'working' || (selectedInspectBrain === 'all' && backend.activeWorkingBrain !== null)

  const allMcpStatuses = [
    ...backend.mcpServers.map((s) => s.status),
    ...backend.engineConnectors.map((c) => c.status),
  ]
  const mcpTotalCount = backend.mcpServers.length + backend.engineConnectors.length
  const mcpConnectingCount = allMcpStatuses.filter((s) => s === 'connecting').length
  const mcpFailedCount = allMcpStatuses.filter((s) => s === 'failed').length
  const mcpNeedsAuthCount = allMcpStatuses.filter((s) => s === 'needs-auth').length

  return (
    <div className={`h-[100dvh] w-full bg-[#000000] text-[#E8ECF2] overflow-hidden ${justEnteredMain ? 'animate-crt-flicker-in' : ''}`}>
      {!bootDismissed && (
        <BootSequence
          boot={backend.bootState}
          preloadChecks={backend.preloadChecks}
          preloadReady={backend.preloadReady}
          onComplete={handleBootComplete}
          onRetry={() => void backend.recheckBoot()}
        />
      )}
      <MonitorView
        sessionId={backend.sessionId}
        engine={backend.engine}
        running={backend.running}
        pod={backend.pod}
        claudeAuth={backend.claudeAuth}
        skillsCount={backend.skillsCount}
        mcpCount={mcpTotalCount}
        mcpConnectingCount={mcpConnectingCount}
        mcpFailedCount={mcpFailedCount}
        mcpNeedsAuthCount={mcpNeedsAuthCount}
        stats={backend.stats}
        credits={backend.credits}
        relaySettings={backend.relaySettings}
        workspaceConfig={backend.workspaceConfig}
        brains={backend.brains}
        phase={backend.relayPhase}
        turns={backend.turns}
        flatFiles={backend.flatFiles}
        activeBusEdge={backend.activeBusEdge}
        selectedInspectBrain={selectedInspectBrain}
        openPopups={openPopups}
        hasUnreadOutput={hasUnreadOutput}
        onOpenPopup={openOrFocusPopup}
        onTogglePopup={togglePopup}
        onSelectBrain={(id) => handleOpenTraceForBrain(id)}
        onNexusClick={handleNexusClick}
        onAbortTurn={backend.abortTurn}
        onClaudeLogin={() => void backend.claudeLogin()}
        onOpenFile={handleOpenFile}
        onOpenReport={handleOpenReport}
      />

      {/* COPLAND OS POPUP: 3:4 Ratio Drag-and-Drop Input Composer (#2b) */}
      <NaviWindow
        id="input"
        title="DIRECTIVE INPUT"
        subtitle="3:4 composer"
        accent="amber"
        isOpen={openPopups.has('input')}
        isFocused={focusedPopup === 'input'}
        isTopMobileWindow={focusedPopup === 'input'}
        zIndex={getZIndex('input')}
        defaultPosition={{ x: 430, y: 70 }}
        defaultSize={{ width: 450, height: 600 }}
        minSize={{ width: 330, height: 420 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <InputWindow
          podConnected={backend.pod.connected}
          running={backend.running}
          flatFiles={backend.flatFiles}
          onUploadAttachment={backend.uploadAttachment}
          onDispatch={(text) => void backend.dispatchDirective(text)}
          onOpenPopup={openOrFocusPopup}
          onResetSession={() => void backend.resetSession()}
          onCloseAfterSend={() => closePopup('input')}
        />
      </NaviWindow>

      {/* COPLAND OS POPUP: Protocol Runner & Generator (#2c) */}
      <NaviWindow
        id="protocol"
        title="PROTOCOL // SKILL AUTOMATION"
        subtitle="run or synthesize repeatable workflows"
        accent="amber"
        isOpen={openPopups.has('protocol')}
        isFocused={focusedPopup === 'protocol'}
        isTopMobileWindow={focusedPopup === 'protocol'}
        zIndex={getZIndex('protocol')}
        defaultPosition={{ x: 240, y: 66 }}
        defaultSize={{ width: 820, height: 560 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <Suspense fallback={POPUP_FALLBACK}>
          <ProtocolView
            sessionId={backend.sessionId}
            podConnected={backend.pod.connected}
            running={backend.running}
            onUploadAttachment={backend.uploadAttachment}
            onDispatch={(text) => void backend.dispatchDirective(text)}
            onCloseAfterRun={() => closePopup('protocol')}
          />
        </Suspense>
      </NaviWindow>

      {/* COPLAND OS POPUP: Skills & MCP Config (#4) */}
      <NaviWindow
        id="capabilities"
        title="SKILLS & MCP // CAPABILITIES"
        subtitle={`${backend.skillsCount} skills · ${mcpTotalCount} MCP`}
        accent="cyan"
        isOpen={openPopups.has('capabilities')}
        isFocused={focusedPopup === 'capabilities'}
        isTopMobileWindow={focusedPopup === 'capabilities'}
        zIndex={getZIndex('capabilities')}
        defaultPosition={{ x: 180, y: 62 }}
        defaultSize={{ width: 860, height: 560 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <Suspense fallback={POPUP_FALLBACK}>
          <SkillsMcpView liveServers={backend.mcpServers} liveConnectors={backend.engineConnectors} />
        </Suspense>
      </NaviWindow>

      {/* COPLAND OS POPUP: NAVI Live Trace Inspector */}
      <NaviWindow
        id="trace"
        title="NAVI // LIVE TRACE INSPECTOR"
        subtitle={inspectedUnit ? `[${inspectedUnit.shortCode}: ${inspectedUnit.status.toUpperCase()}]` : '[ALL UNITS]'}
        accent={traceActive ? 'cyan' : 'amber'}
        isOpen={openPopups.has('trace')}
        isFocused={focusedPopup === 'trace'}
        isTopMobileWindow={focusedPopup === 'trace'}
        zIndex={getZIndex('trace')}
        defaultPosition={{ x: 520, y: 82 }}
        defaultSize={{ width: 640, height: 470 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <TracePanel
          selectedBrain={selectedInspectBrain}
          onSelectBrain={setSelectedInspectBrain}
          brains={backend.brains}
          traces={backend.traces}
          activeWorkingBrain={backend.activeWorkingBrain}
          onOpenFilePath={handleOpenFileFromTrace}
        />
      </NaviWindow>

      {/* COPLAND OS POPUP: Output Unit Dispatch Feed */}
      <NaviWindow
        id="output"
        title="OUTPUT UNIT // DISPATCH FEED"
        subtitle={`${backend.turns.length} turns`}
        accent={hasUnreadOutput ? 'emerald' : 'amber'}
        isOpen={openPopups.has('output')}
        isFocused={focusedPopup === 'output'}
        isTopMobileWindow={focusedPopup === 'output'}
        zIndex={getZIndex('output')}
        defaultPosition={{ x: 740, y: 46 }}
        defaultSize={{ width: 520, height: 560 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <OutputPanel
          turns={backend.turns}
          isRelayRunning={backend.running}
          onOpenReport={handleOpenReport}
          onOpenFile={handleOpenFile}
          onInspectBrain={handleOpenTraceForBrain}
        />
      </NaviWindow>

      {/* COPLAND OS POPUP: Telemetry & Quotas */}
      <NaviWindow
        id="telemetry"
        title="TELEMETRY & QUOTAS"
        subtitle={`SID ${backend.sessionId.slice(0, 8)}`}
        accent="amber"
        isOpen={openPopups.has('telemetry')}
        isFocused={focusedPopup === 'telemetry'}
        isTopMobileWindow={focusedPopup === 'telemetry'}
        zIndex={getZIndex('telemetry')}
        defaultPosition={{ x: 200, y: 42 }}
        defaultSize={{ width: 880, height: 590 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <Suspense fallback={POPUP_FALLBACK}>
          <TelemetryView
            sessionId={backend.sessionId}
            engine={backend.engine}
            pod={backend.pod}
            claudeAuth={backend.claudeAuth}
            stats={backend.stats}
            credits={backend.credits}
            guardStats={backend.guardStats}
            relaySettings={backend.relaySettings}
            workspaceConfig={backend.workspaceConfig}
            brains={backend.brains}
            onOpenSettings={() => openOrFocusPopup('settings')}
            onPrewarm={() => void backend.prewarmStandbys()}
            onSendDirective={(text) => {
              backend.dispatchDirective(text)
              closePopup('telemetry')
            }}
          />
        </Suspense>
      </NaviWindow>

      {/* COPLAND OS POPUP: Workspace Files + Binary/PDF/Slide Viewer (#1) */}
      <NaviWindow
        id="files"
        title="WORKSPACE FILES // VIEWER"
        subtitle={backend.workspaceConfig?.workspaceRoot || '/workspace'}
        accent="cyan"
        isOpen={openPopups.has('files')}
        isFocused={focusedPopup === 'files'}
        isTopMobileWindow={focusedPopup === 'files'}
        zIndex={getZIndex('files')}
        defaultPosition={{ x: 76, y: 44 }}
        defaultSize={{ width: 920, height: 590 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <Suspense fallback={POPUP_FALLBACK}>
          <FilesView
            tree={backend.tree}
            treeStats={backend.treeStats}
            workspaceConfig={backend.workspaceConfig}
            selectedPath={selectedFilePath}
            onSelectPath={setSelectedFilePath}
            onReadFile={backend.readFile}
            onWriteFile={backend.writeFile}
            onUploadZip={backend.uploadZip}
            onUploadFile={backend.uploadFile}
            onRefreshTree={() => void backend.refreshTree()}
            onLoadDir={backend.loadTreeSubdir}
            onOpenSettings={() => openOrFocusPopup('settings')}
          />
        </Suspense>
      </NaviWindow>

      {/* COPLAND OS POPUP: RCA Reports */}
      <NaviWindow
        id="reports"
        title="RCA REPORTS"
        subtitle=".cerberus/reports"
        accent="emerald"
        isOpen={openPopups.has('reports')}
        isFocused={focusedPopup === 'reports'}
        isTopMobileWindow={focusedPopup === 'reports'}
        zIndex={getZIndex('reports')}
        defaultPosition={{ x: 130, y: 58 }}
        defaultSize={{ width: 860, height: 550 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <Suspense fallback={POPUP_FALLBACK}>
          <ReportsView
            reports={backend.reports}
            selectedReportPath={selectedReportPath}
            onSelectReport={setSelectedReportPath}
            onReadFile={backend.readFile}
            onOpenInEditor={handleOpenFile}
            onRefreshReports={() => void backend.refreshReports()}
          />
        </Suspense>
      </NaviWindow>

      {/* COPLAND OS POPUP: Isolated Pod Terminal */}
      <NaviWindow
        id="terminal"
        title="POD TERMINAL"
        subtitle={backend.pod.isolationMode || 'isolated'}
        accent="amber"
        isOpen={openPopups.has('terminal')}
        isFocused={focusedPopup === 'terminal'}
        isTopMobileWindow={focusedPopup === 'terminal'}
        zIndex={getZIndex('terminal')}
        defaultPosition={{ x: 170, y: 76 }}
        defaultSize={{ width: 760, height: 480 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        {openPopups.has('terminal') && (
          <Suspense fallback={POPUP_FALLBACK}>
            <TerminalView
              pod={backend.pod}
              workspaceConfig={backend.workspaceConfig}
            />
          </Suspense>
        )}
      </NaviWindow>

      {/* COPLAND OS POPUP: Shared Sessions */}
      <NaviWindow
        id="sessions"
        title="SHARED SESSIONS"
        subtitle={`${backend.sessions.length} saved`}
        accent="amber"
        isOpen={openPopups.has('sessions')}
        isFocused={focusedPopup === 'sessions'}
        isTopMobileWindow={focusedPopup === 'sessions'}
        zIndex={getZIndex('sessions')}
        defaultPosition={{ x: 240, y: 66 }}
        defaultSize={{ width: 520, height: 460 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <SessionsView
          activeSessionId={backend.sessionId}
          running={backend.running}
          sessions={backend.sessions}
          onSwitchSession={(id) => void backend.switchSession(id)}
          onResetSession={() => void backend.resetSession()}
          onDeleteSession={backend.deleteSession}
          onRefresh={() => void backend.refreshAll()}
        />
      </NaviWindow>

      {/* COPLAND OS POPUP: Harness Settings & Local Workspace Picker */}
      <NaviWindow
        id="settings"
        title="HARNESS SETTINGS // SYSTEM CONFIG"
        subtitle={`engine: ${backend.engine}`}
        accent="amber"
        isOpen={openPopups.has('settings')}
        isFocused={focusedPopup === 'settings'}
        isTopMobileWindow={focusedPopup === 'settings'}
        zIndex={getZIndex('settings')}
        defaultPosition={{ x: 96, y: 36 }}
        defaultSize={{ width: 940, height: 610 }}
        onFocus={openOrFocusPopup}
        onClose={closePopup}
      >
        <Suspense fallback={POPUP_FALLBACK}>
          <SettingsView
            relaySettings={backend.relaySettings}
            workspaceConfig={backend.workspaceConfig}
            onSaveSettings={backend.saveRelaySettings}
            onPrewarm={backend.prewarmStandbys}
            onSelectWorkspace={backend.selectWorkspace}
            onBrowseWorkspace={backend.browseWorkspace}
          />
        </Suspense>
      </NaviWindow>
    </div>
  )
}
