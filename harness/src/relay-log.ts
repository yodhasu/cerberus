import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises'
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
      error?: string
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

  async listSessions(): Promise<string[]> {
    if (!existsSync(this.logsDir)) return []
    const files = await readdir(this.logsDir)
    return files
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -'.jsonl'.length))
      .sort()
  }

  /**
   * Paginated history & relay trace reader (v2).
   * Supports both turn-level summaries (`level: 'turns'`, default) and raw entry inspection (`level: 'entries'`),
   * cursor navigation (`beforeSeq`, `afterSeq`), and centered windowing (`aroundSeq` + `windowBefore`/`windowAfter`).
   */
  async queryPaginated(
    sessionId: string,
    opts?: {
      level?: 'turns' | 'entries'
      limit?: number
      tail?: number
      beforeSeq?: number
      afterSeq?: number
      aroundSeq?: number
      windowBefore?: number
      windowAfter?: number
      kind?: string
      tier?: string
      turnId?: string
      maxEntryChars?: number
    },
  ): Promise<{
    sessionId: string
    level: 'turns' | 'entries'
    total: number
    returnedRange: [number, number] | null
    hasPrev: boolean
    hasNext: boolean
    prevCursor: number | null
    nextCursor: number | null
    formatted: string
  }> {
    const all = await this.read(sessionId)
    const level: 'turns' | 'entries' = opts?.level === 'entries' || opts?.kind || opts?.turnId ? 'entries' : (opts?.level ?? 'turns')
    const maxChars = opts?.maxEntryChars ?? 1200

    if (!all.length) {
      return {
        sessionId,
        level,
        total: 0,
        returnedRange: null,
        hasPrev: false,
        hasNext: false,
        prevCursor: null,
        nextCursor: null,
        formatted: `(relay log for session ${sessionId} is empty)`,
      }
    }

    if (level === 'turns') {
      type TurnSummary = {
        turnIndex: number
        turnId: string
        firstSeq: number
        lastSeq: number
        ts: number
        task: string
        chain: string[]
        toolCalls: number
        costUsd: number
        status: 'complete' | 'halted' | 'in_progress'
        outcome?: string
        reportPath?: string
        error?: string
      }
      const map = new Map<string, TurnSummary>()
      const ordered: TurnSummary[] = []
      for (const e of all) {
        let t = map.get(e.turnId)
        if (!t) {
          t = {
            turnIndex: ordered.length + 1,
            turnId: e.turnId,
            firstSeq: e.seq,
            lastSeq: e.seq,
            ts: e.ts,
            task: '(unknown)',
            chain: [],
            toolCalls: 0,
            costUsd: 0,
            status: 'in_progress',
          }
          map.set(e.turnId, t)
          ordered.push(t)
        }
        t.lastSeq = e.seq
        if (e.kind === 'user_task') {
          t.task = clip(e.text.replace(/\s+/g, ' '), maxChars)
          t.ts = e.ts
        } else if (e.kind === 'unit_start') {
          t.chain.push(`${e.tier}(${e.model})`)
        } else if (e.kind === 'unit_done') {
          t.toolCalls += e.toolCalls
          t.costUsd += e.costUsd
          if (e.status === 'halted') {
            t.status = 'halted'
            if (e.error) t.error = e.error
          }
        } else if (e.kind === 'finish') {
          t.status = 'complete'
          t.outcome = clip(e.whatToSay.replace(/\s+/g, ' '), Math.min(maxChars, 500))
          if (e.reportPath) t.reportPath = e.reportPath
        } else if (e.kind === 'output') {
          t.status = 'complete'
          if (!t.outcome) t.outcome = clip(e.rawText.replace(/\s+/g, ' '), Math.min(maxChars, 500))
        }
      }

      const filtered = opts?.tier ? ordered.filter((t) => t.chain.some((c) => c.startsWith(opts.tier!))) : ordered
      const limit = Math.min(Math.max(opts?.limit ?? opts?.tail ?? 25, 1), 100)
      let startIdx = Math.max(0, filtered.length - limit)
      let endIdx = filtered.length

      if (typeof opts?.aroundSeq === 'number') {
        const byTurnIdx = filtered.findIndex((t) => t.turnIndex === opts.aroundSeq)
        const center =
          byTurnIdx >= 0
            ? byTurnIdx
            : filtered.findIndex((t) => opts.aroundSeq! >= t.firstSeq && opts.aroundSeq! <= t.lastSeq)
        const idx = center >= 0 ? center : Math.max(0, Math.min(filtered.length - 1, opts.aroundSeq - 1))
        const wb = Math.min(Math.max(opts.windowBefore ?? 10, 0), 50)
        const wa = Math.min(Math.max(opts.windowAfter ?? 10, 0), 50)
        startIdx = Math.max(0, idx - wb)
        endIdx = Math.min(filtered.length, idx + wa + 1)
      } else if (typeof opts?.beforeSeq === 'number') {
        const pos = filtered.findIndex((t) => t.turnIndex >= opts.beforeSeq!)
        endIdx = pos >= 0 ? pos : filtered.length
        startIdx = Math.max(0, endIdx - limit)
      } else if (typeof opts?.afterSeq === 'number') {
        const pos = filtered.findIndex((t) => t.turnIndex > opts.afterSeq!)
        startIdx = pos >= 0 ? pos : filtered.length
        endIdx = Math.min(filtered.length, startIdx + limit)
      }

      const slice = filtered.slice(startIdx, endIdx)
      const first = slice[0]?.turnIndex ?? null
      const last = slice.at(-1)?.turnIndex ?? null
      const hasPrev = startIdx > 0
      const hasNext = endIdx < filtered.length
      const lines = slice.map((t) => {
        const ts = new Date(t.ts).toISOString().slice(0, 19).replace('T', ' ')
        const parts = [
          `Turn #${t.turnIndex} [${ts}] (${t.turnId.slice(0, 8)}, seq=${t.firstSeq}..${t.lastSeq}, ${t.status}, tools=${t.toolCalls}, $${t.costUsd.toFixed(4)})`,
          `  Chain: ${t.chain.join(' -> ') || 'none'}`,
          `  Task: ${t.task}`,
        ]
        if (t.outcome) parts.push(`  Outcome: ${t.outcome}`)
        if (t.reportPath) parts.push(`  Report: ${t.reportPath}`)
        if (t.error) parts.push(`  Error: ${t.error}`)
        return parts.join('\n')
      })

      const header = `Relay turns (session=${sessionId.slice(0, 8)}, showing ${slice.length}/${filtered.length}, range=${first ?? '-'}..${last ?? '-'}, hasPrev=${hasPrev}${hasPrev && first ? ` beforeSeq=${first}` : ''}, hasNext=${hasNext}${hasNext && last ? ` afterSeq=${last}` : ''}):`
      return {
        sessionId,
        level: 'turns',
        total: filtered.length,
        returnedRange: first !== null && last !== null ? [first, last] : null,
        hasPrev,
        hasNext,
        prevCursor: hasPrev ? first : null,
        nextCursor: hasNext ? last : null,
        formatted: `${header}\n${lines.join('\n')}`,
      }
    }

    // Raw entries level with pagination
    let filtered = all
    if (opts?.turnId) {
      filtered = filtered.filter((e) => e.turnId === opts.turnId || e.turnId.startsWith(opts.turnId!))
    }
    if (opts?.kind) filtered = filtered.filter((e) => e.kind === opts.kind)
    if (opts?.tier) {
      filtered = filtered.filter(
        (e) =>
          ('tier' in e && e.tier === opts.tier) ||
          ('from' in e && e.from === opts.tier) ||
          ('to' in e && e.to === opts.tier),
      )
    }

    const limit = Math.min(Math.max(opts?.limit ?? opts?.tail ?? 25, 1), 100)
    let startIdx = Math.max(0, filtered.length - limit)
    let endIdx = filtered.length

    if (typeof opts?.aroundSeq === 'number') {
      const center = filtered.findIndex((e) => e.seq >= opts.aroundSeq!)
      const idx = center >= 0 ? center : Math.max(0, filtered.length - 1)
      const wb = Math.min(Math.max(opts.windowBefore ?? 10, 0), 50)
      const wa = Math.min(Math.max(opts.windowAfter ?? 10, 0), 50)
      startIdx = Math.max(0, idx - wb)
      endIdx = Math.min(filtered.length, idx + wa + 1)
    } else if (typeof opts?.beforeSeq === 'number') {
      const pos = filtered.findIndex((e) => e.seq >= opts.beforeSeq!)
      endIdx = pos >= 0 ? pos : filtered.length
      startIdx = Math.max(0, endIdx - limit)
    } else if (typeof opts?.afterSeq === 'number') {
      const pos = filtered.findIndex((e) => e.seq > opts.afterSeq!)
      startIdx = pos >= 0 ? pos : filtered.length
      endIdx = Math.min(filtered.length, startIdx + limit)
    }

    const slice = filtered.slice(startIdx, endIdx)
    const first = slice[0]?.seq ?? null
    const last = slice.at(-1)?.seq ?? null
    const hasPrev = startIdx > 0
    const hasNext = endIdx < filtered.length

    const lines = slice.map((e) => {
      const ts = new Date(e.ts).toISOString().slice(11, 19)
      switch (e.kind) {
        case 'user_task':
          return `#${e.seq} [${ts}] USER_TASK (${e.turnId.slice(0, 8)}): ${clip(e.text, maxChars)}`
        case 'unit_start':
          return `#${e.seq} [${ts}] UNIT_START ${e.tier} (${e.model}, spawn=${e.spawnMs}ms)`
        case 'unit_done':
          return `#${e.seq} [${ts}] UNIT_DONE ${e.tier} (${e.status}, ${e.durationMs}ms, tools=${e.toolCalls}, tok=${e.tokensIn}/${e.tokensOut}, $${e.costUsd.toFixed(4)}${e.error ? `, err=${e.error}` : ''})`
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

    const header = `Relay log (session=${sessionId.slice(0, 8)}, ${slice.length}/${filtered.length} matching entries, total=${all.length}, seq=${first ?? '-'}..${last ?? '-'}, hasPrev=${hasPrev}${hasPrev && first ? ` beforeSeq=${first}` : ''}, hasNext=${hasNext}${hasNext && last ? ` afterSeq=${last}` : ''}):`
    return {
      sessionId,
      level: 'entries',
      total: filtered.length,
      returnedRange: first !== null && last !== null ? [first, last] : null,
      hasPrev,
      hasNext,
      prevCursor: hasPrev ? first : null,
      nextCursor: hasNext ? last : null,
      formatted: `${header}\n${lines.join('\n')}`,
    }
  }

  async queryFormatted(
    sessionId: string,
    opts?: {
      level?: 'turns' | 'entries'
      limit?: number
      tail?: number
      beforeSeq?: number
      afterSeq?: number
      aroundSeq?: number
      windowBefore?: number
      windowAfter?: number
      kind?: string
      tier?: string
      turnId?: string
      maxEntryChars?: number
    },
  ): Promise<string> {
    const res = await this.queryPaginated(sessionId, opts)
    return res.formatted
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
