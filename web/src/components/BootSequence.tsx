import { useEffect, useRef, useState } from 'react'
import { BootCheckItem, BootStateData, PreloadCheckItem } from '../types/cerberus'

interface BootSequenceProps {
  boot: BootStateData | null
  preloadChecks: PreloadCheckItem[]
  preloadReady: boolean
  onComplete: () => void
  onRetry: () => void
}

type BootPhase = 'cli' | 'flicker_to_splash' | 'splash' | 'flicker_to_main' | 'done'

const WOLF_EMBLEM_PATH =
  'M 845 1075 L 862 1245 L 923 1309 L 1078 1309 L 1139 1245 L 1155 1075 L 1102 1196 L 1099 1193 L 1074 1150 L 1058 1210 L 1056 1212 L 944 1212 L 927 1150 L 899 1196 L 897 1194 Z M 1318 791 L 1263 833 L 1217 1061 L 1370 871 Z M 682 791 L 631 872 L 784 1062 L 746 878 L 738 833 Z M 1599 68 L 1397 247 L 1391 449 L 1481 658 L 1481 661 L 1374 748 L 1359 762 L 1409 839 L 1533 861 L 1546 865 L 1601 902 L 1696 986 L 1781 953 L 1778 921 L 1793 876 L 1744 897 L 1721 880 L 1729 850 L 1695 863 L 1634 821 L 1626 813 L 1579 753 L 1607 719 L 1681 701 L 1690 700 L 1786 752 L 1788 765 L 1788 806 L 1826 781 L 1852 794 L 1835 848 L 1872 829 L 1901 798 L 1917 794 L 2001 695 L 1794 551 L 1762 445 L 1758 440 L 1553 300 Z M 1585 445 L 1587 444 L 1702 503 L 1704 505 L 1729 570 L 1727 571 L 1637 541 L 1633 536 Z M 402 68 L 448 299 L 240 442 L 207 550 L 0 694 L 4 701 L 84 794 L 100 798 L 129 829 L 166 848 L 149 794 L 175 781 L 212 806 L 214 754 L 217 751 L 312 700 L 394 719 L 421 751 L 421 754 L 375 813 L 368 820 L 305 863 L 272 851 L 279 881 L 256 897 L 208 876 L 223 922 L 219 953 L 305 986 L 395 906 L 456 864 L 593 838 L 642 761 L 519 660 L 610 449 L 604 247 Z M 416 445 L 364 541 L 274 571 L 272 570 L 295 510 L 299 503 L 311 498 L 414 444 Z M 650 0 L 665 454 L 582 637 L 580 644 L 785 803 L 817 956 L 822 959 L 852 969 L 856 972 L 867 1020 L 905 1087 L 914 986 L 916 981 L 949 997 L 953 997 L 998 981 L 1003 981 L 1051 997 L 1085 981 L 1096 1087 L 1134 1020 L 1145 971 L 1184 956 L 1216 803 L 1421 644 L 1336 455 L 1351 0 L 1144 246 L 1126 246 L 1008 238 L 857 246 Z M 918 840 L 1082 839 L 1083 871 L 1064 883 L 1039 896 L 1007 933 L 1000 939 L 963 897 L 924 876 L 918 871 Z M 1276 509 L 1277 511 L 1234 613 L 1124 668 L 1090 715 L 1089 713 L 1115 587 L 1128 579 Z M 725 509 L 881 583 L 886 587 L 911 709 L 910 714 L 876 668 L 769 615 L 766 612 L 724 512 Z'

function checkStatusStyle(status: BootCheckItem['status']): { badge: string; label: string } {
  switch (status) {
    case 'ok':
      return { badge: 'border-[#22E58B]/70 bg-[#051F13]/85 text-[#52F5A8]', label: 'OK' }
    case 'warn':
      return { badge: 'border-[#FF9E4F]/75 bg-[#241305]/85 text-[#FFB36B]', label: 'WARN' }
    case 'err':
      return { badge: 'border-[#FF3B3B] bg-[#260707]/90 text-[#FF6B6B]', label: 'ERR' }
    case 'running':
      return { badge: 'border-[#5CE1FF]/80 bg-[#061F2E]/85 text-[#7CE8FF] animate-hex-flicker', label: 'RUN' }
    case 'pending':
    default:
      return { badge: 'border-[#2D3542] bg-[#080A0D]/80 text-[#667080]', label: '...' }
  }
}

function logLevelClass(level: 'info' | 'ok' | 'warn' | 'err'): string {
  switch (level) {
    case 'ok':
      return 'text-[#52F5A8]'
    case 'warn':
      return 'text-[#FFB36B]'
    case 'err':
      return 'text-[#FF6B6B]'
    case 'info':
    default:
      return 'text-[#9FB0C4]'
  }
}

export function BootSequence({ boot, preloadChecks, preloadReady, onComplete, onRetry }: BootSequenceProps) {
  const [phase, setPhase] = useState<BootPhase>('cli')
  const [revealedCount, setRevealedCount] = useState(0)
  const logEndRef = useRef<HTMLDivElement | null>(null)
  const completedRef = useRef(false)

  const totalLogs = boot?.logs.length ?? 0

  // Smoothly cascade real boot log lines (instant live stream when booting, crisp ~45ms terminal cascade on fresh tab open)
  useEffect(() => {
    if (phase !== 'cli') return
    if (revealedCount >= totalLogs) return
    const timer = window.setTimeout(() => {
      setRevealedCount((c) => Math.min(totalLogs, c + 1))
    }, 48)
    return () => window.clearTimeout(timer)
  }, [phase, revealedCount, totalLogs])

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'auto' })
  }, [revealedCount])

  // Trigger CLI -> Flicker -> Logo + "CERBERUS SYSTEM" Splash -> Flicker -> Main Panel once backend + frontend preload are green
  useEffect(() => {
    if (phase !== 'cli') return
    if (!boot || !boot.ready || !boot.allGreen) return
    if (!preloadReady) return
    if (revealedCount < totalLogs) return

    const holdTimer = window.setTimeout(() => {
      setPhase('flicker_to_splash')
    }, 360)
    return () => window.clearTimeout(holdTimer)
  }, [phase, boot, preloadReady, revealedCount, totalLogs])

  useEffect(() => {
    if (phase === 'flicker_to_splash') {
      const t = window.setTimeout(() => setPhase('splash'), 320)
      return () => window.clearTimeout(t)
    }
    if (phase === 'splash') {
      const t = window.setTimeout(() => setPhase('flicker_to_main'), 1380)
      return () => window.clearTimeout(t)
    }
    if (phase === 'flicker_to_main') {
      const t = window.setTimeout(() => {
        setPhase('done')
        if (!completedRef.current) {
          completedRef.current = true
          onComplete()
        }
      }, 320)
      return () => window.clearTimeout(t)
    }
  }, [phase, onComplete])

  // Allow ESC to skip directly into the main console at any time
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !completedRef.current) {
        completedRef.current = true
        onComplete()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onComplete])

  if (phase === 'done') return null

  const visibleLogs = (boot?.logs ?? []).slice(0, revealedCount)
  const hasFatalErr = Boolean(boot && boot.ready && !boot.allGreen)

  return (
    <div className="fixed inset-0 z-[100] bg-[#000000] flex flex-col overflow-hidden crt-scanlines select-none">
      {/* Top hazard border */}
      <div aria-hidden="true" className="h-[8px] sm:h-[10px] shrink-0 hazard-stripe-x" />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div aria-hidden="true" className="hidden sm:block w-[10px] shrink-0 hazard-stripe-y" />

        {/* ================================================================
            PHASE 1: FULL-SCREEN CLI SYSTEM CHECK + 50% OPACITY GIANT LOGO
           ================================================================ */}
        {(phase === 'cli' || phase === 'flicker_to_splash') && (
          <div
            className={`relative flex-1 min-h-0 flex flex-col border border-dashed border-[#D96B16]/55 console-void-bg overflow-hidden ${
              phase === 'flicker_to_splash' ? 'animate-crt-flicker-out' : 'animate-crt-flicker-in'
            }`}
          >
            {/* GIANT CENTERED WOLF EMBLEM AT 50% OPACITY BEHIND CLI */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center p-8"
            >
              <svg
                viewBox="0 0 2001 1309"
                className="w-[min(74vw,520px)] max-h-[64vh] opacity-50"
                fill="#D6DFEC"
              >
                <path d={WOLF_EMBLEM_PATH} fillRule="evenodd" clipRule="evenodd" />
              </svg>
            </div>

            {/* CLI Header + Live Subsystem Status Strip */}
            <div className="relative z-10 px-4 sm:px-6 pt-4 pb-3 border-b border-dashed border-[#D96B16]/45 bg-[#000000]/72 backdrop-blur-[1px] space-y-2.5 shrink-0">
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono-tabular text-xs">
                <div className="flex items-center gap-2.5">
                  <span className="w-2 h-2 bg-[#22E58B] animate-dot-blink shrink-0" />
                  <span className="font-display text-sm sm:text-base font-bold tracking-[0.18em] text-[#FF7A1A]">
                    CERBERUS BIOS // STARTUP DIAGNOSTICS
                  </span>
                </div>
                <span className="text-[11px] text-[#8E9BA8]">
                  {boot?.ready && preloadReady
                    ? boot.allGreen
                      ? 'POST & PRELOAD COMPLETE // ALL GREEN'
                      : 'POST HALTED // ERROR DETECTED'
                    : boot?.ready
                      ? 'PRELOADING FRONTEND WORKSPACE & MCP...'
                      : 'VERIFYING SUBSYSTEMS...'}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
                {(boot?.checks ?? [
                  { id: 'pod', label: 'POD AGENT', status: 'running', detail: 'Connecting...' },
                  { id: 'workspace', label: 'WORKSPACE', status: 'pending', detail: 'Waiting...' },
                  { id: 'skills', label: 'SKILLS', status: 'pending', detail: 'Waiting...' },
                  { id: 'auth', label: 'AUTH & KEYS', status: 'pending', detail: 'Waiting...' },
                  { id: 'standby', label: 'CLAUDE POOL', status: 'pending', detail: 'Waiting...' },
                  { id: 'mcp', label: 'MCP HUB', status: 'pending', detail: 'Waiting...' },
                ] as BootCheckItem[]).map((c) => {
                  const st = checkStatusStyle(c.status)
                  return (
                    <div
                      key={c.id}
                      title={c.detail}
                      className={`px-2 py-1.5 border border-dashed font-mono-tabular text-[10px] flex items-center justify-between gap-1.5 ${st.badge}`}
                    >
                      <span className="font-bold truncate">{c.label}</span>
                      <span className="shrink-0 font-bold">[{st.label}]</span>
                    </div>
                  )
                })}
              </div>

              {preloadChecks.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
                  {preloadChecks.map((c) => {
                    const st = checkStatusStyle(c.status)
                    return (
                      <div
                        key={c.id}
                        title={c.detail}
                        className={`px-2 py-1 border border-dashed font-mono-tabular text-[10px] flex items-center justify-between gap-1.5 ${st.badge}`}
                      >
                        <span className="font-bold truncate">{c.label}</span>
                        <span className="shrink-0 font-bold">[{st.label}]</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Real Live CLI Output Log Feed */}
            <div className="relative z-10 flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 py-4 bg-[#000000]/55 font-mono-tabular text-[12px] sm:text-[13px] leading-relaxed space-y-1">
              <div className="text-[#FF9E4F] pb-1">
                root@cerberus-control:~# cerberus --post-check --verify-all
              </div>
              {visibleLogs.length === 0 && (
                <div className="text-[#8E9BA8]">
                  [----:--:--.---] [INIT] Establishing link to harness control plane...
                </div>
              )}
              {visibleLogs.map((line) => (
                <div key={line.seq} className="flex items-start gap-2 break-words">
                  <span className="text-[#627082] shrink-0">[{line.ts}]</span>
                  <span
                    className={`shrink-0 font-bold w-[56px] whitespace-nowrap ${
                      line.level === 'ok'
                        ? 'text-[#22E58B]'
                        : line.level === 'warn'
                          ? 'text-[#FF9E4F]'
                          : line.level === 'err'
                            ? 'text-[#FF3B3B]'
                            : 'text-[#5CE1FF]'
                    }`}
                  >
                    [{line.level.toUpperCase()}]
                  </span>
                  <span className="text-[#FF9E4F]/90 shrink-0">[{line.tag}]</span>
                  <span className={`${logLevelClass(line.level)} min-w-0`}>{line.message}</span>
                </div>
              ))}
              <div className="pt-1 text-[#52F5A8] flex items-center gap-1">
                <span>&gt;</span>
                <span className="inline-block w-2.5 h-4 bg-[#52F5A8] animate-crt-cursor" />
              </div>
              <div ref={logEndRef} />
            </div>

            {/* CLI Bottom Control Strip */}
            <div className="relative z-10 px-4 sm:px-6 py-2.5 border-t border-dashed border-[#D96B16]/45 bg-[#000000]/80 flex items-center justify-between gap-2 text-[11px] font-mono-tabular shrink-0">
              <span className="text-[#7D8A9A] truncate">
                {hasFatalErr
                  ? 'Fatal startup check failed. Start pod-agent or click Retry.'
                  : 'Real-time subsystem verification log'}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                {hasFatalErr && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="px-3 py-1 bg-[#FF7A1A] text-[#000000] font-display text-xs font-bold tracking-wider cursor-pointer"
                  >
                    RETRY CHECK
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (!completedRef.current) {
                      completedRef.current = true
                      onComplete()
                    }
                  }}
                  className="px-2.5 py-1 border border-dashed border-[#D96B16]/60 text-[#B8A594] hover:border-[#FF7A1A] hover:text-[#FF9E4F] cursor-pointer"
                >
                  SKIP [ESC]
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================
            PHASE 2: CENTERED BIG WOLF EMBLEM + "CERBERUS SYSTEM" SPLASH
           ================================================================ */}
        {(phase === 'splash' || phase === 'flicker_to_main') && (
          <div
            className={`relative flex-1 min-h-0 flex flex-col items-center justify-center border border-dashed border-[#D96B16]/55 bg-[#000000] px-6 text-center ${
              phase === 'flicker_to_main' ? 'animate-crt-flicker-out' : 'animate-crt-flicker-in'
            }`}
          >
            <div className="flex flex-col items-center justify-center gap-6">
              <svg
                viewBox="0 0 2001 1309"
                className="w-[min(64vw,380px)] max-h-[42vh] drop-shadow-[0_0_28px_rgba(255,122,26,0.28)]"
                fill="#F0F4FA"
              >
                <path d={WOLF_EMBLEM_PATH} fillRule="evenodd" clipRule="evenodd" />
              </svg>

              <div className="space-y-2.5">
                <h1 className="font-display text-3xl sm:text-5xl font-bold tracking-[0.28em] text-[#FF7A1A] kanji-glow uppercase pl-[0.28em]">
                  CERBERUS SYSTEM
                </h1>
                <div className="font-mono-tabular text-[11px] sm:text-xs tracking-[0.26em] text-[#52F5A8] uppercase">
                  [ ALL SUBSYSTEMS ONLINE · 3-HEAD STATELESS RELAY ]
                </div>
              </div>
            </div>
          </div>
        )}

        <div aria-hidden="true" className="hidden sm:block w-[10px] shrink-0 hazard-stripe-y" />
      </div>

      {/* Bottom hazard border */}
      <div aria-hidden="true" className="h-[8px] sm:h-[10px] shrink-0 hazard-stripe-x" />
    </div>
  )
}
