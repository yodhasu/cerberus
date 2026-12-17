import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk'
import type { BrainTier, RelayConfig } from './relay-config.ts'

export type ConnectorStatus = 'connected' | 'connecting' | 'needs-auth' | 'failed' | 'pending' | 'disabled'

export type ExclusiveConnectorInfo = {
  name: string
  status: ConnectorStatus
  source: string
  scope?: string
  toolCount: number
  tools: Array<{ name: string; description?: string }>
  error?: string
  engine: string
  tiers: BrainTier[]
  authUrl?: string
}

type TierSnapshot = {
  engine: string
  connectors: Map<string, Omit<ExclusiveConnectorInfo, 'tiers'>>
  exclusiveTools: string[]
  updatedAt: number
}

const CLAUDE_NATIVE_EXCLUSIVE_TOOLS = [
  'MCP resources (ListMcpResources/ReadMcpResource)',
  'LSP',
  'ToolSearch',
]

function normalizeConnectorStatus(raw: string): ConnectorStatus {
  if (raw === 'connected' || raw === 'needs-auth' || raw === 'failed' || raw === 'pending' || raw === 'disabled') {
    return raw
  }
  return 'pending'
}

function defaultAuthUrl(source: string, scope?: string): string | undefined {
  const s = `${source} ${scope ?? ''}`.toLowerCase()
  if (s.includes('claudeai')) return 'https://claude.ai/settings/connectors'
  return undefined
}

export class BrainCapabilityRegistry {
  private readonly tiers = new Map<BrainTier, TierSnapshot>()
  private readonly listeners = new Set<() => void>()

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // ignore listener error
      }
    }
  }

  updateFromClaudeSdk(
    tier: BrainTier,
    statuses: McpServerStatus[],
    sharedMcpNames: ReadonlySet<string>,
  ): void {
    const connectors = new Map<string, Omit<ExclusiveConnectorInfo, 'tiers'>>()
    for (const st of statuses) {
      const name = st.name?.trim()
      if (!name || name === 'workspace') continue
      // Skip servers already shared by McpHub to all brains (only track Claude-exclusive connectors here)
      if (sharedMcpNames.has(name.toLowerCase()) && st.source !== 'claudeai' && st.scope !== 'claudeai') {
        continue
      }
      const source = st.source || st.scope || 'claude-sdk'
      const rawTools = Array.isArray((st as { tools?: unknown }).tools)
        ? ((st as { tools?: Array<{ name?: string; description?: string }> }).tools ?? [])
        : []
      const tools = rawTools
        .filter((t): t is { name: string; description?: string } => typeof t?.name === 'string')
        .map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}) }))
      const status = normalizeConnectorStatus(st.status)
      connectors.set(name, {
        name,
        status,
        source,
        scope: st.scope,
        toolCount: tools.length,
        tools,
        error: st.error,
        engine: 'claude-sdk',
        authUrl: status === 'needs-auth' ? defaultAuthUrl(source, st.scope) : undefined,
      })
    }

    this.tiers.set(tier, {
      engine: 'claude-sdk',
      connectors,
      exclusiveTools: [...CLAUDE_NATIVE_EXCLUSIVE_TOOLS],
      updatedAt: Date.now(),
    })
    this.notify()
  }

  setConnectorStatus(name: string, status: ConnectorStatus, error?: string): void {
    let changed = false
    for (const snap of this.tiers.values()) {
      const entry = snap.connectors.get(name)
      if (entry) {
        entry.status = status
        entry.error = error
        changed = true
      }
    }
    if (changed) this.notify()
  }

  listEngineConnectors(relayConfig: RelayConfig): ExclusiveConnectorInfo[] {
    const merged = new Map<string, ExclusiveConnectorInfo>()
    const activeTiers: BrainTier[] = ['tier1', 'tier2', 'tier3']

    for (const tier of activeTiers) {
      const unit = relayConfig.units[tier]
      const snap = this.tiers.get(tier)
      if (!snap || snap.engine !== unit.backend) continue
      for (const [name, info] of snap.connectors.entries()) {
        const existing = merged.get(name)
        if (existing) {
          if (!existing.tiers.includes(tier)) existing.tiers.push(tier)
          // Prefer connected > connecting > needs-auth > failed > pending
          const rank = (s: ConnectorStatus) =>
            s === 'connected' ? 0 : s === 'connecting' ? 1 : s === 'needs-auth' ? 2 : s === 'failed' ? 3 : 4
          if (rank(info.status) < rank(existing.status)) {
            existing.status = info.status
            existing.error = info.error
            existing.tools = info.tools
            existing.toolCount = info.toolCount
            existing.authUrl = info.authUrl
          }
        } else {
          merged.set(name, { ...info, tiers: [tier] })
        }
      }
    }

    const orderRank = (s: ConnectorStatus) =>
      s === 'connected' ? 0 : s === 'connecting' ? 1 : s === 'needs-auth' ? 2 : s === 'failed' ? 3 : 4
    return [...merged.values()].sort((a, b) => orderRank(a.status) - orderRank(b.status) || a.name.localeCompare(b.name))
  }

  /**
   * Builds a compact differential routing manifest showing ONLY capabilities that sibling
   * brain tiers have which `selfTier` does NOT have.
   */
  buildPeerCapabilitiesBlock(selfTier: BrainTier, relayConfig: RelayConfig): string {
    const selfUnit = relayConfig.units[selfTier]
    const selfSnap = this.tiers.get(selfTier)
    const selfReady = new Set<string>()
    if (selfSnap && selfSnap.engine === selfUnit.backend) {
      for (const c of selfSnap.connectors.values()) {
        if (c.status === 'connected') selfReady.add(c.name.toLowerCase())
      }
    }
    const selfTools = new Set<string>(
      selfSnap && selfSnap.engine === selfUnit.backend ? selfSnap.exclusiveTools : [],
    )

    const lines: string[] = []
    for (const peer of ['tier1', 'tier2', 'tier3'] as const) {
      if (peer === selfTier) continue
      const peerUnit = relayConfig.units[peer]
      const peerSnap = this.tiers.get(peer)

      const peerExclusiveReady: string[] = []
      const peerNeedsAuth: string[] = []
      const peerExtraTools: string[] = []

      if (peerSnap && peerSnap.engine === peerUnit.backend) {
        for (const c of peerSnap.connectors.values()) {
          if (c.status === 'connected' && !selfReady.has(c.name.toLowerCase())) {
            peerExclusiveReady.push(c.name)
          } else if (c.status === 'needs-auth' && !selfReady.has(c.name.toLowerCase())) {
            peerNeedsAuth.push(c.name)
          }
        }
        for (const t of peerSnap.exclusiveTools) {
          if (!selfTools.has(t)) peerExtraTools.push(t)
        }
      } else if (peerUnit.backend === 'claude-sdk' && selfUnit.backend !== 'claude-sdk') {
        // Fallback hint if Claude standby hasn't finished probing yet
        peerExtraTools.push('claude.ai cloud connectors (if authorized)', ...CLAUDE_NATIVE_EXCLUSIVE_TOOLS)
      }

      const parts: string[] = []
      if (peerExclusiveReady.length) {
        parts.push(`READY connectors: ${peerExclusiveReady.join(', ')}`)
      }
      if (peerExtraTools.length) {
        parts.push(`exclusive tools: ${peerExtraTools.join(', ')}`)
      }
      if (peerUnit.customCapabilities?.trim()) {
        parts.push(`declared powers: ${peerUnit.customCapabilities.trim()}`)
      }
      if (peerNeedsAuth.length) {
        parts.push(`NOT AUTHORIZED yet (do not hand over for these — tell user to authorize in SKILLS & MCP first): ${peerNeedsAuth.join(', ')}`)
      }

      if (parts.length) {
        lines.push(`- ${peer} (${peerUnit.backend} / ${peerUnit.model}): ${parts.join(' | ')}`)
      }
    }

    if (!lines.length) return ''
    return [
      '# Peer Brain Exclusive Capabilities',
      'Other brain tiers hold powers/connectors you do NOT have. If the user task requires a READY connector or exclusive capability on another tier, delegate to that tier via handoverTask(target=...) instead of attempting workarounds yourself:',
      ...lines,
    ].join('\n')
  }
}
