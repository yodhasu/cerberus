import React, { useEffect, useRef, useState } from 'react'

interface SplitPaneProps {
  left: React.ReactNode
  right: React.ReactNode
  storageKey: string
  defaultLeftPx?: number
  minLeftPx?: number
  maxLeftPx?: number
  className?: string
  leftClassName?: string
  rightClassName?: string
}

function loadSavedWidth(storageKey: string, fallback: number, minPx: number, maxPx: number): number {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (raw) {
      const n = Number(raw)
      if (Number.isFinite(n)) return Math.min(maxPx, Math.max(minPx, n))
    }
  } catch {
    // ignore
  }
  return fallback
}

export function SplitPane({
  left,
  right,
  storageKey,
  defaultLeftPx = 260,
  minLeftPx = 160,
  maxLeftPx = 560,
  className = '',
  leftClassName = '',
  rightClassName = '',
}: SplitPaneProps) {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  )
  const [leftPx, setLeftPx] = useState(() => loadSavedWidth(storageKey, defaultLeftPx, minLeftPx, maxLeftPx))
  const [dragging, setDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const dragStartRef = useRef<{ x: number; startW: number } | null>(null)

  useEffect(() => {
    const onResize = () => setIsDesktop(window.innerWidth >= 768)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(Math.round(leftPx)))
    } catch {
      // ignore
    }
  }, [storageKey, leftPx])

  useEffect(() => {
    if (!dragging) return
    const onMove = (e: PointerEvent) => {
      const start = dragStartRef.current
      if (!start) return
      const containerW = containerRef.current?.clientWidth ?? 900
      const dynamicMax = Math.min(maxLeftPx, Math.max(minLeftPx + 40, containerW - 220))
      const next = Math.min(dynamicMax, Math.max(minLeftPx, start.startW + (e.clientX - start.x)))
      setLeftPx(next)
    }
    const onUp = () => {
      dragStartRef.current = null
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dragging, maxLeftPx, minLeftPx])

  return (
    <div
      ref={containerRef}
      className={`flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden ${dragging ? 'select-none cursor-col-resize' : ''} ${className}`}
    >
      <div
        style={isDesktop ? { width: leftPx, minWidth: minLeftPx, maxWidth: maxLeftPx } : undefined}
        className={`shrink-0 min-h-0 flex flex-col border-b md:border-b-0 border-[#1E2633] max-h-[200px] md:max-h-none overflow-hidden ${leftClassName}`}
      >
        {left}
      </div>

      {isDesktop && (
        <div
          role="separator"
          aria-orientation="vertical"
          title="Drag to resize section (double-click to reset)"
          onPointerDown={(e) => {
            e.preventDefault()
            dragStartRef.current = { x: e.clientX, startW: leftPx }
            setDragging(true)
          }}
          onDoubleClick={() => setLeftPx(defaultLeftPx)}
          className={`w-[5px] shrink-0 cursor-col-resize transition-colors flex items-center justify-center border-x border-[#1E2633] ${
            dragging ? 'bg-[#FF7A1A]/70' : 'bg-[#0C1016] hover:bg-[#FF7A1A]/40'
          }`}
        >
          <div className="w-[1px] h-8 bg-[#3A4659]" />
        </div>
      )}

      <div className={`flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden ${rightClassName}`}>
        {right}
      </div>
    </div>
  )
}
