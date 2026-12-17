import React, { useEffect, useRef, useState } from 'react'
import { GripHorizontal, Maximize2, Minimize2, Minus, X } from 'lucide-react'
import { PopupId } from '../types/cerberus'

interface NaviWindowProps {
  id: PopupId
  title: string
  subtitle?: string
  accent?: 'amber' | 'cyan' | 'emerald' | 'idle'
  isOpen: boolean
  isFocused: boolean
  isTopMobileWindow: boolean
  zIndex: number
  defaultPosition: { x: number; y: number }
  defaultSize: { width: number; height: number }
  minSize?: { width: number; height: number }
  onFocus: (id: PopupId) => void
  onClose: (id: PopupId) => void
  children: React.ReactNode
}

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

function loadSavedGeom(
  id: PopupId,
  fallbackPos: { x: number; y: number },
  fallbackSize: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  try {
    const raw = window.localStorage.getItem(`cerberus:win:${id}`)
    if (!raw) return { ...fallbackPos, ...fallbackSize }
    const p = JSON.parse(raw) as Partial<{ x: number; y: number; width: number; height: number }>
    if (
      typeof p.x === 'number' &&
      typeof p.y === 'number' &&
      typeof p.width === 'number' &&
      typeof p.height === 'number'
    ) {
      return { x: p.x, y: p.y, width: p.width, height: p.height }
    }
  } catch {
    // ignore
  }
  return { ...fallbackPos, ...fallbackSize }
}

export function NaviWindow({
  id,
  title,
  subtitle,
  accent = 'idle',
  isOpen,
  isFocused,
  isTopMobileWindow,
  zIndex,
  defaultPosition,
  defaultSize,
  minSize = { width: 320, height: 260 },
  onFocus,
  onClose,
  children,
}: NaviWindowProps) {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  )
  const [minimized, setMinimized] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [geom, setGeom] = useState(() => loadSavedGeom(id, defaultPosition, defaultSize))

  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null)
  const resizeRef = useRef<{
    dir: ResizeDir
    startX: number
    startY: number
    origX: number
    origY: number
    origW: number
    origH: number
  } | null>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem(`cerberus:win:${id}`, JSON.stringify(geom))
    } catch {
      // ignore
    }
  }, [id, geom])

  useEffect(() => {
    const clampToViewport = () => {
      const desktopNow = window.innerWidth >= 768
      setIsDesktop(desktopNow)
      if (desktopNow) {
        setGeom((prev) => {
          const w = Math.min(prev.width, window.innerWidth - 28)
          const h = Math.min(prev.height, window.innerHeight - 90)
          return {
            width: Math.max(minSize.width, w),
            height: Math.max(minSize.height, h),
            x: Math.min(Math.max(14, prev.x), Math.max(14, window.innerWidth - w - 14)),
            y: Math.min(Math.max(16, prev.y), Math.max(16, window.innerHeight - 84)),
          }
        })
      }
    }
    clampToViewport()
    window.addEventListener('resize', clampToViewport)
    return () => window.removeEventListener('resize', clampToViewport)
  }, [minSize.height, minSize.width])

  useEffect(() => {
    if (isOpen && isFocused && minimized) setMinimized(false)
  }, [isOpen, isFocused, minimized])

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      if (!isDesktop || maximized) return
      if (dragRef.current) {
        const dx = e.clientX - dragRef.current.startX
        const dy = e.clientY - dragRef.current.startY
        setGeom((prev) => {
          const maxX = Math.max(14, window.innerWidth - prev.width - 14)
          const maxY = Math.max(16, window.innerHeight - 80)
          return {
            ...prev,
            x: Math.min(Math.max(14, dragRef.current!.origX + dx), maxX),
            y: Math.min(Math.max(16, dragRef.current!.origY + dy), maxY),
          }
        })
      } else if (resizeRef.current) {
        const r = resizeRef.current
        const dx = e.clientX - r.startX
        const dy = e.clientY - r.startY
        const pad = 12
        let nextX = r.origX
        let nextY = r.origY
        let nextW = r.origW
        let nextH = r.origH

        if (r.dir.includes('e')) {
          nextW = Math.min(window.innerWidth - r.origX - pad, Math.max(minSize.width, r.origW + dx))
        }
        if (r.dir.includes('s')) {
          nextH = Math.min(window.innerHeight - r.origY - pad, Math.max(minSize.height, r.origH + dy))
        }
        if (r.dir.includes('w')) {
          const clampedX = Math.max(pad, Math.min(r.origX + r.origW - minSize.width, r.origX + dx))
          nextW = r.origW + (r.origX - clampedX)
          nextX = clampedX
        }
        if (r.dir.includes('n')) {
          const clampedY = Math.max(pad, Math.min(r.origY + r.origH - minSize.height, r.origY + dy))
          nextH = r.origH + (r.origY - clampedY)
          nextY = clampedY
        }

        setGeom({ x: nextX, y: nextY, width: nextW, height: nextH })
      }
    }
    const handlePointerUp = () => {
      dragRef.current = null
      resizeRef.current = null
    }
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
    }
  }, [isDesktop, maximized, minSize.height, minSize.width])

  if (!isOpen) return null
  if (!isDesktop && !isTopMobileWindow) return null

  const handleTitlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    onFocus(id)
    if (!isDesktop || maximized) return
    if ((e.target as HTMLElement).closest('button')) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: geom.x, origY: geom.y }
  }

  const startResize = (dir: ResizeDir) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    onFocus(id)
    if (!isDesktop || maximized || minimized) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    resizeRef.current = {
      dir,
      startX: e.clientX,
      startY: e.clientY,
      origX: geom.x,
      origY: geom.y,
      origW: geom.width,
      origH: geom.height,
    }
  }

  const rulesClass =
    accent === 'cyan'
      ? 'copland-titlebar-rules-cyan'
      : accent === 'emerald'
        ? 'copland-titlebar-rules-emerald'
        : accent === 'amber' || isFocused
          ? 'copland-titlebar-rules'
          : 'copland-titlebar-rules-idle'

  const borderTone = isFocused
    ? accent === 'cyan'
      ? 'border-[#38BDF8]/85'
      : accent === 'emerald'
        ? 'border-[#22E58B]/85'
        : 'border-[#FF7A1A]/90'
    : 'border-[#2D3542]'

  const titlebarBg =
    isFocused && accent === 'cyan'
      ? 'bg-[#071824]'
      : isFocused && accent === 'emerald'
        ? 'bg-[#071D12]'
        : isFocused
          ? 'bg-[#1A0E05]'
          : 'bg-[#0E1117]'

  const desktopStyle: React.CSSProperties = isDesktop
    ? maximized
      ? { top: 16, left: 16, right: 16, bottom: 72, zIndex }
      : {
          top: 0,
          left: 0,
          transform: `translate3d(${geom.x}px, ${geom.y}px, 0)`,
          width: `${geom.width}px`,
          height: minimized ? 'auto' : `${geom.height}px`,
          zIndex,
        }
    : { zIndex: 50 }

  const canResize = isDesktop && !maximized && !minimized

  return (
    <>
      {!isDesktop && (
        <div aria-hidden="true" onClick={() => onClose(id)} className="fixed inset-0 z-40 bg-black/75" />
      )}

      <aside
        role="dialog"
        aria-label={title}
        onPointerDown={() => onFocus(id)}
        style={desktopStyle}
        className={
          isDesktop
            ? `fixed bg-[#050505] border ${borderTone} shadow-[0_24px_64px_rgba(0,0,0,0.92)] flex flex-col overflow-visible`
            : `fixed inset-x-2 top-[14px] bottom-[66px] bg-[#050505] border ${borderTone} shadow-[0_24px_64px_rgba(0,0,0,0.95)] flex flex-col overflow-hidden`
        }
      >
        <div
          onPointerDown={handleTitlePointerDown}
          onDoubleClick={() => isDesktop && setMaximized((m) => !m)}
          className={`h-9 px-3 border-b border-[#252E3C] flex items-center justify-between gap-2.5 select-none shrink-0 ${
            isDesktop && !maximized ? 'cursor-grab active:cursor-grabbing' : ''
          } ${titlebarBg}`}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1 sm:flex-initial">
            {isDesktop && <GripHorizontal className="w-3.5 h-3.5 text-[#7D8898] shrink-0" />}
            <span className="font-display text-xs font-bold tracking-[0.12em] text-[#E6EAF0] uppercase truncate min-w-0">
              {title}
            </span>
            {subtitle && (
              <span className="text-[11px] font-mono-tabular text-[#8E98A8] truncate hidden md:inline">
                {subtitle}
              </span>
            )}
          </div>

          <div aria-hidden="true" className={`hidden sm:block flex-1 h-3.5 ${rulesClass}`} />

          <div className="flex items-center gap-1 shrink-0">
            {isDesktop && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setMaximized(false)
                    setMinimized((m) => !m)
                  }}
                  aria-label={minimized ? `Restore ${title}` : `Minimize ${title}`}
                  className="w-6 h-6 flex items-center justify-center border border-[#263040] bg-[#080A0E] text-[#98A3B3] hover:text-[#E6EAF0] cursor-pointer"
                >
                  <Minus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMinimized(false)
                    setMaximized((m) => !m)
                  }}
                  aria-label={maximized ? `Restore ${title}` : `Maximize ${title}`}
                  className="w-6 h-6 flex items-center justify-center border border-[#263040] bg-[#080A0E] text-[#98A3B3] hover:text-[#E6EAF0] cursor-pointer"
                >
                  {maximized ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => onClose(id)}
              aria-label={`Close ${title}`}
              className="w-6 h-6 flex items-center justify-center border border-[#263040] bg-[#080A0E] text-[#98A3B3] hover:text-[#FFF5F5] hover:border-[#FF3B3B] hover:bg-[#3D1010] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {(!minimized || !isDesktop) && (
          <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden bg-[#07090C]">
            {children}
          </div>
        )}

        {/* Full 8-direction edge + corner resize handles on desktop */}
        {canResize && (
          <>
            <div onPointerDown={startResize('n')} className="absolute -top-1 left-2 right-2 h-2 cursor-ns-resize z-30" />
            <div onPointerDown={startResize('s')} className="absolute -bottom-1 left-2 right-4 h-2 cursor-ns-resize z-30" />
            <div onPointerDown={startResize('w')} className="absolute top-2 bottom-2 -left-1 w-2 cursor-ew-resize z-30" />
            <div onPointerDown={startResize('e')} className="absolute top-2 bottom-4 -right-1 w-2 cursor-ew-resize z-30" />
            <div onPointerDown={startResize('nw')} className="absolute -top-1 -left-1 w-3 h-3 cursor-nwse-resize z-30" />
            <div onPointerDown={startResize('ne')} className="absolute -top-1 -right-1 w-3 h-3 cursor-nesw-resize z-30" />
            <div onPointerDown={startResize('sw')} className="absolute -bottom-1 -left-1 w-3 h-3 cursor-nesw-resize z-30" />
            <div
              onPointerDown={startResize('se')}
              title="Drag to resize window"
              className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize z-30"
              style={{
                background:
                  'linear-gradient(135deg, transparent 42%, rgba(255, 122, 26, 0.55) 42%, rgba(255, 122, 26, 0.55) 58%, transparent 58%, transparent 72%, rgba(255, 122, 26, 0.9) 72%)',
              }}
            />
          </>
        )}
      </aside>
    </>
  )
}
