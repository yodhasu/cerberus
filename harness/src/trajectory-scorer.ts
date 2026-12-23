import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, extname, join, posix, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RelayLogEntry } from './relay-log.ts'

// Deterministic Experience-to-Skill Trajectory Scorer & Bounded A* Path Analyzer
// Zero LLM calls during `/score-action`. Produces immutable JSON/YAML report cards,
// separates goal_completion from trajectory_efficiency, and enforces validation gates
// before promoting any candidate procedure to an active skill.

export type DimensionStatus = 'measured' | 'estimated' | 'unknown'

export type DimensionScore = {
  value: number | null
  raw?: number | Record<string, number>
  status: DimensionStatus
  evidence?: string[]
}

export type ScoreFinding = {
  id: string
  type:
    | 'potentially_redundant_action'
    | 'retry_overhead'
    | 'missing_evidence_before_edit'
    | 'unverified_modification'
    | 'tool_failure'
    | 'timeout_unit_or_network_error'
  event_sequences: number[]
  confidence: number
  evidence: string[]
  status: 'candidate'
}

export type PathAnalysisResult = {
  status: 'bounded_analysis' | 'insufficient_data' | 'unsupported_transition'
  algorithm: 'astar' | 'dijkstra'
  expanded_states: number
  expansion_limit: number
  optimality_guaranteed: false
  baseline_cost: number
  candidate_cost: number | null
  candidate_path: string[]
  limitations: string[]
}

export type ScoreReport = {
  schema_version: '1.0'
  report_id: string
  task_id: string
  session_id: string
  scoring_version: string
  created_at: string
  source: {
    timeline_id: string
    workspace_snapshot: string
    workspace_graph_version: string
    workspace_graph_status: 'current' | 'stale' | 'unavailable'
    trace_complete: boolean
  }
  execution: {
    status: 'completed' | 'halted' | 'in_progress' | 'insufficient_data'
    tool_calls: number
    retries: number
    duplicate_calls: number
    failed_calls: number
    duration_ms: number
    cost_usd: number
    files_read: string[]
    files_modified: string[]
    tests_run: number
  }
  scores: {
    goal_completion: DimensionScore
    trajectory_efficiency: DimensionScore
    tool_selection: DimensionScore
    argument_quality: DimensionScore
    evidence_coverage: DimensionScore
    step_justification: DimensionScore
    redundancy: DimensionScore
    risk: DimensionScore
    recovery_quality: DimensionScore
    overall_trajectory_score: {
      value: number | null
      status: 'composite' | 'unknown'
      measured_dimensions: number
      total_dimensions: number
      note: string
    }
  }
  findings: ScoreFinding[]
  path_analysis: PathAnalysisResult
  recommendations: Array<{
    id: string
    title?: string
    type: 'procedure_candidate'
    preconditions: string[]
    proposed_steps: string[]
    expected_effect: {
      tool_calls_saved: number
      estimated_cost_reduction: number
    }
    confidence: number
    validation_status: 'pending'
  }>
  validation: {
    output_tests: 'passed' | 'failed' | 'not_run'
    trajectory_validation: 'pending'
    recommendation_status: 'candidate'
  }
  limitations: string[]
}

export type WorkspaceGraph = {
  version: string
  indexed_at: string
  parser_version: string
  git_revision: string
  dirty: boolean
  status: 'current' | 'unavailable'
  nodes: Map<string, { path: string; kind: 'file' | 'test' | 'config' }>
  imports: Map<string, string[]>
  importedBy: Map<string, string[]>
  testedBy: Map<string, string[]>
}

const SCORING_VERSION = '0.1.0'
const PARSER_VERSION = '0.1.0'
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '_wt', 'build', 'target', '__pycache__'])
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go'])
const IMPORT_RE = /(?:import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\))/g

function clip01(n: number): number {
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000))
}

function readGitHeadSync(root: string): string {
  try {
    const headPath = join(root, '.git', 'HEAD')
    if (!existsSync(headPath)) return 'nogit'
    const head = readFileSync(headPath, 'utf8').trim()
    if (head.startsWith('ref:')) {
      const refRel = head.slice(4).trim()
      const refPath = join(root, '.git', refRel)
      if (existsSync(refPath)) return readFileSync(refPath, 'utf8').trim().slice(0, 12)
    }
    return head.slice(0, 12)
  } catch {
    return 'unknown'
  }
}

function toPosixRel(root: string, full: string): string {
  return relative(root, full).split('\\').join('/')
}

export function buildWorkspaceGraph(workspaceRoot?: string, maxFiles = 2000): WorkspaceGraph {
  const empty: WorkspaceGraph = {
    version: 'graph_unavailable',
    indexed_at: new Date().toISOString(),
    parser_version: PARSER_VERSION,
    git_revision: 'unknown',
    dirty: false,
    status: 'unavailable',
    nodes: new Map(),
    imports: new Map(),
    importedBy: new Map(),
    testedBy: new Map(),
  }
  if (!workspaceRoot || !existsSync(workspaceRoot)) return empty

  const gitRev = readGitHeadSync(workspaceRoot)
  const nodes = new Map<string, { path: string; kind: 'file' | 'test' | 'config' }>()
  const queue = [workspaceRoot]

  try {
    while (queue.length && nodes.size < maxFiles) {
      const dir = queue.shift()!
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const ent of entries) {
        if (nodes.size >= maxFiles) break
        if (ent.isDirectory()) {
          if (!SKIP_DIRS.has(ent.name)) queue.push(join(dir, ent.name))
          continue
        }
        const full = join(dir, ent.name)
        const rel = toPosixRel(workspaceRoot, full)
        const isTest = /(?:^|\/)(?:test|tests|__tests__)\/|(?:\.test\.|\.spec\.|_test\.)/i.test(rel)
        const isCfg = /\.(?:json|ya?ml|toml|env|ini)$/i.test(ent.name)
        nodes.set(rel, { path: rel, kind: isTest ? 'test' : isCfg ? 'config' : 'file' })
      }
    }
  } catch {
    return empty
  }

  const imports = new Map<string, string[]>()
  const importedBy = new Map<string, string[]>()
  const testedBy = new Map<string, string[]>()

  const resolveRelImport = (fromRel: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null
    const base = posix.normalize(posix.join(posix.dirname(fromRel), spec))
    const candidates = [
      base,
      `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`,
      `${base}/index.ts`, `${base}/index.js`,
      base.replace(/\.js$/, '.ts'),
    ]
    for (const c of candidates) {
      if (nodes.has(c)) return c
    }
    return null
  }

  for (const [rel, node] of nodes) {
    const ext = extname(rel).toLowerCase()
    if (!CODE_EXTS.has(ext)) continue
    let src = ''
    try {
      src = readFileSync(join(workspaceRoot, rel), 'utf8')
    } catch {
      continue
    }
    const deps: string[] = []
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2]
      if (!spec) continue
      const target = resolveRelImport(rel, spec)
      if (!target || target === rel) continue
      if (!deps.includes(target)) deps.push(target)
      const rev = importedBy.get(target) ?? []
      if (!rev.includes(rel)) rev.push(rel)
      importedBy.set(target, rev)
      if (node.kind === 'test') {
        const tb = testedBy.get(target) ?? []
        if (!tb.includes(rel)) tb.push(rel)
        testedBy.set(target, tb)
      }
    }
    if (deps.length) imports.set(rel, deps)
  }

  const hash = createHash('sha1')
    .update(`${gitRev}:${nodes.size}:${imports.size}`)
    .digest('hex')
    .slice(0, 10)

  return {
    version: `graph_${hash}`,
    indexed_at: new Date().toISOString(),
    parser_version: PARSER_VERSION,
    git_revision: gitRev,
    dirty: false,
    status: 'current',
    nodes,
    imports,
    importedBy,
    testedBy,
  }
}

export function toYaml(value: unknown, indent = 0): string {
  const pad = '  '.repeat(indent)
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    if (/[\n\r:#{}\[\],&*?|<>=!%@`]|^\s|\s$|^$/.test(value) || /^(true|false|null|\d+(\.\d+)?)$/i.test(value)) {
      return JSON.stringify(value)
    }
    return value
  }
  if (Array.isArray(value)) {
    if (!value.length) return '[]'
    return value
      .map((item) => {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>)
          if (!entries.length) return `${pad}- {}`
          const [firstK, firstV] = entries[0]!
          const head = `${pad}- ${firstK}: ${firstV !== null && typeof firstV === 'object' ? '\n' + toYaml(firstV, indent + 2) : toYaml(firstV, 0)}`
          const rest = entries
            .slice(1)
            .map(([k, v]) => `${pad}  ${k}: ${v !== null && typeof v === 'object' && (!Array.isArray(v) || v.length) ? '\n' + toYaml(v, indent + 2) : toYaml(v, 0)}`)
          return [head, ...rest].join('\n')
        }
        return `${pad}- ${toYaml(item, indent + 1)}`
      })
      .join('\n')
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (!entries.length) return '{}'
  return entries
    .map(([k, v]) => {
      if (v !== null && typeof v === 'object' && (!Array.isArray(v) || v.length > 0)) {
        const isSmallObj = !Array.isArray(v) && Object.keys(v as object).length === 0
        if (isSmallObj) return `${pad}${k}: {}`
        return `${pad}${k}:\n${toYaml(v, indent + 1)}`
      }
      return `${pad}${k}: ${toYaml(v, 0)}`
    })
    .join('\n')
}

export function analyzeOptimalPath(opts: {
  filesRead: string[]
  filesModified: string[]
  testsRun: number
  toolCalls: number
  workspaceGraph: WorkspaceGraph
  expansionLimit?: number
}): PathAnalysisResult {
  const expansionLimit = Math.min(Math.max(opts.expansionLimit ?? 100, 10), 500)
  const targetFiles = [...new Set([...opts.filesModified, ...opts.filesRead.slice(0, 3)])]

  if (!targetFiles.length && opts.toolCalls === 0) {
    return {
      status: 'insufficient_data',
      algorithm: 'dijkstra',
      expanded_states: 0,
      expansion_limit: expansionLimit,
      optimality_guaranteed: false,
      baseline_cost: 0,
      candidate_cost: null,
      candidate_path: [],
      limitations: ['No observable file or tool interactions to model'],
    }
  }

  // Abstract task state S = (inspectedCount, modifiedCount, tested)
  const needInspect = Math.max(1, targetFiles.length)
  const needModify = opts.filesModified.length
  const needTest = opts.testsRun > 0 || needModify > 0 ? 1 : 0

  type NodeState = {
    inspected: number
    modified: number
    tested: number
    g: number
    path: string[]
  }

  const keyOf = (s: { inspected: number; modified: number; tested: number }) => `${s.inspected}:${s.modified}:${s.tested}`
  const isGoal = (s: NodeState) => s.inspected >= needInspect && s.modified >= needModify && s.tested >= needTest
  const heuristic = (s: NodeState) => (needInspect - s.inspected) * 1.0 + (needModify - s.modified) * 1.4 + (needTest - s.tested) * 1.2

  const open: NodeState[] = [{ inspected: 0, modified: 0, tested: 0, g: 0, path: [] }]
  const bestCost = new Map<string, number>([[keyOf(open[0]!), 0]])
  let expanded = 0
  const startedAt = Date.now()
  let winner: NodeState | null = null

  while (open.length && expanded < expansionLimit && Date.now() - startedAt < 250) {
    open.sort((a, b) => a.g + heuristic(a) - (b.g + heuristic(b)))
    const cur = open.shift()!
    expanded++

    if (isGoal(cur)) {
      winner = cur
      break
    }

    const successors: Array<{ next: Omit<NodeState, 'g' | 'path'>; label: string; cost: number }> = []
    if (cur.inspected < needInspect) {
      const f = targetFiles[cur.inspected] ?? 'target_file'
      successors.push({
        next: { inspected: cur.inspected + 1, modified: cur.modified, tested: cur.tested },
        label: `inspect:${f}`,
        cost: 1.0,
      })
      if (opts.workspaceGraph.status === 'current' && opts.workspaceGraph.importedBy.has(f)) {
        successors.push({
          next: { inspected: Math.min(needInspect, cur.inspected + 2), modified: cur.modified, tested: cur.tested },
          label: `inspect_with_dependents:${f}`,
          cost: 1.6,
        })
      }
    }
    if (cur.inspected >= Math.min(1, needInspect) && cur.modified < needModify) {
      const mf = opts.filesModified[cur.modified] ?? 'target_file'
      successors.push({
        next: { inspected: cur.inspected, modified: cur.modified + 1, tested: cur.tested },
        label: `modify:${mf}`,
        cost: 1.5,
      })
    }
    if (cur.modified >= needModify && cur.tested < needTest) {
      successors.push({
        next: { inspected: cur.inspected, modified: cur.modified, tested: 1 },
        label: 'run_targeted_tests',
        cost: 1.3,
      })
    }

    for (const s of successors) {
      const ng = cur.g + s.cost
      const k = keyOf(s.next)
      if (ng < (bestCost.get(k) ?? Infinity)) {
        bestCost.set(k, ng)
        open.push({ ...s.next, g: ng, path: [...cur.path, s.label] })
      }
    }
  }

  const baselineCost = Math.round((opts.toolCalls * 1.15) * 100) / 100
  return {
    status: 'bounded_analysis',
    algorithm: 'astar',
    expanded_states: expanded,
    expansion_limit: expansionLimit,
    optimality_guaranteed: false,
    baseline_cost: baselineCost,
    candidate_cost: winner ? Math.round(winner.g * 100) / 100 : null,
    candidate_path: winner ? winner.path : [],
    limitations: [
      'Candidate path has not been executed',
      'Cost model is heuristic',
      ...(opts.workspaceGraph.status !== 'current' ? ['Workspace dependency graph was unavailable or stale'] : []),
    ],
  }
}

export function scoreCerberusTurn(opts: {
  sessionId: string
  turnId: string
  entries: RelayLogEntry[]
  workspaceRoot?: string
  workspaceGraph?: WorkspaceGraph
  expansionLimit?: number
}): ScoreReport {
  const turnEntries = opts.entries.filter((e) => e.turnId === opts.turnId || e.turnId.startsWith(opts.turnId))
  const wg = opts.workspaceGraph ?? buildWorkspaceGraph(opts.workspaceRoot)

  if (!turnEntries.length) {
    throw new Error(`Turn "${opts.turnId}" not found in session "${opts.sessionId}".`)
  }

  const canonicalTurnId = turnEntries[0]!.turnId
  const toolCalls: Array<{
    seq: number
    id: string
    name: string
    input: Record<string, unknown>
    ok?: boolean
    output?: string
    durationMs?: number
  }> = []
  const byCallId = new Map<string, (typeof toolCalls)[number]>()

  let status: ScoreReport['execution']['status'] = 'in_progress'
  let totalDurationMs = 0
  let totalCostUsd = 0
  let finishEvidence = false
  let hasTestsPassed = false
  let hasTestsFailed = false
  let testsRun = 0

  const filesRead: string[] = []
  const filesModified: string[] = []
  const filesEdited: string[] = []
  const readSet = new Set<string>()
  const modSet = new Set<string>()
  const editSet = new Set<string>()
  const isScratchOrDoc = (p: string) =>
    /(?:^|[\\/])(?:\.?tmp[^\\/]*|\.francesca[\\/]tmp|reports?)[\\/]/i.test(p) || /\.(?:md|txt|log|csv)$/i.test(p)

  for (const e of turnEntries) {
    if (e.kind === 'tool_call') {
      const rec = { seq: e.seq, id: e.id, name: e.name, input: e.input || {} }
      toolCalls.push(rec)
      byCallId.set(e.id, rec)

      const fp = typeof rec.input.file_path === 'string' ? rec.input.file_path : typeof rec.input.path === 'string' ? rec.input.path : ''
      if (fp && (e.name === 'Read' || e.name === 'read_file') && !readSet.has(fp)) {
        readSet.add(fp)
        filesRead.push(fp)
      }
      if (fp && (e.name === 'Edit' || e.name === 'Write' || e.name === 'edit_file' || e.name === 'write_file') && !modSet.has(fp)) {
        modSet.add(fp)
        filesModified.push(fp)
      }
      if (fp && (e.name === 'Edit' || e.name === 'edit_file') && !editSet.has(fp)) {
        editSet.add(fp)
        filesEdited.push(fp)
      }
      if (e.name === 'Bash' && typeof rec.input.command === 'string') {
        if (/\b(test|vitest|jest|pytest|cargo test|tsc|check)\b/i.test(rec.input.command)) {
          testsRun++
        }
      }
    } else if (e.kind === 'tool_result') {
      const rec = byCallId.get(e.id)
      if (rec) {
        rec.ok = e.ok
        rec.output = e.output
        rec.durationMs = e.durationMs
        if (rec.name === 'Bash' && typeof rec.input.command === 'string' && /\b(test|vitest|jest|pytest|cargo test|tsc|check)\b/i.test(rec.input.command)) {
          if (e.ok) hasTestsPassed = true
          else hasTestsFailed = true
        }
      }
    } else if (e.kind === 'unit_done') {
      totalDurationMs += e.durationMs
      totalCostUsd += e.costUsd
      if (e.status === 'halted') status = 'halted'
    } else if (e.kind === 'finish' || e.kind === 'output') {
      status = 'completed'
      finishEvidence = true
    }
  }

  // Deterministic duplicate & retry detection (state-aware: resets when a mutating op runs)
  const seenSinceMutation = new Map<string, number>()
  let duplicateCalls = 0
  let retries = 0
  let failedCalls = 0
  const findings: ScoreFinding[] = []
  let findingIdx = 1

  const isMutating = (name: string, input: Record<string, unknown>) => {
    if (name === 'Edit' || name === 'Write' || name === 'edit_file' || name === 'write_file') return true
    if (name === 'Bash' && typeof input.command === 'string') {
      return /\b(rm|mv|cp|mkdir|touch|git (?:commit|add|checkout|reset|merge|rebase)|npm|pnpm|yarn|sed -i)\b/.test(input.command)
    }
    return false
  }

  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i]!
    const sig = `${tc.name}:${JSON.stringify(tc.input)}`
    if (tc.ok === false) {
      failedCalls++
      if (tc.output && /timed out after \d{1,3}ms|fetch failed/i.test(tc.output)) {
        findings.push({
          id: `finding_${String(findingIdx++).padStart(3, '0')}`,
          type: 'timeout_unit_or_network_error',
          event_sequences: [tc.seq],
          confidence: 0.95,
          evidence: [tc.output.slice(0, 140)],
          status: 'candidate',
        })
      }
    }
    if (i > 0 && toolCalls[i - 1]!.ok === false && toolCalls[i - 1]!.name === tc.name) {
      retries++
    }
    if (seenSinceMutation.has(sig)) {
      duplicateCalls++
      findings.push({
        id: `finding_${String(findingIdx++).padStart(3, '0')}`,
        type: 'potentially_redundant_action',
        event_sequences: [seenSinceMutation.get(sig)!, tc.seq],
        confidence: 0.88,
        evidence: ['Overlapping normalized tool call', 'No mutating workspace operation between calls'],
        status: 'candidate',
      })
    } else {
      seenSinceMutation.set(sig, tc.seq)
    }
    if (isMutating(tc.name, tc.input)) {
      seenSinceMutation.clear()
    }
  }

  // Evidence before modification check (only Edit on existing code files; Write of new scratch/docs is fine)
  const unreadMods = filesEdited.filter((f) => !readSet.has(f) && !isScratchOrDoc(f))
  if (unreadMods.length) {
    findings.push({
      id: `finding_${String(findingIdx++).padStart(3, '0')}`,
      type: 'missing_evidence_before_edit',
      event_sequences: toolCalls.filter((t) => t.name === 'Edit' || t.name === 'edit_file').map((t) => t.seq).slice(0, 5),
      confidence: 0.85,
      evidence: [`Edited without prior Read in turn: ${unreadMods.slice(0, 5).join(', ')}`],
      status: 'candidate',
    })
  }
  const codeFilesModified = filesModified.filter((f) => !isScratchOrDoc(f))
  if (codeFilesModified.length > 0 && testsRun === 0) {
    findings.push({
      id: `finding_${String(findingIdx++).padStart(3, '0')}`,
      type: 'unverified_modification',
      event_sequences: toolCalls.slice(-3).map((t) => t.seq),
      confidence: 0.78,
      evidence: [`Code files modified without test/typecheck execution: ${codeFilesModified.slice(0, 3).join(', ')}`],
      status: 'candidate',
    })
  }

  const nCalls = Math.max(1, toolCalls.length)
  const retryRatio = retries / nCalls
  const dupRatio = duplicateCalls / nCalls
  const failRatio = failedCalls / nCalls

  // Keep goal_completion and trajectory_efficiency strictly separate
  const goalCompletion: DimensionScore =
    status === 'halted'
      ? { value: 0.0, status: 'measured', evidence: ['unit_halted'] }
      : hasTestsFailed && !hasTestsPassed
        ? { value: 0.35, status: 'measured', evidence: ['validation:tests_failed'] }
        : hasTestsPassed
          ? { value: 1.0, status: 'measured', evidence: ['validation:tests_passed'] }
          : finishEvidence
            ? { value: 0.85, status: 'estimated', evidence: ['relay_finish_recorded_without_tests'] }
            : { value: null, status: 'unknown' }

  const redundancyScore = toolCalls.length ? clip01(1 - Math.min(1, dupRatio * 2.5)) : 1
  const efficiencyScore = toolCalls.length
    ? clip01(1 - Math.min(0.85, dupRatio * 1.5 + retryRatio * 1.2 + failRatio * 0.8 + Math.max(0, (toolCalls.length - 40) / 200)))
    : 1
  const evidenceScore =
    filesModified.length > 0
      ? clip01(((filesModified.length - unreadMods.length) / filesModified.length) * 0.7 + (testsRun > 0 ? 0.3 : 0))
      : filesRead.length > 0
        ? 0.9
        : null
  const riskScore = clip01(1 - Math.min(0.8, filesModified.length * 0.08 + (filesModified.length > 0 && testsRun === 0 ? 0.25 : 0)))
  const recoveryScore = failedCalls > 0 ? clip01(1 - Math.min(1, failedCalls / nCalls)) : null

  const measuredEntries: Array<[number, number]> = [
    [efficiencyScore, 0.3],
    [clip01(1 - failRatio), 0.2],
    [redundancyScore, 0.2],
    [riskScore, 0.15],
  ]
  if (evidenceScore !== null) measuredEntries.push([evidenceScore, 0.15])
  const wSum = measuredEntries.reduce((a, [, w]) => a + w, 0)
  const composite = wSum > 0 ? clip01(measuredEntries.reduce((a, [s, w]) => a + s * w, 0) / wSum) : null

  const pathAnalysis = analyzeOptimalPath({
    filesRead,
    filesModified,
    testsRun,
    toolCalls: toolCalls.length,
    workspaceGraph: wg,
    expansionLimit: opts.expansionLimit,
  })

  const userTaskText = turnEntries.find((e) => e.kind === 'user_task')
  const taskTitle =
    userTaskText && userTaskText.kind === 'user_task'
      ? userTaskText.text.replace(/\s+/g, ' ').trim().slice(0, 72)
      : `Turn ${canonicalTurnId.slice(0, 8)}`
  const costSaving = pathAnalysis.candidate_cost !== null ? pathAnalysis.baseline_cost - pathAnalysis.candidate_cost : 0
  const meaningfulSaving = toolCalls.length >= 3 && (duplicateCalls >= 1 || costSaving >= 2.5)

  const recommendations: ScoreReport['recommendations'] = []
  if (meaningfulSaving) {
    recommendations.push({
      id: `opt_${canonicalTurnId.slice(0, 8)}`,
      title: taskTitle,
      type: 'procedure_candidate',
      preconditions: [
        ...(filesModified.length ? [`Touches ${filesModified.slice(0, 3).join(', ')}`] : ['Similar task scope']),
        ...(wg.status === 'current' ? ['Workspace graph is current'] : []),
      ],
      proposed_steps: pathAnalysis.candidate_path.length ? pathAnalysis.candidate_path : ['Read target files once', 'Apply edit', 'Run targeted validation'],
      expected_effect: {
        tool_calls_saved: Math.max(duplicateCalls + retries, 1),
        estimated_cost_reduction: clip01(Math.min(0.5, (duplicateCalls + retries) / nCalls)),
      },
      confidence: duplicateCalls > 0 ? 0.85 : 0.65,
      validation_status: 'pending',
    })
  }

  return {
    schema_version: '1.0',
    report_id: `score_${canonicalTurnId.slice(0, 12)}`,
    task_id: canonicalTurnId,
    session_id: opts.sessionId,
    scoring_version: SCORING_VERSION,
    created_at: new Date().toISOString(),
    source: {
      timeline_id: canonicalTurnId,
      workspace_snapshot: wg.git_revision,
      workspace_graph_version: wg.version,
      workspace_graph_status: wg.status === 'current' ? 'current' : 'unavailable',
      trace_complete: status === 'completed',
    },
    execution: {
      status,
      tool_calls: toolCalls.length,
      retries,
      duplicate_calls: duplicateCalls,
      failed_calls: failedCalls,
      duration_ms: totalDurationMs,
      cost_usd: Math.round(totalCostUsd * 10000) / 10000,
      files_read: filesRead,
      files_modified: filesModified,
      tests_run: testsRun,
    },
    scores: {
      goal_completion: goalCompletion,
      trajectory_efficiency: {
        value: efficiencyScore,
        raw: { tool_calls: toolCalls.length, duration_ms: totalDurationMs, retries, duplicate_calls: duplicateCalls },
        status: 'estimated',
      },
      tool_selection: { value: clip01(1 - failRatio), raw: { failed_calls: failedCalls, total_calls: toolCalls.length }, status: 'measured' },
      argument_quality: { value: clip01(1 - failRatio * 0.8), status: 'estimated' },
      evidence_coverage: evidenceScore !== null ? { value: evidenceScore, status: 'measured' } : { value: null, status: 'unknown' },
      step_justification: { value: clip01(1 - dupRatio), status: 'estimated' },
      redundancy: { value: redundancyScore, raw: { duplicate_calls: duplicateCalls }, status: 'measured' },
      risk: { value: riskScore, raw: { files_modified: filesModified.length }, status: 'estimated' },
      recovery_quality: recoveryScore !== null ? { value: recoveryScore, status: 'measured' } : { value: null, status: 'unknown' },
      overall_trajectory_score: {
        value: composite,
        status: composite !== null ? 'composite' : 'unknown',
        measured_dimensions: measuredEntries.length,
        total_dimensions: 9,
        note: 'Configurable trajectory composite; goal_completion is kept separate.',
      },
    },
    findings,
    path_analysis: pathAnalysis,
    recommendations,
    validation: {
      output_tests: hasTestsPassed ? 'passed' : hasTestsFailed ? 'failed' : 'not_run',
      trajectory_validation: 'pending',
      recommendation_status: 'candidate',
    },
    limitations: [
      'Candidate path has not been executed',
      'Cost model is heuristic',
      ...(wg.status !== 'current' ? ['Workspace graph unavailable or stale'] : []),
    ],
  }
}

export type SkillCandidateState = 'observed' | 'proposed' | 'experimental' | 'validated' | 'promoted' | 'optimized' | 'rejected' | 'deprecated'

export class TrajectoryScorerStore {
  readonly dbPath: string
  private db: DatabaseSync

  constructor(dataDir: string) {
    const dir = join(dataDir, 'trajectory-scorer')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.dbPath = join(dir, 'scorer.db')
    this.db = new DatabaseSync(this.dbPath)
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS score_reports (
        report_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        overall_score REAL,
        goal_completion REAL,
        report_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skill_candidates (
        candidate_id TEXT PRIMARY KEY,
        source_report_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        preconditions_json TEXT NOT NULL,
        procedure_json TEXT NOT NULL,
        verification_json TEXT NOT NULL,
        fallback_json TEXT NOT NULL,
        baseline_cost REAL NOT NULL,
        candidate_cost REAL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS validation_runs (
        validation_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        passed INTEGER NOT NULL,
        candidate_quality REAL NOT NULL,
        baseline_quality REAL NOT NULL,
        candidate_cost REAL NOT NULL,
        baseline_cost REAL NOT NULL,
        risk_score REAL NOT NULL,
        notes TEXT,
        created_at TEXT NOT NULL
      );
    `)
    try { this.db.exec("ALTER TABLE skill_candidates ADD COLUMN title TEXT NOT NULL DEFAULT ''") } catch {}
  }

  close(): void {
    this.db.close()
  }

  saveReport(report: ScoreReport): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO score_reports (report_id, task_id, session_id, created_at, overall_score, goal_completion, report_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.report_id,
        report.task_id,
        report.session_id,
        report.created_at,
        report.scores.overall_trajectory_score.value,
        report.scores.goal_completion.value,
        JSON.stringify(report),
      )

    for (const rec of report.recommendations) {
      const existing = this.db.prepare('SELECT candidate_id, title FROM skill_candidates WHERE candidate_id = ?').get(rec.id) as { candidate_id: string; title?: string } | undefined
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO skill_candidates (candidate_id, source_report_id, title, state, preconditions_json, procedure_json, verification_json, fallback_json, baseline_cost, candidate_cost, updated_at)
             VALUES (?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            rec.id,
            report.report_id,
            rec.title || rec.id,
            JSON.stringify(rec.preconditions),
            JSON.stringify(rec.proposed_steps),
            JSON.stringify(['Relevant tests pass', 'No regression in correctness']),
            JSON.stringify(['If preconditions fail, fall back to standard exploration']),
            report.path_analysis.baseline_cost,
            report.path_analysis.candidate_cost,
            new Date().toISOString(),
          )
      } else if (!existing.title && rec.title) {
        this.db.prepare('UPDATE skill_candidates SET title = ? WHERE candidate_id = ?').run(rec.title, rec.id)
      }
    }
  }

  listReports(limit = 20): Array<{ reportId: string; taskId: string; sessionId: string; createdAt: string; overallScore: number | null; goalCompletion: number | null }> {
    return this.db
      .prepare(
        `SELECT report_id AS reportId, task_id AS taskId, session_id AS sessionId, created_at AS createdAt, overall_score AS overallScore, goal_completion AS goalCompletion
         FROM score_reports ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{ reportId: string; taskId: string; sessionId: string; createdAt: string; overallScore: number | null; goalCompletion: number | null }>
  }

  getReport(reportId: string): ScoreReport | null {
    const row = this.db.prepare('SELECT report_json FROM score_reports WHERE report_id = ?').get(reportId) as { report_json: string } | undefined
    return row ? (JSON.parse(row.report_json) as ScoreReport) : null
  }

  listCandidates(includeArchived = false): Array<{
    candidateId: string
    sourceReportId: string
    title: string
    state: SkillCandidateState
    preconditions: string[]
    procedure: string[]
    baselineCost: number
    candidateCost: number | null
    updatedAt: string
  }> {
    const where = includeArchived ? '' : "WHERE state NOT IN ('optimized', 'rejected', 'deprecated')"
    const rows = this.db
      .prepare(`SELECT * FROM skill_candidates ${where} ORDER BY (baseline_cost - COALESCE(candidate_cost, baseline_cost)) DESC, updated_at DESC LIMIT 50`)
      .all() as Array<Record<string, unknown>>
    return rows.map((r) => ({
      candidateId: String(r.candidate_id),
      sourceReportId: String(r.source_report_id),
      title: String(r.title || r.candidate_id),
      state: r.state as SkillCandidateState,
      preconditions: JSON.parse(String(r.preconditions_json)) as string[],
      procedure: JSON.parse(String(r.procedure_json)) as string[],
      baselineCost: Number(r.baseline_cost),
      candidateCost: r.candidate_cost !== null ? Number(r.candidate_cost) : null,
      updatedAt: String(r.updated_at),
    }))
  }

  markOptimized(candidateId: string): { ok: boolean; state: string; reason?: string } {
    const row = this.db.prepare('SELECT state FROM skill_candidates WHERE candidate_id = ?').get(candidateId) as { state: string } | undefined
    if (!row) return { ok: false, state: 'missing', reason: `Candidate ${candidateId} not found.` }
    this.db.prepare("UPDATE skill_candidates SET state = 'optimized', updated_at = ? WHERE candidate_id = ?").run(new Date().toISOString(), candidateId)
    return { ok: true, state: 'optimized' }
  }

  recordValidation(opts: {
    candidateId: string
    passed: boolean
    candidateQuality: number
    baselineQuality: number
    candidateCost: number
    baselineCost: number
    riskScore: number
    notes?: string
  }): { ok: boolean; state: SkillCandidateState; reason?: string } {
    const row = this.db.prepare('SELECT candidate_id FROM skill_candidates WHERE candidate_id = ?').get(opts.candidateId)
    if (!row) return { ok: false, state: 'rejected', reason: `Candidate ${opts.candidateId} not found.` }

    // Section 10.3 promotion gate: Q_p >= Q_b - eps (0.05), C_p < C_b, V_p == pass, R_p <= R_max (0.6)
    const eps = 0.05
    const rMax = 0.6
    const meetsRule =
      opts.passed &&
      opts.candidateQuality >= opts.baselineQuality - eps &&
      opts.candidateCost < opts.baselineCost &&
      opts.riskScore <= rMax

    const nextState: SkillCandidateState = meetsRule ? 'validated' : 'rejected'
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO validation_runs (validation_id, candidate_id, passed, candidate_quality, baseline_quality, candidate_cost, baseline_cost, risk_score, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `val_${Date.now().toString(36)}`,
        opts.candidateId,
        opts.passed ? 1 : 0,
        opts.candidateQuality,
        opts.baselineQuality,
        opts.candidateCost,
        opts.baselineCost,
        opts.riskScore,
        opts.notes ?? null,
        now,
      )
    this.db
      .prepare('UPDATE skill_candidates SET state = ?, candidate_cost = ?, updated_at = ? WHERE candidate_id = ?')
      .run(nextState, opts.candidateCost, now, opts.candidateId)

    return {
      ok: meetsRule,
      state: nextState,
      ...(!meetsRule ? { reason: 'Validation did not satisfy promotion rule (passed && Q_p >= Q_b - 0.05 && C_p < C_b && R_p <= 0.6).' } : {}),
    }
  }

  promoteCandidate(candidateId: string): { ok: boolean; state: string; skill?: Record<string, unknown>; reason?: string } {
    const row = this.db.prepare('SELECT * FROM skill_candidates WHERE candidate_id = ?').get(candidateId) as Record<string, unknown> | undefined
    if (!row) return { ok: false, state: 'missing', reason: `Candidate ${candidateId} not found.` }
    if (row.state !== 'validated') {
      return { ok: false, state: String(row.state), reason: `Cannot promote candidate in state "${row.state}"; deterministic validation must pass first.` }
    }
    const valRow = this.db
      .prepare('SELECT validation_id FROM validation_runs WHERE candidate_id = ? AND passed = 1 ORDER BY created_at DESC LIMIT 1')
      .get(candidateId) as { validation_id: string } | undefined
    if (!valRow) {
      return { ok: false, state: String(row.state), reason: 'No passing validation run recorded.' }
    }
    const now = new Date().toISOString()
    this.db.prepare('UPDATE skill_candidates SET state = ?, updated_at = ? WHERE candidate_id = ?').run('promoted', now, candidateId)
    return {
      ok: true,
      state: 'promoted',
      skill: {
        skill_id: candidateId,
        version: '1.0.0',
        status: 'active',
        preconditions: JSON.parse(String(row.preconditions_json)),
        procedure: JSON.parse(String(row.procedure_json)),
        verification: JSON.parse(String(row.verification_json)),
        fallback: JSON.parse(String(row.fallback_json)),
        provenance: {
          source_report_ids: [String(row.source_report_id)],
          validation_run_ids: [valRow.validation_id],
          promoted_at: now,
        },
      },
    }
  }

  deprecateCandidate(candidateId: string): { ok: boolean; state: string; reason?: string } {
    const row = this.db.prepare('SELECT state FROM skill_candidates WHERE candidate_id = ?').get(candidateId) as { state: string } | undefined
    if (!row) return { ok: false, state: 'missing', reason: `Candidate ${candidateId} not found.` }
    this.db.prepare('UPDATE skill_candidates SET state = ?, updated_at = ? WHERE candidate_id = ?').run('deprecated', new Date().toISOString(), candidateId)
    return { ok: true, state: 'deprecated' }
  }
}
