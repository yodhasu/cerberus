#!/usr/bin/env node
// Standalone CLI for Cerberus Trajectory Scorer (runs outside chat, locally or inside Docker).
// Usage:
//   node harness/bin/score-action.mjs --list
//   node harness/bin/score-action.mjs --all [--format json|yaml] [--out <file>]
//   node harness/bin/score-action.mjs --session <id> [--task <turnId>] [--workspace <dir>]

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RelayLogStore } from '../src/relay-log.ts'
import { buildWorkspaceGraph, scoreCerberusTurn, toYaml, TrajectoryScorerStore } from '../src/trajectory-scorer.ts'

const argv = process.argv.slice(2)
const has = (flag) => argv.includes(`--${flag}`)
const val = (flag) => {
  const i = argv.indexOf(`--${flag}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined
}

if (has('help') || has('h')) {
  console.log(`Usage: node harness/bin/score-action.mjs [options]
  --list                  List all Cerberus relay sessions
  --all                   Score every turn across all Cerberus sessions
  --session <id>          Score a specific session (all turns unless --task is given)
  --task <turnId>         Score a single turnId (full or prefix)
  --workspace <dir>       Workspace root for dependency graph
  --data-dir <dir>        Harness data dir (default: HARNESS_DATA_DIR or ./data/harness)
  --format json|yaml      Output format (default: json)
  --out <path>            Write output to file
  --no-save               Do not save reports to scorer.db
  --reports               List stored score reports
  --candidates            List skill candidates`)
  process.exit(0)
}

const dataDir = resolve(val('data-dir') || process.env.HARNESS_DATA_DIR || './data/harness')
const format = val('format') === 'yaml' ? 'yaml' : 'json'
const outPath = val('out')
const save = !has('no-save')
const relayLog = new RelayLogStore(dataDir)
const store = new TrajectoryScorerStore(dataDir)

function emit(payload) {
  const text = format === 'yaml' ? toYaml(payload) : JSON.stringify(payload, null, 2)
  if (outPath) {
    writeFileSync(outPath, text + '\n', 'utf8')
    console.log(`Wrote ${text.length} bytes to ${outPath}`)
  } else {
    process.stdout.write(text + '\n')
  }
}

try {
  if (has('reports')) {
    emit(store.listReports(Number(val('limit') || 50)))
    process.exit(0)
  }
  if (has('candidates')) {
    emit(store.listCandidates())
    process.exit(0)
  }

  const sessions = await relayLog.listSessions()
  if (has('list')) {
    const rows = []
    for (const sid of sessions) {
      const entries = await relayLog.read(sid)
      const turnIds = [...new Set(entries.map((e) => e.turnId))]
      rows.push({ session_id: sid, turns: turnIds.length, entries: entries.length })
    }
    emit({ data_dir: dataDir, total_sessions: rows.length, sessions: rows })
    process.exit(0)
  }

  const wg = buildWorkspaceGraph(val('workspace'))
  const expansionLimit = Number(val('expansion-limit') || 100)

  if (has('all')) {
    const reports = []
    let totalToolCalls = 0
    let totalDuplicates = 0
    let totalRetries = 0
    for (const sid of sessions) {
      const entries = await relayLog.read(sid)
      const turnIds = [...new Set(entries.map((e) => e.turnId))]
      for (const tid of turnIds) {
        const rep = scoreCerberusTurn({ sessionId: sid, turnId: tid, entries, workspaceGraph: wg, expansionLimit })
        if (save) store.saveReport(rep)
        totalToolCalls += rep.execution.tool_calls
        totalDuplicates += rep.execution.duplicate_calls
        totalRetries += rep.execution.retries
        reports.push(rep)
      }
    }
    const avgScore = reports.length
      ? Math.round((reports.reduce((a, r) => a + (r.scores.overall_trajectory_score.value ?? 0), 0) / reports.length) * 1000) / 1000
      : null
    emit({
      schema_version: '1.0',
      mode: 'batch_all_sessions',
      data_dir: dataDir,
      store_db: store.dbPath,
      summary: {
        sessions_scored: sessions.length,
        turns_scored: reports.length,
        total_tool_calls: totalToolCalls,
        total_duplicate_calls: totalDuplicates,
        total_retries: totalRetries,
        avg_overall_trajectory_score: avgScore,
      },
      reports,
    })
    process.exit(0)
  }

  const sid = val('session') || sessions.at(-1)
  if (!sid) {
    emit({ schema_version: '1.0', status: 'insufficient_data', error: 'No relay sessions found.' })
    process.exit(1)
  }
  const entries = await relayLog.read(sid)
  const taskArg = val('task')
  if (taskArg) {
    const rep = scoreCerberusTurn({ sessionId: sid, turnId: taskArg, entries, workspaceGraph: wg, expansionLimit })
    if (save) store.saveReport(rep)
    emit(rep)
  } else {
    const turnIds = [...new Set(entries.map((e) => e.turnId))]
    const reports = turnIds.map((tid) => {
      const rep = scoreCerberusTurn({ sessionId: sid, turnId: tid, entries, workspaceGraph: wg, expansionLimit })
      if (save) store.saveReport(rep)
      return rep
    })
    emit({ schema_version: '1.0', session_id: sid, turns_scored: reports.length, reports })
  }
} finally {
  store.close()
}
