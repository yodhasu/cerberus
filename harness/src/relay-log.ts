import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BrainTier } from './relay-config.ts'

export type RelayLogEntry =
  | { seq: number; ts: number; turnId: string; kind: 'user_task'; text: string }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'unit_start'
      tier: BrainTier
      model: string
      effort?: string
      spawnMs: number
      brief: string
    }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'unit_done'
      tier: BrainTier
      model: string
      status: 'complete' | 'halted'
      durationMs: number
      toolCalls: number
      tokensIn: number
      tokensOut: number
      cacheRead: number
      costUsd: number
    }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'tool_call'
      tier: BrainTier
      id: string
      name: string
      input: Record<string, unknown>
    }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'tool_result'
      tier: BrainTier
      id: string
      name: string
      ok: boolean
      output: string
      durationMs: number
    }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'handover'
      from: BrainTier
      to: BrainTier
      brief: string
      artifacts: string[]
    }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'finish'
      from: BrainTier
      whatToSay: string
      bubbleCount: number
      reportPath?: string
    }
  | {
      seq: number
      ts: number
      turnId: string
      kind: 'output'
      model: string
      bubbles: string[]
      rawText: string
      durationMs: number
    }

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never
export type NewRelayLogEntry = DistributiveOmit<RelayLogEntry, 'seq' | 'ts'>

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}... [truncated]` : s)

export class RelayLogStore {
  readonly logsDir: string
  private seqBySession = new Map<string, number>()

  constructor(harnessDataDir: string) {
    this.logsDir = join(harnessDataDir, 'relay-logs')
  }

  filePath(sessionId: string): string {
    return join(this.logsDir, `${sessionId}.jsonl`)
  }

  private async nextSeq(sessionId: string): Promise<number> {
    let cur = this.seqBySession.get(sessionId)
    if (cur === undefined) {
      const existing = await this.read(sessionId)
      cur = existing.at(-1)?.seq ?? 0
    }
    const next = cur + 1
    this.seqBySession.set(sessionId, next)
    return next
  }

  async append(sessionId: string, entry: NewRelayLogEntry): Promise<RelayLogEntry> {
    const full = {
      ...entry,
      seq: await this.nextSeq(sessionId),
      ts: Date.now(),
    } as RelayLogEntry
    const file = this.filePath(sessionId)
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, JSON.stringify(full) + '\n', 'utf8')
    return full
  }

  async read(sessionId: string): Promise<RelayLogEntry[]> {
    const file = this.filePath(sessionId)
    if (!existsSync(file)) return []
    const raw = await readFile(file, 'utf8')
    const out: RelayLogEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as RelayLogEntry)
      } catch {
        // skip malformed line
      }
    }
    return out
  }

  async queryFormatted(
    sessionId: string,
    opts?: { tail?: number; kind?: string; tier?: string; turnId?: string; maxEntryChars?: number },
  ): Promise<string> {
    const all = await this.read(sessionId)
    if (!all.length) return '(relay log is empty)'

    let filtered = all
    if (opts?.turnId) filtered = filtered.filter((e) => e.turnId === opts.turnId)
    if (opts?.kind) filtered = filtered.filter((e) => e.kind === opts.kind)
    if (opts?.tier) {
      filtered = filtered.filter(
        (e) =>
          ('tier' in e && e.tier === opts.tier) ||
          ('from' in e && e.from === opts.tier) ||
          ('to' in e && e.to === opts.tier),
      )
    }

    const tail = Math.min(Math.max(opts?.tail ?? 25, 1), 100)
    const slice = filtered.slice(-tail)
    const maxChars = opts?.maxEntryChars ?? 1200

    const lines = slice.map((e) => {
      const ts = new Date(e.ts).toISOString().slice(11, 19)
      switch (e.kind) {
        case 'user_task':
          return `#${e.seq} [${ts}] USER_TASK (${e.turnId.slice(0, 8)}): ${clip(e.text, maxChars)}`
        case 'unit_start':
          return `#${e.seq} [${ts}] UNIT_START ${e.tier} (${e.model}, spawn=${e.spawnMs}ms)`
        case 'unit_done':
          return `#${e.seq} [${ts}] UNIT_DONE ${e.tier} (${e.status}, ${e.durationMs}ms, tools=${e.toolCalls}, tok=${e.tokensIn}/${e.tokensOut}, $${e.costUsd.toFixed(4)})`
        case 'tool_call':
          return `#${e.seq} [${ts}] TOOL_CALL ${e.tier} ${e.name}: ${clip(JSON.stringify(e.input), maxChars)}`
        case 'tool_result':
          return `#${e.seq} [${ts}] TOOL_RESULT ${e.tier} ${e.name} (${e.ok ? 'ok' : 'err'}, ${e.durationMs}ms): ${clip(e.output, maxChars)}`
        case 'handover':
          return `#${e.seq} [${ts}] HANDOVER ${e.from} -> ${e.to}: ${clip(e.brief, maxChars)}${e.artifacts.length ? ` | artifacts=${JSON.stringify(e.artifacts)}` : ''}`
        case 'finish':
          return `#${e.seq} [${ts}] FINISH ${e.from} (bubbles=${e.bubbleCount}${e.reportPath ? `, report=${e.reportPath}` : ''}): ${clip(e.whatToSay, maxChars)}`
        case 'output':
          return `#${e.seq} [${ts}] OUTPUT (${e.model}, ${e.durationMs}ms, ${e.bubbles.length} bubbles): ${clip(e.rawText, maxChars)}`
      }
    })

    return `Relay log (${slice.length}/${filtered.length} matching entries, total=${all.length}):\n${lines.join('\n')}`
  }

  /**
   * Produces a compact digest of recent completed turns so Tier 1 has lightweight continuity
   * without dragging raw chat history into its context window.
   */
  async buildSessionDigest(sessionId: string, maxTurns = 5): Promise<string> {
    const all = await this.read(sessionId)
    if (!all.length) return ''

    const byTurn = new Map<string, { task?: string; lastTier?: string; summary?: string; reportPath?: string }>()
    for (const e of all) {
      const cur = byTurn.get(e.turnId) ?? {}
      if (e.kind === 'user_task') cur.task = clip(e.text.replace(/\s+/g, ' '), 160)
      else if (e.kind === 'finish') {
        cur.lastTier = e.from
        cur.summary = clip(e.whatToSay.replace(/\s+/g, ' '), 200)
        if (e.reportPath) cur.reportPath = e.reportPath
      } else if (e.kind === 'output' && !cur.summary) {
        cur.summary = clip(e.rawText.replace(/\s+/g, ' '), 200)
      }
      byTurn.set(e.turnId, cur)
    }

    const recent = [...byTurn.entries()].slice(-maxTurns)
    if (!recent.length) return ''
    return recent
      .map(([tid, info], idx) => {
        const parts = [`${idx + 1}. [${tid.slice(0, 8)}] Task: ${info.task ?? '(unknown)'}`]
        if (info.summary) parts.push(`Outcome (${info.lastTier ?? 'done'}): ${info.summary}`)
        if (info.reportPath) parts.push(`Report: ${info.reportPath}`)
        return parts.join(' | ')
      })
      .join('\n')
  }
}
