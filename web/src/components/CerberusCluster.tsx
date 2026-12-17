import React from 'react'
import { BrainId, BrainUnit, BusEdge } from '../types/cerberus'

export type VisualHexState = 'off' | 'working' | 'finished' | 'error'
export type RelayVisualPhase = 'idle' | 'brains_running' | 'output_rendering' | 'all_finished' | 'error'

interface CerberusClusterProps {
  brains: Record<BrainId, BrainUnit>
  phase: RelayVisualPhase
  activeBusEdge: BusEdge | null
  maxHops: number
  currentTurnHops: number
  selectedInspectBrain: BrainId | 'all'
  traceWindowOpen: boolean
  onSelectBrain: (brainId: BrainId) => void
  onNexusClick: () => void
}

interface HexStyle {
  outerStroke: string
  innerStroke: string
  fill: string
  meshId?: string
  filterId?: string
  titleColor: string
  roleColor: string
  statusColor: string
  metaColor: string
  statusLabel: string
  flicker: boolean
}

export function resolveBrainVisualState(unit: BrainUnit, phase: RelayVisualPhase): VisualHexState {
  // Directive #6: Once all finished (or during final output rendering), turn OFF all 3 outer brain units
  if (phase === 'idle' || phase === 'output_rendering' || phase === 'all_finished') {
    return 'off'
  }
  if (unit.status === 'working') return 'working'
  if (unit.status === 'complete') return 'finished'
  if (unit.status === 'halted') return 'error'
  return 'off'
}

export function resolveNexusVisualState(phase: RelayVisualPhase): VisualHexState {
  // Directive #6: Idle = no color; Output rendering = sky-blue 1/4s flicker; All finished = green
  if (phase === 'output_rendering') return 'working'
  if (phase === 'all_finished') return 'finished'
  if (phase === 'error') return 'error'
  return 'off'
}

function getHexStyle(state: VisualHexState): HexStyle {
  switch (state) {
    case 'working':
      return {
        outerStroke: '#5CE1FF',
        innerStroke: '#38BDF8',
        fill: 'url(#grad-skyblue)',
        meshId: 'url(#hex-mesh-skyblue)',
        filterId: 'url(#glow-skyblue)',
        titleColor: '#F5FBFF',
        roleColor: '#D6F3FF',
        statusColor: '#7CE8FF',
        metaColor: '#B5E6FA',
        statusLabel: 'WORKING',
        flicker: true,
      }
    case 'finished':
      return {
        outerStroke: '#22E58B',
        innerStroke: '#168F56',
        fill: 'url(#grad-green)',
        meshId: 'url(#hex-mesh-green)',
        filterId: 'url(#glow-green)',
        titleColor: '#F2FFF9',
        roleColor: '#C9F7E2',
        statusColor: '#52F5A8',
        metaColor: '#92DEC0',
        statusLabel: 'FINISHED',
        flicker: false,
      }
    case 'error':
      return {
        outerStroke: '#FF3B3B',
        innerStroke: '#A31F1F',
        fill: 'url(#grad-red)',
        meshId: 'url(#hex-mesh-red)',
        filterId: 'url(#glow-red)',
        titleColor: '#FFF5F5',
        roleColor: '#FBCBCB',
        statusColor: '#FF6B6B',
        metaColor: '#E8A5A5',
        statusLabel: 'ERROR',
        flicker: false,
      }
    case 'off':
    default:
      return {
        outerStroke: '#728096',
        innerStroke: '#323B4B',
        fill: '#07090C',
        titleColor: '#EEF2F8',
        roleColor: '#B0BACB',
        statusColor: '#919DB0',
        metaColor: '#7F8C9F',
        statusLabel: 'STANDBY',
        flicker: false,
      }
  }
}

function flatHexPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = []
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i)
    const x = cx + r * Math.cos(angle)
    const y = cy + r * Math.sin(angle)
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`)
  }
  return pts.join(' ')
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const WOLF_EMBLEM_PATH =
  'M 845 1075 L 862 1245 L 923 1309 L 1078 1309 L 1139 1245 L 1155 1075 L 1102 1196 L 1099 1193 L 1074 1150 L 1058 1210 L 1056 1212 L 944 1212 L 927 1150 L 899 1196 L 897 1194 Z M 1318 791 L 1263 833 L 1217 1061 L 1370 871 Z M 682 791 L 631 872 L 784 1062 L 746 878 L 738 833 Z M 1599 68 L 1397 247 L 1391 449 L 1481 658 L 1481 661 L 1374 748 L 1359 762 L 1409 839 L 1533 861 L 1546 865 L 1601 902 L 1696 986 L 1781 953 L 1778 921 L 1793 876 L 1744 897 L 1721 880 L 1729 850 L 1695 863 L 1634 821 L 1626 813 L 1579 753 L 1607 719 L 1681 701 L 1690 700 L 1786 752 L 1788 765 L 1788 806 L 1826 781 L 1852 794 L 1835 848 L 1872 829 L 1901 798 L 1917 794 L 2001 695 L 1794 551 L 1762 445 L 1758 440 L 1553 300 Z M 1585 445 L 1587 444 L 1702 503 L 1704 505 L 1729 570 L 1727 571 L 1637 541 L 1633 536 Z M 402 68 L 448 299 L 240 442 L 207 550 L 0 694 L 4 701 L 84 794 L 100 798 L 129 829 L 166 848 L 149 794 L 175 781 L 212 806 L 214 754 L 217 751 L 312 700 L 394 719 L 421 751 L 421 754 L 375 813 L 368 820 L 305 863 L 272 851 L 279 881 L 256 897 L 208 876 L 223 922 L 219 953 L 305 986 L 395 906 L 456 864 L 593 838 L 642 761 L 519 660 L 610 449 L 604 247 Z M 416 445 L 364 541 L 274 571 L 272 570 L 295 510 L 299 503 L 311 498 L 414 444 Z M 650 0 L 665 454 L 582 637 L 580 644 L 785 803 L 817 956 L 822 959 L 852 969 L 856 972 L 867 1020 L 905 1087 L 914 986 L 916 981 L 949 997 L 953 997 L 998 981 L 1003 981 L 1051 997 L 1085 981 L 1096 1087 L 1134 1020 L 1145 971 L 1184 956 L 1216 803 L 1421 644 L 1336 455 L 1351 0 L 1144 246 L 1126 246 L 1008 238 L 857 246 Z M 918 840 L 1082 839 L 1083 871 L 1064 883 L 1039 896 L 1007 933 L 1000 939 L 963 897 L 924 876 L 918 871 Z M 1276 509 L 1277 511 L 1234 613 L 1124 668 L 1090 715 L 1089 713 L 1115 587 L 1128 579 Z M 725 509 L 881 583 L 886 587 L 911 709 L 910 714 L 876 668 L 769 615 L 766 612 L 724 512 Z'

export function CerberusCluster({
  brains,
  phase,
  activeBusEdge,
  maxHops,
  currentTurnHops,
  selectedInspectBrain,
  traceWindowOpen,
  onSelectBrain,
  onNexusClick,
}: CerberusClusterProps) {
  const b1 = brains['cerberus-1']
  const b2 = brains['cerberus-2']
  const b3 = brains['cerberus-3']

  const st1 = resolveBrainVisualState(b1, phase)
  const st2 = resolveBrainVisualState(b2, phase)
  const st3 = resolveBrainVisualState(b3, phase)
  const stNexus = resolveNexusVisualState(phase)

  const s1 = getHexStyle(st1)
  const s2 = getHexStyle(st2)
  const s3 = getHexStyle(st3)
  const sN = getHexStyle(stNexus)

  const isEdgeActive = (a: BrainId, b: BrainId) =>
    activeBusEdge !== null &&
    ((activeBusEdge.from === a && activeBusEdge.to === b) ||
      (activeBusEdge.from === b && activeBusEdge.to === a))

  const edge12Active = isEdgeActive('cerberus-1', 'cerberus-2')
  const edge13Active = isEdgeActive('cerberus-1', 'cerberus-3')
  const edge23Active = isEdgeActive('cerberus-2', 'cerberus-3')

  // True equilateral triangle geometry centered on x=360 inside viewBox 720x590
  // Centroid = (360, 348), circumradius R = 212 => exact 120° rotational symmetry
  const C1 = { cx: 360, cy: 136, r: 122 }
  const C2 = { cx: 176.4, cy: 454, r: 122 }
  const C3 = { cx: 543.6, cy: 454, r: 122 }
  const NEXUS = { cx: 360, cy: 348, r: 94 }

  const hopLabel = `${currentTurnHops} HOPS`

  const handleKeyDown = (e: React.KeyboardEvent, fn: () => void) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      fn()
    }
  }

  const renderBrainHex = (
    id: BrainId,
    pos: { cx: number; cy: number; r: number },
    unit: BrainUnit,
    style: HexStyle,
    clipId: string,
  ) => {
    const selected = traceWindowOpen && selectedInspectBrain === id
    return (
      <g
        role="button"
        tabIndex={0}
        aria-label={`Inspect ${unit.code}, ${unit.role}, status ${style.statusLabel}`}
        onClick={() => onSelectBrain(id)}
        onKeyDown={(e) => handleKeyDown(e, () => onSelectBrain(id))}
        className="cursor-pointer group focus:outline-none"
      >
        <g className={style.flicker ? 'animate-hex-flicker' : ''}>
          <polygon
            points={flatHexPoints(pos.cx, pos.cy, pos.r)}
            fill={style.fill}
            stroke={selected ? '#FFFFFF' : style.outerStroke}
            strokeWidth={selected ? 5.2 : 4.4}
            filter={style.filterId}
            className="transition-colors duration-150 group-hover:brightness-120"
          />
          {style.meshId && (
            <rect
              x={pos.cx - pos.r}
              y={pos.cy - pos.r}
              width={pos.r * 2}
              height={pos.r * 2}
              fill={style.meshId}
              clipPath={`url(#${clipId})`}
            />
          )}
          <polygon
            points={flatHexPoints(pos.cx, pos.cy, pos.r - 10)}
            fill="none"
            stroke={style.innerStroke}
            strokeWidth="1.5"
            strokeOpacity="0.95"
          />
        </g>

        <text x={pos.cx} y={pos.cy - 22} textAnchor="middle" fill={style.titleColor} fontSize="18.5" fontWeight="700" letterSpacing="1.4" className="font-display">
          {unit.code}
        </text>
        <text x={pos.cx} y={pos.cy + 4} textAnchor="middle" fill={style.statusColor} fontSize="11.4" fontWeight="700" letterSpacing="1.2" className="font-mono-tabular">
          {style.statusLabel}
          {unit.elapsedMs > 0 && style.statusLabel !== 'STANDBY' ? ` [${(unit.elapsedMs / 1000).toFixed(1)}s]` : ''}
        </text>
        <text x={pos.cx} y={pos.cy + 25} textAnchor="middle" fill={style.metaColor} fontSize="10.2" className="font-mono-tabular">
          {unit.status === 'working' ? clipText(unit.activeAction, 26) : clipText(`${unit.model} (${unit.effort})`, 28)}
        </text>
        <text x={pos.cx} y={pos.cy + 45} textAnchor="middle" fill={style.statusColor} fontSize="9.8" className="font-mono-tabular">
          {unit.currentToolCall ? `TOOL: ${clipText(unit.currentToolCall, 18)}` : `${unit.toolCalls} TOOLS · TRACE ↗`}
        </text>
      </g>
    )
  }

  return (
    <div className="relative w-full h-full flex items-center justify-center overflow-visible">
      <svg
        viewBox="42 18 636 554"
        preserveAspectRatio="xMidYMid meet"
        className="w-full h-full max-w-full max-h-full select-none overflow-visible"
        role="img"
        aria-label="Cerberus three-brain hexagonal relay cluster"
      >
          <defs>
            <pattern id="hex-mesh-skyblue" width="26" height="22" patternUnits="userSpaceOnUse">
              <path d="M6.5 0 L19.5 0 L26 11 L19.5 22 L6.5 22 L0 11 Z" fill="none" stroke="#5CE1FF" strokeOpacity="0.2" strokeWidth="1" />
            </pattern>
            <pattern id="hex-mesh-green" width="26" height="22" patternUnits="userSpaceOnUse">
              <path d="M6.5 0 L19.5 0 L26 11 L19.5 22 L6.5 22 L0 11 Z" fill="none" stroke="#22E58B" strokeOpacity="0.18" strokeWidth="1" />
            </pattern>
            <pattern id="hex-mesh-red" width="26" height="22" patternUnits="userSpaceOnUse">
              <path d="M6.5 0 L19.5 0 L26 11 L19.5 22 L6.5 22 L0 11 Z" fill="none" stroke="#FF3B3B" strokeOpacity="0.18" strokeWidth="1" />
            </pattern>

            <radialGradient id="grad-skyblue" cx="50%" cy="44%" r="68%">
              <stop offset="0%" stopColor="#1D7099" stopOpacity="0.96" />
              <stop offset="70%" stopColor="#0C324B" stopOpacity="0.98" />
              <stop offset="100%" stopColor="#051724" stopOpacity="1" />
            </radialGradient>
            <radialGradient id="grad-green" cx="50%" cy="44%" r="68%">
              <stop offset="0%" stopColor="#125C3A" stopOpacity="0.94" />
              <stop offset="72%" stopColor="#072B1A" stopOpacity="0.97" />
              <stop offset="100%" stopColor="#03140C" stopOpacity="1" />
            </radialGradient>
            <radialGradient id="grad-red" cx="50%" cy="44%" r="68%">
              <stop offset="0%" stopColor="#6E1818" stopOpacity="0.94" />
              <stop offset="72%" stopColor="#2E0A0A" stopOpacity="0.97" />
              <stop offset="100%" stopColor="#140404" stopOpacity="1" />
            </radialGradient>

            <filter id="glow-skyblue" x="-30%" y="-30%" width="160%" height="160%">
              <feDropShadow dx="0" dy="0" stdDeviation="11" floodColor="#5CE1FF" floodOpacity="0.72" />
            </filter>
            <filter id="glow-green" x="-30%" y="-30%" width="160%" height="160%">
              <feDropShadow dx="0" dy="0" stdDeviation="10" floodColor="#22E58B" floodOpacity="0.62" />
            </filter>
            <filter id="glow-red" x="-30%" y="-30%" width="160%" height="160%">
              <feDropShadow dx="0" dy="0" stdDeviation="9" floodColor="#FF3B3B" floodOpacity="0.62" />
            </filter>

            <clipPath id="clip-c1">
              <polygon points={flatHexPoints(C1.cx, C1.cy, C1.r - 4)} />
            </clipPath>
            <clipPath id="clip-c2">
              <polygon points={flatHexPoints(C2.cx, C2.cy, C2.r - 4)} />
            </clipPath>
            <clipPath id="clip-c3">
              <polygon points={flatHexPoints(C3.cx, C3.cy, C3.r - 4)} />
            </clipPath>
            <clipPath id="clip-nexus">
              <polygon points={flatHexPoints(NEXUS.cx, NEXUS.cy, NEXUS.r - 4)} />
            </clipPath>
          </defs>

          {/* Conduits (true 120° symmetric outer triangle + radial spokes, bolder structural weight) */}
          <g fill="none">
            <line x1={C1.cx - 84} y1={C1.cy + 74} x2={C2.cx + 30} y2={C2.cy - 104} stroke={edge12Active ? '#5CE1FF' : '#434E60'} strokeWidth={edge12Active ? 4.5 : 2.4} />
            <line x1={C1.cx + 84} y1={C1.cy + 74} x2={C3.cx - 30} y2={C3.cy - 104} stroke={edge13Active ? '#5CE1FF' : '#434E60'} strokeWidth={edge13Active ? 4.5 : 2.4} />
            <line x1={C2.cx + 114} y1={C2.cy + 16} x2={C3.cx - 114} y2={C3.cy + 16} stroke={edge23Active ? '#5CE1FF' : '#434E60'} strokeWidth={edge23Active ? 4.5 : 2.4} />

            <line x1={C1.cx} y1={C1.cy + 106} x2={NEXUS.cx} y2={NEXUS.cy - 82} stroke={st1 === 'working' ? '#5CE1FF' : st1 === 'finished' ? '#22E58B' : '#536075'} strokeWidth={st1 === 'working' ? 4.8 : 3.0} />
            <line x1={C2.cx + 96} y1={C2.cy - 54} x2={NEXUS.cx - 72} y2={NEXUS.cy + 40} stroke={st2 === 'working' ? '#5CE1FF' : st2 === 'finished' ? '#22E58B' : '#536075'} strokeWidth={st2 === 'working' ? 4.8 : 3.0} />
            <line x1={C3.cx - 96} y1={C3.cy - 54} x2={NEXUS.cx + 72} y2={NEXUS.cy + 40} stroke={st3 === 'working' ? '#5CE1FF' : st3 === 'finished' ? '#22E58B' : '#536075'} strokeWidth={st3 === 'working' ? 4.8 : 3.0} />

            {edge12Active && <line x1={C1.cx - 84} y1={C1.cy + 74} x2={C2.cx + 30} y2={C2.cy - 104} stroke="#E0F7FF" strokeWidth="2.8" strokeDasharray="10 8" className="animate-bus-flow" />}
            {edge13Active && <line x1={C1.cx + 84} y1={C1.cy + 74} x2={C3.cx - 30} y2={C3.cy - 104} stroke="#E0F7FF" strokeWidth="2.8" strokeDasharray="10 8" className="animate-bus-flow" />}
            {edge23Active && <line x1={C2.cx + 114} y1={C2.cy + 16} x2={C3.cx - 114} y2={C3.cy + 16} stroke="#E0F7FF" strokeWidth="2.8" strokeDasharray="10 8" className="animate-bus-flow" />}
          </g>

          {/* CENTER NEXUS HEXAGON (no color at start -> sky-blue 1/4s flicker on Output -> green when all done) */}
          <g
            role="button"
            tabIndex={0}
            aria-label="Cerberus Nexus core — click to clear popups or toggle output"
            onClick={onNexusClick}
            onKeyDown={(e) => handleKeyDown(e, onNexusClick)}
            className="cursor-pointer group focus:outline-none"
          >
            <g className={sN.flicker ? 'animate-hex-flicker' : ''}>
              <polygon
                points={flatHexPoints(NEXUS.cx, NEXUS.cy, NEXUS.r)}
                fill={sN.fill}
                stroke={sN.outerStroke}
                strokeWidth="4.4"
                filter={sN.filterId}
                className="transition-colors duration-150 group-hover:brightness-120"
              />
              {sN.meshId && (
                <rect
                  x={NEXUS.cx - NEXUS.r}
                  y={NEXUS.cy - NEXUS.r}
                  width={NEXUS.r * 2}
                  height={NEXUS.r * 2}
                  fill={sN.meshId}
                  clipPath="url(#clip-nexus)"
                />
              )}
              <polygon points={flatHexPoints(NEXUS.cx, NEXUS.cy, NEXUS.r - 7)} fill="none" stroke={sN.innerStroke} strokeWidth="1.5" />
            </g>

            <g transform={`translate(${NEXUS.cx - 43}, ${NEXUS.cy - 63}) scale(0.043)`} fill={stNexus === 'off' ? '#D6DCE6' : '#F5FFF9'}>
              <path d={WOLF_EMBLEM_PATH} fillRule="evenodd" clipRule="evenodd" />
            </g>

            <text x={NEXUS.cx} y={NEXUS.cy + 15} textAnchor="middle" fill={sN.titleColor} fontSize="9.2" fontWeight="700" letterSpacing="0.9" className="font-mono-tabular">
              NEXUS // RELAY
            </text>
            <text x={NEXUS.cx} y={NEXUS.cy + 30} textAnchor="middle" fill={sN.roleColor} fontSize="7.8" letterSpacing="0.7" className="font-mono-tabular">
              {stNexus === 'working' ? 'SYNTHESIZING OUTPUT' : stNexus === 'finished' ? 'CYCLE COMPLETE' : 'PROGRESS GUARD'}
            </text>
            <text x={NEXUS.cx} y={NEXUS.cy + 46} textAnchor="middle" fill={sN.statusColor} fontSize="9.2" fontWeight="700" letterSpacing="0.8" className="font-mono-tabular">
              {stNexus === 'error' ? 'HALT' : stNexus === 'finished' ? 'COMPLETE' : 'PASS'} [{hopLabel}]
            </text>
          </g>

          {renderBrainHex('cerberus-1', C1, b1, s1, 'clip-c1')}
          {renderBrainHex('cerberus-2', C2, b2, s2, 'clip-c2')}
          {renderBrainHex('cerberus-3', C3, b3, s3, 'clip-c3')}
        </svg>
    </div>
  )
}
