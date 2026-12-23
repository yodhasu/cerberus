import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { testEmbeddingConnection } from '../src/embeddings.ts'
import { HistoryGraphStore } from '../src/history-graph.ts'
import { loadPersistedRelaySettings, createDefaultRelayConfig } from '../src/relay-config.ts'
import { RelayLogStore } from '../src/relay-log.ts'
import { buildWorkspaceGraph, scoreCerberusTurn, toYaml, TrajectoryScorerStore } from '../src/trajectory-scorer.ts'

const makeTmp = (prefix) => {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

test('read_relay_log v2 paginates turns and entries with aroundSeq +/-10 and cursors', async () => {
  const dir = makeTmp('cerb-log')
  try {
    const store = new RelayLogStore(dir)
    const sid = 'sess-paginated'
    for (let i = 1; i <= 30; i++) {
      const turnId = `turn-${String(i).padStart(3, '0')}`
      await store.append(sid, { kind: 'user_task', turnId, text: `Task number ${i} about FDAE-${1000 + i}` })
      await store.append(sid, { kind: 'unit_start', turnId, tier: 'tier1', model: 'haiku', spawnMs: 0, brief: '' })
      await store.append(sid, { kind: 'tool_call', turnId, tier: 'tier1', id: `c${i}`, name: 'Read', input: { file_path: `src/f${i}.ts` } })
      await store.append(sid, { kind: 'tool_result', turnId, tier: 'tier1', id: `c${i}`, name: 'Read', ok: true, output: 'ok', durationMs: 5 })
      await store.append(sid, { kind: 'unit_done', turnId, tier: 'tier1', model: 'haiku', status: 'complete', durationMs: 100, toolCalls: 1, tokensIn: 10, tokensOut: 10, cacheRead: 0, costUsd: 0.001 })
      await store.append(sid, { kind: 'finish', turnId, from: 'tier1', whatToSay: `Done ${i}`, bubbleCount: 1 })
    }

    const page1 = await store.queryPaginated(sid, { level: 'turns', limit: 10 })
    assert.equal(page1.total, 30)
    assert.deepEqual(page1.returnedRange, [21, 30])
    assert.equal(page1.hasPrev, true)
    assert.equal(page1.hasNext, false)
    assert.equal(page1.prevCursor, 21)

    const page2 = await store.queryPaginated(sid, { level: 'turns', limit: 10, beforeSeq: page1.prevCursor })
    assert.deepEqual(page2.returnedRange, [11, 20])
    assert.equal(page2.hasPrev, true)
    assert.equal(page2.hasNext, true)

    const win = await store.queryPaginated(sid, { level: 'turns', aroundSeq: 15, windowBefore: 10, windowAfter: 10 })
    assert.deepEqual(win.returnedRange, [5, 25])
    assert.match(win.formatted, /Turn #5/)
    assert.match(win.formatted, /Turn #25/)

    const raw = await store.queryPaginated(sid, { level: 'entries', turnId: 'turn-015' })
    assert.equal(raw.level, 'entries')
    assert.equal(raw.total, 6)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HistoryGraphStore builds ontology edges, +/-10 window, FTS5 search, and traverse', async () => {
  const dir = makeTmp('cerb-graph')
  const graph = new HistoryGraphStore(dir)
  try {
    const relayLog = new RelayLogStore(dir)
    const sid = 'sess-onto'
    for (let i = 1; i <= 15; i++) {
      const turnId = `turn-${String(i).padStart(3, '0')}`
      const text = i === 5
        ? 'Investigate FDAE-4104 smmotorsport visit DP and https://github.com/Covena-AI/eden-flow-tools/pull/1982'
        : `Routine task ${i}`
      await relayLog.append(sid, { kind: 'user_task', turnId, text })
      if (i === 5 || i === 12) {
        await relayLog.append(sid, { kind: 'tool_call', turnId, tier: 'tier2', id: `e${i}`, name: 'Edit', input: { file_path: 'src/tools/smmotorsport.ts' } })
      }
      await relayLog.append(sid, { kind: 'finish', turnId, from: 'tier1', whatToSay: i === 5 ? 'Fixed FDAE-4104' : `Completed ${i}`, bubbleCount: 1 })
    }

    const idx = await graph.backfillFromRelayLog(relayLog, undefined, { skipEmbedding: true })
    assert.equal(idx.indexedTurns, 15)
    assert.equal(graph.getStats().turns, 15)

    const res = await graph.search({ query: 'FDAE-4104 smmotorsport', before: 10, after: 10, hops: 1 })
    assert.equal(res.usedVector, false)
    assert.ok(res.hits.length >= 1)
    assert.equal(res.hits[0].seq, 5)
    assert.equal(res.window.before.length, 4)
    assert.equal(res.window.after.length, 10)
    assert.ok(res.ontologyMap.some((m) => m.entityId === 'ticket:FDAE-4104'))
    assert.ok(res.ontologyMap.some((m) => m.entityId === 'pr:Covena-AI/eden-flow-tools#1982'))

    const travEnt = graph.traverse({ nodeId: 'file:src/tools/smmotorsport.ts' })
    assert.equal(travEnt.nodeKind, 'entity')
    assert.equal(travEnt.connections[0].turns.length, 2)

    const travTurn = graph.traverse({ nodeId: 'turn-005', before: 2, after: 3 })
    assert.equal(travTurn.nodeKind, 'turn')
    assert.equal(travTurn.window.before.length, 2)
    assert.equal(travTurn.window.after.length, 3)
  } finally {
    graph.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Live Gemini Embedding 2 connectivity + hybrid RAG-ontology search', async (t) => {
  const settingsFile = join(process.cwd(), 'data', 'harness', 'relay-settings.json')
  const cfg = createDefaultRelayConfig(join(process.cwd(), 'data', 'harness'))
  if (existsSync(join(process.cwd(), 'data', 'harness')) && existsSync(settingsFile)) {
    await loadPersistedRelaySettings(join(process.cwd(), 'data', 'harness'), cfg)
  }
  if (!cfg.embedding.apiKey && !process.env.GEMINI_API_KEY) {
    t.skip('No Gemini embedding key present in gitignored runtime config or env')
    return
  }

  const probe = await testEmbeddingConnection(cfg.embedding)
  assert.equal(probe.ok, true, `Expected live Gemini Embedding 2 probe OK, got: ${probe.error}`)
  assert.equal(probe.dimensions, 1536)

  const dir = makeTmp('cerb-live-rag')
  const graph = new HistoryGraphStore(dir)
  try {
    const entries = [
      { seq: 1, ts: Date.now() - 2000, turnId: 't-alpha', kind: 'user_task', text: 'Configure PostgreSQL read replica failover timeout' },
      { seq: 2, ts: Date.now() - 1500, turnId: 't-alpha', kind: 'finish', from: 'tier2', whatToSay: 'Updated statement_timeout and max_standby_streaming_delay', bubbleCount: 1 },
      { seq: 3, ts: Date.now() - 1000, turnId: 't-beta', kind: 'user_task', text: 'Why is the checkout CSS button misaligned on mobile?' },
      { seq: 4, ts: Date.now() - 500, turnId: 't-beta', kind: 'finish', from: 'tier2', whatToSay: 'Fixed flexbox gap in CheckoutButton.tsx', bubbleCount: 1 },
    ]
    const idx = await graph.indexSessionFromEntries('sess-live', entries, cfg.embedding)
    assert.equal(idx.embedded, 2)
    assert.equal(idx.embedErrors, 0)

    // Semantic query with zero keyword overlap ("database replication lag") should still rank t-alpha #1 via Gemini Embedding 2
    const searchRes = await graph.search({ query: 'database replication lag', embeddingCfg: cfg.embedding, topK: 2 })
    assert.equal(searchRes.usedVector, true)
    assert.equal(searchRes.hits[0].turnId, 't-alpha')
    assert.ok((searchRes.hits[0].vectorScore ?? 0) > 0.3)
  } finally {
    graph.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TrajectoryScorer deterministic scoring, state-aware duplicate check, bounded A*, YAML, and promotion gate', () => {
  const wsDir = makeTmp('cerb-ws')
  const dataDir = makeTmp('cerb-scorer-db')
  const store = new TrajectoryScorerStore(dataDir)
  try {
    mkdirSync(join(wsDir, 'src'), { recursive: true })
    mkdirSync(join(wsDir, 'tests'), { recursive: true })
    writeFileSync(join(wsDir, 'src', 'a.ts'), "import { b } from './b'\nexport const a = b + 1\n")
    writeFileSync(join(wsDir, 'src', 'b.ts'), 'export const b = 2\n')
    writeFileSync(join(wsDir, 'tests', 'a.test.ts'), "import { a } from '../src/a'\n")

    const wg = buildWorkspaceGraph(wsDir)
    assert.equal(wg.status, 'current')
    assert.deepEqual(wg.importedBy.get('src/b.ts'), ['src/a.ts'])

    const entries = [
      { seq: 1, ts: 1000, turnId: 'turn-score-1', kind: 'user_task', text: 'Fix a.ts' },
      { seq: 2, ts: 1100, turnId: 'turn-score-1', kind: 'tool_call', tier: 'tier2', id: 'c1', name: 'Read', input: { file_path: 'src/a.ts' } },
      { seq: 3, ts: 1110, turnId: 'turn-score-1', kind: 'tool_result', tier: 'tier2', id: 'c1', name: 'Read', ok: true, output: 'ok', durationMs: 10 },
      // Duplicate Read with no mutation in between
      { seq: 4, ts: 1120, turnId: 'turn-score-1', kind: 'tool_call', tier: 'tier2', id: 'c2', name: 'Read', input: { file_path: 'src/a.ts' } },
      { seq: 5, ts: 1130, turnId: 'turn-score-1', kind: 'tool_result', tier: 'tier2', id: 'c2', name: 'Read', ok: true, output: 'ok', durationMs: 10 },
      { seq: 6, ts: 1140, turnId: 'turn-score-1', kind: 'tool_call', tier: 'tier2', id: 'c3', name: 'Edit', input: { file_path: 'src/a.ts' } },
      { seq: 7, ts: 1150, turnId: 'turn-score-1', kind: 'tool_result', tier: 'tier2', id: 'c3', name: 'Edit', ok: true, output: 'ok', durationMs: 10 },
      // Re-reading after Edit is NOT a duplicate because state mutated
      { seq: 8, ts: 1160, turnId: 'turn-score-1', kind: 'tool_call', tier: 'tier2', id: 'c4', name: 'Read', input: { file_path: 'src/a.ts' } },
      { seq: 9, ts: 1170, turnId: 'turn-score-1', kind: 'tool_result', tier: 'tier2', id: 'c4', name: 'Read', ok: true, output: 'ok', durationMs: 10 },
      { seq: 10, ts: 1180, turnId: 'turn-score-1', kind: 'tool_call', tier: 'tier2', id: 'c5', name: 'Bash', input: { command: 'npm test' } },
      { seq: 11, ts: 1280, turnId: 'turn-score-1', kind: 'tool_result', tier: 'tier2', id: 'c5', name: 'Bash', ok: true, output: 'all pass', durationMs: 100 },
      { seq: 12, ts: 1300, turnId: 'turn-score-1', kind: 'finish', from: 'tier2', whatToSay: 'Fixed and tested', bubbleCount: 1 },
    ]

    const report = scoreCerberusTurn({ sessionId: 's1', turnId: 'turn-score-1', entries, workspaceGraph: wg })
    assert.equal(report.schema_version, '1.0')
    assert.equal(report.execution.duplicate_calls, 1)
    assert.equal(report.scores.goal_completion.value, 1)
    assert.equal(report.path_analysis.optimality_guaranteed, false)
    assert.ok(report.path_analysis.limitations.includes('Candidate path has not been executed'))
    assert.match(toYaml(report), /^schema_version: "1\.0"/m)

    store.saveReport(report)
    const candId = report.recommendations[0].id
    // Must refuse promotion before deterministic validation
    const unval = store.promoteCandidate(candId)
    assert.equal(unval.ok, false)

    // Validation with higher cost must be rejected
    const badVal = store.recordValidation({
      candidateId: candId,
      passed: true,
      candidateQuality: 0.9,
      baselineQuality: 0.9,
      candidateCost: 10,
      baselineCost: 5,
      riskScore: 0.1,
    })
    assert.equal(badVal.ok, false)
    assert.equal(badVal.state, 'rejected')

    // Validated lower-cost improvement passes and promotes with provenance
    const goodVal = store.recordValidation({
      candidateId: candId,
      passed: true,
      candidateQuality: 0.92,
      baselineQuality: 0.9,
      candidateCost: 3.8,
      baselineCost: 5.75,
      riskScore: 0.2,
    })
    assert.equal(goodVal.ok, true)
    const promoted = store.promoteCandidate(candId)
    assert.equal(promoted.ok, true)
    assert.equal(promoted.skill.provenance.source_report_ids[0], report.report_id)

    const dep = store.deprecateCandidate(candId)
    assert.equal(dep.ok, true)
    assert.equal(dep.state, 'deprecated')
  } finally {
    store.close()
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})
