import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { cosineSimilarity, embedDocument, embedQuery } from './embeddings.ts'
import type { EmbeddingConfig } from './relay-config.ts'
import type { RelayLogEntry, RelayLogStore } from './relay-log.ts'
import { resolveEmbeddingApiKey } from './relay-config.ts'

export type OntologyEntityKind = 'ticket' | 'pr' | 'repo' | 'file' | 'report' | 'skill' | 'mcp_server'

export type TurnGraphRow = {
  turnId: string
  sessionId: string
  seq: number
  ts: number
  userText: string
  outcomeSummary: string
  chain: string
  reportPath: string | null
  costUsd: number
  status: string
}

export type SearchHit = TurnGraphRow & {
  score: number
  bm25Rank?: number
  vectorScore?: number
  matchedEntities: string[]
}

export type HistoryGraphSearchResult = {
  query: string
  usedVector: boolean
  vectorReason?: string
  hits: SearchHit[]
  window: {
    anchorTurnId: string | null
    before: TurnGraphRow[]
    after: TurnGraphRow[]
  }
  ontologyMap: Array<{
    entityId: string
    kind: string
    label: string
    rel: string
    relatedTurns: Array<{ turnId: string; sessionId: string; seq: number; ts: number; userText: string }>
  }>
  formatted: string
}

export type HistoryGraphTraverseResult = {
  nodeId: string
  nodeKind: 'turn' | 'entity' | 'not_found'
  turn?: TurnGraphRow
  window?: { before: TurnGraphRow[]; after: TurnGraphRow[] }
  connections: Array<{
    entityId?: string
    kind?: string
    label?: string
    rel: string
    direction: 'out' | 'in'
    turns: TurnGraphRow[]
  }>
  formatted: string
}

const NON_TICKET_PREFIXES = new Set([
  'UTF', 'HTTP', 'HTTPS', 'SHA', 'MD', 'EC', 'ES', 'TLS', 'SSL', 'GPT', 'NODE',
  'CERBERUS', 'TIER', 'WIN', 'ARM', 'X', 'API', 'SDK', 'RFC', 'ISO', 'EXIT',
])

const TICKET_RE = /\b([A-Z]{2,10})-(\d{2,6})\b/g
const GH_PR_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g
const GH_PR_SHORT_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`
}

function toFloat32Buffer(vec: number[]): Buffer {
  const f32 = new Float32Array(vec)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
}

function fromFloat32Buffer(buf: Uint8Array): number[] {
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4))
  return Array.from(f32)
}

function sanitizeFtsQuery(query: string): string {
  const tokens = query
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12)
  if (!tokens.length) return ''
  return tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ')
}

type ExtractedTurn = {
  turnId: string
  sessionId: string
  seq: number
  ts: number
  userText: string
  outcomeSummary: string
  chain: string
  reportPath: string | null
  costUsd: number
  status: string
  entities: Array<{ entityId: string; kind: OntologyEntityKind; label: string; rel: string; evidence?: string }>
}

function extractEntitiesFromText(text: string, out: ExtractedTurn['entities'], seen: Set<string>, rel = 'MENTIONS') {
  for (const m of text.matchAll(TICKET_RE)) {
    const prefix = m[1]!
    if (NON_TICKET_PREFIXES.has(prefix)) continue
    const label = `${prefix}-${m[2]!}`
    const entityId = `ticket:${label}`
    const k = `${entityId}|${rel}`
    if (!seen.has(k)) {
      seen.add(k)
      out.push({ entityId, kind: 'ticket', label, rel })
    }
  }
  for (const m of text.matchAll(GH_PR_URL_RE)) {
    const repo = m[1]!
    const pr = `${repo}#${m[2]!}`
    for (const [entityId, kind, label] of [
      [`pr:${pr}`, 'pr', pr] as const,
      [`repo:${repo}`, 'repo', repo] as const,
    ]) {
      const k = `${entityId}|${rel}`
      if (!seen.has(k)) {
        seen.add(k)
        out.push({ entityId, kind, label, rel })
      }
    }
  }
  for (const m of text.matchAll(GH_PR_SHORT_RE)) {
    const repo = m[1]!
    const pr = `${repo}#${m[2]!}`
    for (const [entityId, kind, label] of [
      [`pr:${pr}`, 'pr', pr] as const,
      [`repo:${repo}`, 'repo', repo] as const,
    ]) {
      const k = `${entityId}|${rel}`
      if (!seen.has(k)) {
        seen.add(k)
        out.push({ entityId, kind, label, rel })
      }
    }
  }
}

export function extractTurnsFromEntries(sessionId: string, entries: RelayLogEntry[]): ExtractedTurn[] {
  const byTurn = new Map<
    string,
    {
      turnId: string
      seq: number
      ts: number
      userText: string
      outcomeSummary: string
      chain: string[]
      reportPath: string | null
      costUsd: number
      status: string
      entities: ExtractedTurn['entities']
      seen: Set<string>
    }
  >()
  const order: string[] = []

  const addEntity = (
    t: NonNullable<ReturnType<typeof byTurn.get>>,
    kind: OntologyEntityKind,
    label: string,
    rel: string,
    evidence?: string,
  ) => {
    const clean = label.trim()
    if (!clean) return
    const entityId = `${kind}:${clean}`
    const k = `${entityId}|${rel}`
    if (t.seen.has(k)) return
    t.seen.add(k)
    t.entities.push({ entityId, kind, label: clean, rel, evidence })
  }

  for (const e of entries) {
    let t = byTurn.get(e.turnId)
    if (!t) {
      t = {
        turnId: e.turnId,
        seq: order.length + 1,
        ts: e.ts,
        userText: '',
        outcomeSummary: '',
        chain: [],
        reportPath: null,
        costUsd: 0,
        status: 'in_progress',
        entities: [],
        seen: new Set(),
      }
      byTurn.set(e.turnId, t)
      order.push(e.turnId)
    }

    if (e.kind === 'user_task') {
      t.userText = e.text
      t.ts = e.ts
      extractEntitiesFromText(e.text, t.entities, t.seen, 'MENTIONS')
    } else if (e.kind === 'unit_start') {
      t.chain.push(`${e.tier}(${e.model})`)
    } else if (e.kind === 'unit_done') {
      t.costUsd += e.costUsd
      if (e.status === 'halted') t.status = 'halted'
    } else if (e.kind === 'tool_call') {
      const inp = e.input || {}
      const fp = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.path === 'string' ? inp.path : ''
      if (fp && (e.name === 'Read' || e.name === 'read_file')) {
        addEntity(t, 'file', fp, 'READ_FILE')
      } else if (fp && (e.name === 'Edit' || e.name === 'Write' || e.name === 'edit_file' || e.name === 'write_file')) {
        addEntity(t, 'file', fp, 'MODIFIED_FILE')
      } else if (e.name === 'load_skill' && typeof inp.name === 'string') {
        addEntity(t, 'skill', inp.name, 'USED_SKILL')
      } else if (e.name === 'mcp_run' && typeof inp.server === 'string') {
        addEntity(t, 'mcp_server', inp.server, 'USED_MCP')
      }
    } else if (e.kind === 'handover') {
      extractEntitiesFromText(e.brief, t.entities, t.seen, 'MENTIONS')
      for (const art of e.artifacts) {
        if (art.trim()) addEntity(t, 'file', art, 'MENTIONS')
      }
    } else if (e.kind === 'finish') {
      t.status = 'complete'
      t.outcomeSummary = e.whatToSay
      if (e.reportPath) {
        t.reportPath = e.reportPath
        addEntity(t, 'report', e.reportPath, 'WROTE_REPORT')
      }
      extractEntitiesFromText(e.whatToSay, t.entities, t.seen, 'MENTIONS')
    } else if (e.kind === 'output') {
      t.status = 'complete'
      if (!t.outcomeSummary) t.outcomeSummary = e.rawText
      extractEntitiesFromText(e.rawText, t.entities, t.seen, 'MENTIONS')
    }
  }

  return order.map((id) => {
    const t = byTurn.get(id)!
    return {
      turnId: t.turnId,
      sessionId,
      seq: t.seq,
      ts: t.ts,
      userText: t.userText || '(no user text)',
      outcomeSummary: t.outcomeSummary,
      chain: t.chain.join(' -> '),
      reportPath: t.reportPath,
      costUsd: t.costUsd,
      status: t.status,
      entities: t.entities,
    }
  })
}

export class HistoryGraphStore {
  readonly dbPath: string
  private db: DatabaseSync

  constructor(harnessDataDir: string) {
    const dir = join(harnessDataDir, 'history-graph')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.dbPath = join(dir, 'graph.db')
    this.db = new DatabaseSync(this.dbPath)
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        user_text TEXT NOT NULL,
        outcome_summary TEXT NOT NULL,
        chain TEXT NOT NULL,
        report_path TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'complete',
        embedding BLOB,
        embedding_model TEXT,
        embedding_dims INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, seq);

      CREATE TABLE IF NOT EXISTS entities (
        entity_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        first_seen_ts INTEGER NOT NULL,
        last_seen_ts INTEGER NOT NULL,
        mention_count INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);

      CREATE TABLE IF NOT EXISTS edges (
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        rel TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        evidence TEXT,
        ts INTEGER NOT NULL,
        PRIMARY KEY (src_id, dst_id, rel)
      );
      CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_id, rel);
      CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_id, rel);

      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        turn_id UNINDEXED,
        session_id UNINDEXED,
        content,
        entities_text
      );
    `)
  }

  close(): void {
    this.db.close()
  }

  getStats(): {
    dbPath: string
    sessions: number
    turns: number
    embeddedTurns: number
    entities: number
    edges: number
    embeddingModels: Array<{ model: string | null; dims: number | null; count: number }>
  } {
    const sessions = (this.db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number }).c
    const turns = (this.db.prepare('SELECT COUNT(*) AS c FROM turns').get() as { c: number }).c
    const embeddedTurns = (this.db.prepare('SELECT COUNT(*) AS c FROM turns WHERE embedding IS NOT NULL').get() as { c: number }).c
    const entities = (this.db.prepare('SELECT COUNT(*) AS c FROM entities').get() as { c: number }).c
    const edges = (this.db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number }).c
    const embeddingModels = this.db
      .prepare('SELECT embedding_model AS model, embedding_dims AS dims, COUNT(*) AS count FROM turns WHERE embedding IS NOT NULL GROUP BY embedding_model, embedding_dims')
      .all() as Array<{ model: string | null; dims: number | null; count: number }>
    return { dbPath: this.dbPath, sessions, turns, embeddedTurns, entities, edges, embeddingModels }
  }

  async indexSessionFromEntries(
    sessionId: string,
    entries: RelayLogEntry[],
    embeddingCfg?: EmbeddingConfig,
    opts?: { skipEmbedding?: boolean; minIntervalMs?: number; onlyTurnId?: string },
  ): Promise<{ indexedTurns: number; embedded: number; embedErrors: number }> {
    const turns = extractTurnsFromEntries(sessionId, entries)
    if (!turns.length) return { indexedTurns: 0, embedded: 0, embedErrors: 0 }

    const minTs = turns[0]!.ts
    const maxTs = turns.at(-1)!.ts
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, created_at, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET updated_at = MAX(updated_at, excluded.updated_at)`,
      )
      .run(sessionId, minTs, maxTs)

    const upsertTurn = this.db.prepare(`
      INSERT INTO turns (turn_id, session_id, seq, ts, user_text, outcome_summary, chain, report_path, cost_usd, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET
        seq = excluded.seq,
        ts = excluded.ts,
        user_text = excluded.user_text,
        outcome_summary = excluded.outcome_summary,
        chain = excluded.chain,
        report_path = excluded.report_path,
        cost_usd = excluded.cost_usd,
        status = excluded.status
    `)

    const upsertEntity = this.db.prepare(`
      INSERT INTO entities (entity_id, kind, label, first_seen_ts, last_seen_ts, mention_count)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(entity_id) DO UPDATE SET
        last_seen_ts = MAX(last_seen_ts, excluded.last_seen_ts),
        mention_count = mention_count + 1
    `)

    const upsertEdge = this.db.prepare(`
      INSERT OR REPLACE INTO edges (src_id, dst_id, rel, weight, evidence, ts)
      VALUES (?, ?, ?, ?, ?, ?)
    `)

    const delFts = this.db.prepare('DELETE FROM turns_fts WHERE turn_id = ?')
    const insFts = this.db.prepare('INSERT INTO turns_fts (turn_id, session_id, content, entities_text) VALUES (?, ?, ?, ?)')

    let indexedTurns = 0
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!
      if (opts?.onlyTurnId && t.turnId !== opts.onlyTurnId) continue

      upsertTurn.run(t.turnId, sessionId, t.seq, t.ts, t.userText, t.outcomeSummary, t.chain, t.reportPath, t.costUsd, t.status)
      const entitiesText = t.entities.map((e) => `${e.kind}:${e.label}`).join(' ')
      delFts.run(t.turnId)
      insFts.run(t.turnId, sessionId, `${t.userText}\n${t.outcomeSummary}`, entitiesText)

      for (const ent of t.entities) {
        upsertEntity.run(ent.entityId, ent.kind, ent.label, t.ts, t.ts)
        upsertEdge.run(t.turnId, ent.entityId, ent.rel, 1.0, ent.evidence ?? null, t.ts)
      }

      if (i > 0) {
        const prev = turns[i - 1]!
        upsertEdge.run(prev.turnId, t.turnId, 'NEXT_TURN', 1.0, null, t.ts)
        upsertEdge.run(t.turnId, prev.turnId, 'PREV_TURN', 1.0, null, t.ts)
      }
      indexedTurns++
    }

    let embedded = 0
    let embedErrors = 0
    const canEmbed =
      !opts?.skipEmbedding &&
      embeddingCfg?.enabled &&
      Boolean(resolveEmbeddingApiKey(embeddingCfg))

    if (canEmbed && embeddingCfg) {
      const targetModel = embeddingCfg.model.trim().replace(/^models\//, '')
      const targetDims = embeddingCfg.dimensions
      const selectEmb = this.db.prepare('SELECT embedding_model, embedding_dims, embedding FROM turns WHERE turn_id = ?')
      const updateEmb = this.db.prepare('UPDATE turns SET embedding = ?, embedding_model = ?, embedding_dims = ? WHERE turn_id = ?')

      for (const t of turns) {
        if (opts?.onlyTurnId && t.turnId !== opts.onlyTurnId) continue
        const existing = selectEmb.get(t.turnId) as { embedding_model?: string; embedding_dims?: number; embedding?: Uint8Array } | undefined
        if (existing?.embedding && existing.embedding_model === targetModel && existing.embedding_dims === targetDims) {
          continue
        }
        const docBody = [
          `User: ${clip(t.userText, 1200)}`,
          t.outcomeSummary ? `Outcome: ${clip(t.outcomeSummary, 1200)}` : '',
          t.entities.length ? `Entities: ${t.entities.map((e) => e.label).slice(0, 20).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('\n')
        try {
          const res = await embedDocument(
            embeddingCfg,
            docBody,
            `session:${sessionId.slice(0, 8)} turn:${t.seq}`,
            undefined,
          )
          // Rate-limit spacing if backfilling
          if (opts?.minIntervalMs && opts.minIntervalMs > 0) {
            await new Promise((r) => setTimeout(r, opts.minIntervalMs))
          }
          updateEmb.run(toFloat32Buffer(res.vector), res.model, res.dimensions, t.turnId)
          embedded++
        } catch {
          embedErrors++
        }
      }
    }

    return { indexedTurns, embedded, embedErrors }
  }

  async backfillFromRelayLog(
    relayLog: RelayLogStore,
    embeddingCfg?: EmbeddingConfig,
    opts?: { skipEmbedding?: boolean; minIntervalMs?: number },
  ): Promise<{ sessions: number; indexedTurns: number; embedded: number; embedErrors: number }> {
    const sessions = await relayLog.listSessions()
    let indexedTurns = 0
    let embedded = 0
    let embedErrors = 0
    for (const sid of sessions) {
      const entries = await relayLog.read(sid)
      const r = await this.indexSessionFromEntries(sid, entries, embeddingCfg, {
        skipEmbedding: opts?.skipEmbedding,
        minIntervalMs: opts?.minIntervalMs ?? 120,
      })
      indexedTurns += r.indexedTurns
      embedded += r.embedded
      embedErrors += r.embedErrors
    }
    return { sessions: sessions.length, indexedTurns, embedded, embedErrors }
  }

  private getTemporalWindow(sessionId: string, seq: number, before: number, after: number): { before: TurnGraphRow[]; after: TurnGraphRow[] } {
    const beforeRows = this.db
      .prepare(
        `SELECT turn_id AS turnId, session_id AS sessionId, seq, ts, user_text AS userText, outcome_summary AS outcomeSummary, chain, report_path AS reportPath, cost_usd AS costUsd, status
         FROM turns WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
      )
      .all(sessionId, seq, before) as TurnGraphRow[]
    beforeRows.reverse()

    const afterRows = this.db
      .prepare(
        `SELECT turn_id AS turnId, session_id AS sessionId, seq, ts, user_text AS userText, outcome_summary AS outcomeSummary, chain, report_path AS reportPath, cost_usd AS costUsd, status
         FROM turns WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(sessionId, seq, after) as TurnGraphRow[]

    return { before: beforeRows, after: afterRows }
  }

  private buildOntologyMap(anchorTurnId: string, hops: number): HistoryGraphSearchResult['ontologyMap'] {
    const directEdges = this.db
      .prepare(
        `SELECT e.dst_id AS entityId, ent.kind, ent.label, e.rel
         FROM edges e
         JOIN entities ent ON ent.entity_id = e.dst_id
         WHERE e.src_id = ?`,
      )
      .all(anchorTurnId) as Array<{ entityId: string; kind: string; label: string; rel: string }>

    const out: HistoryGraphSearchResult['ontologyMap'] = []
    const seenEntities = new Set<string>()

    const addEntityTurns = (ent: { entityId: string; kind: string; label: string; rel: string }) => {
      if (seenEntities.has(ent.entityId)) return
      seenEntities.add(ent.entityId)
      const related = this.db
        .prepare(
          `SELECT DISTINCT t.turn_id AS turnId, t.session_id AS sessionId, t.seq, t.ts, t.user_text AS userText
           FROM edges e
           JOIN turns t ON t.turn_id = e.src_id
           WHERE e.dst_id = ? AND t.turn_id != ?
           ORDER BY t.ts DESC LIMIT 8`,
        )
        .all(ent.entityId, anchorTurnId) as Array<{ turnId: string; sessionId: string; seq: number; ts: number; userText: string }>
      out.push({
        entityId: ent.entityId,
        kind: ent.kind,
        label: ent.label,
        rel: ent.rel,
        relatedTurns: related,
      })
    }

    for (const ent of directEdges) addEntityTurns(ent)

    if (hops >= 2) {
      for (const item of [...out]) {
        for (const rt of item.relatedTurns.slice(0, 3)) {
          const hop2 = this.db
            .prepare(
              `SELECT e.dst_id AS entityId, ent.kind, ent.label, e.rel
               FROM edges e
               JOIN entities ent ON ent.entity_id = e.dst_id
               WHERE e.src_id = ? LIMIT 5`,
            )
            .all(rt.turnId) as Array<{ entityId: string; kind: string; label: string; rel: string }>
          for (const h2 of hop2) addEntityTurns(h2)
        }
      }
    }

    return out
  }

  async search(opts: {
    query: string
    sessionId?: string
    before?: number
    after?: number
    hops?: number
    topK?: number
    embeddingCfg?: EmbeddingConfig
  }): Promise<HistoryGraphSearchResult> {
    const query = opts.query.trim()
    const before = Math.min(Math.max(opts.before ?? 10, 0), 30)
    const after = Math.min(Math.max(opts.after ?? 10, 0), 30)
    const hops = Math.min(Math.max(opts.hops ?? 1, 1), 2)
    const topK = Math.min(Math.max(opts.topK ?? 5, 1), 15)

    // 1. Lexical FTS5 leg
    const ftsQuery = sanitizeFtsQuery(query)
    const bm25Ranks = new Map<string, number>()
    if (ftsQuery) {
      try {
        const sql = opts.sessionId
          ? `SELECT turn_id FROM turns_fts WHERE turns_fts MATCH ? AND session_id = ? ORDER BY bm25(turns_fts) LIMIT 25`
          : `SELECT turn_id FROM turns_fts WHERE turns_fts MATCH ? ORDER BY bm25(turns_fts) LIMIT 25`
        const rows = (opts.sessionId ? this.db.prepare(sql).all(ftsQuery, opts.sessionId) : this.db.prepare(sql).all(ftsQuery)) as Array<{ turn_id: string }>
        rows.forEach((r, idx) => bm25Ranks.set(r.turn_id, idx + 1))
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    // 2. Vector leg (only compare vectors from matching model + dimensions)
    let usedVector = false
    let vectorReason: string | undefined
    const vectorScores = new Map<string, number>()
    const vectorRanks = new Map<string, number>()
    const cfg = opts.embeddingCfg
    if (cfg?.enabled && resolveEmbeddingApiKey(cfg) && query) {
      try {
        const qEmb = await embedQuery(cfg, query, 'search result')
        const sql = opts.sessionId
          ? `SELECT turn_id, embedding FROM turns WHERE embedding IS NOT NULL AND embedding_model = ? AND embedding_dims = ? AND session_id = ?`
          : `SELECT turn_id, embedding FROM turns WHERE embedding IS NOT NULL AND embedding_model = ? AND embedding_dims = ?`
        const vecRows = (
          opts.sessionId
            ? this.db.prepare(sql).all(qEmb.model, qEmb.dimensions, opts.sessionId)
            : this.db.prepare(sql).all(qEmb.model, qEmb.dimensions)
        ) as Array<{ turn_id: string; embedding: Uint8Array }>

        const scored = vecRows
          .map((r) => ({ turnId: r.turn_id, sim: cosineSimilarity(qEmb.vector, fromFloat32Buffer(r.embedding)) }))
          .sort((a, b) => b.sim - a.sim)
        scored.slice(0, 25).forEach((s, idx) => {
          vectorScores.set(s.turnId, s.sim)
          vectorRanks.set(s.turnId, idx + 1)
        })
        usedVector = vecRows.length > 0
        if (!vecRows.length) vectorReason = 'no embedded turns for active model/dims yet'
      } catch (e) {
        vectorReason = e instanceof Error ? e.message : String(e)
      }
    } else if (cfg && !cfg.enabled) {
      vectorReason = 'embedding disabled'
    } else {
      vectorReason = 'no embedding API key configured'
    }

    // 3. Fuse candidates via Reciprocal Rank Fusion (RRF)
    const candidateIds = new Set<string>([...bm25Ranks.keys(), ...vectorRanks.keys()])
    const fused = [...candidateIds]
      .map((turnId) => {
        const br = bm25Ranks.get(turnId)
        const vr = vectorRanks.get(turnId)
        const rrf = (br ? 1 / (60 + br) : 0) + (vr ? 1.25 / (60 + vr) : 0)
        return { turnId, rrf, br, sim: vectorScores.get(turnId) }
      })
      .sort((a, b) => b.rrf - a.rrf)
      .slice(0, topK)

    const selectTurn = this.db.prepare(
      `SELECT turn_id AS turnId, session_id AS sessionId, seq, ts, user_text AS userText, outcome_summary AS outcomeSummary, chain, report_path AS reportPath, cost_usd AS costUsd, status
       FROM turns WHERE turn_id = ?`,
    )
    const selectEnts = this.db.prepare('SELECT dst_id FROM edges WHERE src_id = ?')

    const hits: SearchHit[] = []
    for (const c of fused) {
      const row = selectTurn.get(c.turnId) as TurnGraphRow | undefined
      if (!row) continue
      const ents = (selectEnts.all(c.turnId) as Array<{ dst_id: string }>).map((e) => e.dst_id)
      hits.push({
        ...row,
        score: Math.round(c.rrf * 10000) / 10000,
        ...(c.br !== undefined ? { bm25Rank: c.br } : {}),
        ...(c.sim !== undefined ? { vectorScore: Math.round(c.sim * 1000) / 1000 } : {}),
        matchedEntities: ents,
      })
    }

    const anchor = hits[0] ?? null
    const window = anchor
      ? { anchorTurnId: anchor.turnId, ...this.getTemporalWindow(anchor.sessionId, anchor.seq, before, after) }
      : { anchorTurnId: null, before: [], after: [] }
    const ontologyMap = anchor ? this.buildOntologyMap(anchor.turnId, hops) : []

    const lines: string[] = []
    lines.push(
      `History Graph Search: query="${query}" | mode=${usedVector ? 'hybrid(gemini-embedding-2 + FTS5 + ontology)' : `lexical+ontology (${vectorReason ?? 'fallback'})`} | hits=${hits.length}`,
    )
    if (!hits.length) {
      lines.push('(no matching turns found)')
    } else {
      lines.push('\n[Top Hits]')
      for (const h of hits) {
        const ts = new Date(h.ts).toISOString().slice(0, 19).replace('T', ' ')
        lines.push(
          `- [${h.sessionId.slice(0, 8)} #${h.seq} | ${ts} | turn=${h.turnId.slice(0, 8)} | score=${h.score}${h.vectorScore !== undefined ? ` sim=${h.vectorScore}` : ''}]`,
        )
        lines.push(`  User: ${clip(h.userText, 240)}`)
        if (h.outcomeSummary) lines.push(`  Outcome: ${clip(h.outcomeSummary, 240)}`)
        if (h.matchedEntities.length) lines.push(`  Entities: ${h.matchedEntities.slice(0, 8).join(', ')}`)
      }

      if (anchor) {
        lines.push(`\n[Temporal Window around ${anchor.sessionId.slice(0, 8)} #${anchor.seq} (-${before} / +${after})]`)
        for (const b of window.before) {
          const ts = new Date(b.ts).toISOString().slice(11, 19)
          lines.push(`  #${b.seq} [${ts}] (${b.turnId.slice(0, 8)}) ${clip(b.userText, 120)} -> ${clip(b.outcomeSummary || b.status, 120)}`)
        }
        lines.push(`  >> #${anchor.seq} [HIT] (${anchor.turnId.slice(0, 8)}) ${clip(anchor.userText, 140)}`)
        for (const a of window.after) {
          const ts = new Date(a.ts).toISOString().slice(11, 19)
          lines.push(`  #${a.seq} [${ts}] (${a.turnId.slice(0, 8)}) ${clip(a.userText, 120)} -> ${clip(a.outcomeSummary || a.status, 120)}`)
        }
      }

      if (ontologyMap.length) {
        lines.push(`\n[Ontology Map (${hops}-hop)]`)
        for (const m of ontologyMap) {
          const refs = m.relatedTurns.map((r) => `${r.sessionId.slice(0, 8)}#${r.seq}(${r.turnId.slice(0, 8)})`).join(', ')
          lines.push(`  ${m.entityId} (${m.rel}) -> ${refs || '(only in anchor turn)'}`)
        }
      }
    }

    return {
      query,
      usedVector,
      ...(vectorReason ? { vectorReason } : {}),
      hits,
      window,
      ontologyMap,
      formatted: lines.join('\n'),
    }
  }

  traverse(opts: { nodeId: string; hops?: number; before?: number; after?: number }): HistoryGraphTraverseResult {
    const raw = opts.nodeId.trim()
    const before = Math.min(Math.max(opts.before ?? 10, 0), 30)
    const after = Math.min(Math.max(opts.after ?? 10, 0), 30)
    const hops = Math.min(Math.max(opts.hops ?? 1, 1), 2)

    // Try entity match first
    const ent = this.db
      .prepare('SELECT entity_id AS entityId, kind, label FROM entities WHERE entity_id = ? OR label = ? LIMIT 1')
      .get(raw, raw) as { entityId: string; kind: string; label: string } | undefined

    if (ent) {
      const edges = this.db
        .prepare(
          `SELECT e.rel, t.turn_id AS turnId, t.session_id AS sessionId, t.seq, t.ts, t.user_text AS userText, t.outcome_summary AS outcomeSummary, t.chain, t.report_path AS reportPath, t.cost_usd AS costUsd, t.status
           FROM edges e
           JOIN turns t ON t.turn_id = e.src_id
           WHERE e.dst_id = ?
           ORDER BY t.ts DESC LIMIT 25`,
        )
        .all(ent.entityId) as Array<{ rel: string } & TurnGraphRow>

      const byRel = new Map<string, TurnGraphRow[]>()
      for (const row of edges) {
        const arr = byRel.get(row.rel) ?? []
        arr.push(row)
        byRel.set(row.rel, arr)
      }
      const connections = [...byRel.entries()].map(([rel, turns]) => ({
        entityId: ent.entityId,
        kind: ent.kind,
        label: ent.label,
        rel,
        direction: 'in' as const,
        turns,
      }))
      const lines = [`Ontology Traverse: ${ent.entityId} (${edges.length} linked turns)`]
      for (const c of connections) {
        lines.push(`  [${c.rel}]`)
        for (const t of c.turns) {
          const ts = new Date(t.ts).toISOString().slice(0, 19).replace('T', ' ')
          lines.push(`    - ${t.sessionId.slice(0, 8)}#${t.seq} [${ts}] (${t.turnId.slice(0, 8)}): ${clip(t.userText, 160)}`)
        }
      }
      return { nodeId: ent.entityId, nodeKind: 'entity', connections, formatted: lines.join('\n') }
    }

    // Try turn match (full UUID or 8-char prefix)
    const turn = this.db
      .prepare(
        `SELECT turn_id AS turnId, session_id AS sessionId, seq, ts, user_text AS userText, outcome_summary AS outcomeSummary, chain, report_path AS reportPath, cost_usd AS costUsd, status
         FROM turns WHERE turn_id = ? OR turn_id LIKE ? LIMIT 1`,
      )
      .get(raw, `${raw}%`) as TurnGraphRow | undefined

    if (turn) {
      const window = this.getTemporalWindow(turn.sessionId, turn.seq, before, after)
      const onto = this.buildOntologyMap(turn.turnId, hops)
      const connections = onto.map((o) => ({
        entityId: o.entityId,
        kind: o.kind,
        label: o.label,
        rel: o.rel,
        direction: 'out' as const,
        turns: o.relatedTurns.map((rt) => ({
          ...rt,
          outcomeSummary: '',
          chain: '',
          reportPath: null,
          costUsd: 0,
          status: 'complete',
        })),
      }))
      const lines = [
        `Turn Traverse: ${turn.sessionId.slice(0, 8)}#${turn.seq} (${turn.turnId.slice(0, 8)})`,
        `User: ${clip(turn.userText, 240)}`,
        ...(turn.outcomeSummary ? [`Outcome: ${clip(turn.outcomeSummary, 240)}`] : []),
        `\n[Window -${before} / +${after}]`,
        ...window.before.map((b) => `  #${b.seq} (${b.turnId.slice(0, 8)}) ${clip(b.userText, 120)}`),
        `  >> #${turn.seq} (${turn.turnId.slice(0, 8)}) [CURRENT]`,
        ...window.after.map((a) => `  #${a.seq} (${a.turnId.slice(0, 8)}) ${clip(a.userText, 120)}`),
        `\n[Connected Entities (${hops}-hop)]`,
        ...onto.map((o) => `  ${o.entityId} (${o.rel}) -> ${o.relatedTurns.map((r) => `${r.sessionId.slice(0, 8)}#${r.seq}`).join(', ') || 'none'}`),
      ]
      return { nodeId: turn.turnId, nodeKind: 'turn', turn, window, connections, formatted: lines.join('\n') }
    }

    return {
      nodeId: raw,
      nodeKind: 'not_found',
      connections: [],
      formatted: `Node "${raw}" not found in history graph.`,
    }
  }
}
