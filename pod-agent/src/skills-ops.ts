import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUILTIN_SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../builtin-skills')

export type PodSkill = {
  name: string
  description: string
  path: string
  scope: 'workspace' | 'global'
  content: string
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'vendor',
  'archive',
  'temp',
  'tmp',
  '_wt',
  '.cerberus',
  '.obsidian',
  '.smart-env',
  '.omni',
  '.playwright-cli',
  '.playwright-mcp',
])

function shouldSkipDir(name: string): boolean {
  if (SKIP_DIRS.has(name)) return true
  if (name.startsWith('.tmp')) return true
  return false
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!m) return { meta: {}, body: raw }
  const meta: Record<string, string> = {}
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim().toLowerCase()
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
    if (k && v) meta[k] = v
  }
  return { meta, body: m[2] ?? '' }
}

function firstLineDesc(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const t = line.replace(/^#+\s*/, '').trim()
    if (t) return t.slice(0, 140)
  }
  return ''
}

function tryAddSkillFile(
  file: string,
  baseRoot: string,
  scope: 'workspace' | 'global',
  seen: Set<string>,
  out: PodSkill[],
): void {
  try {
    const raw = readFileSync(file, 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const fallbackName = basename(dirname(file))
    const name = (meta.name || fallbackName).trim()
    if (!name || seen.has(name.toLowerCase())) return
    seen.add(name.toLowerCase())
    out.push({
      name,
      description: meta.description || firstLineDesc(body) || `Skill ${name}`,
      path:
        scope === 'workspace'
          ? relative(resolve(baseRoot), file).replaceAll('\\', '/')
          : file.replaceAll('\\', '/'),
      scope,
      content: raw,
    })
  } catch {
    // skip unreadable skill
  }
}

/**
 * Recursively scans inside a `skills/` folder (e.g. `.claude/skills/** /SKILL.md`)
 * so both flat (`skills/<name>/SKILL.md`) and nested (`skills/<cat>/<name>/SKILL.md`) work.
 */
function scanSkillsTree(
  dir: string,
  baseRoot: string,
  scope: 'workspace' | 'global',
  seen: Set<string>,
  out: PodSkill[],
  depth = 0,
): void {
  if (depth > 4 || !existsSync(dir)) return
  const direct = join(dir, 'SKILL.md')
  if (depth > 0 && existsSync(direct)) {
    tryAddSkillFile(direct, baseRoot, scope, seen, out)
  }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    if (!e.isDirectory() || shouldSkipDir(e.name)) continue
    scanSkillsTree(join(dir, e.name), baseRoot, scope, seen, out, depth + 1)
  }
}

type DiscoveredSkillRoot = { dir: string; depth: number; priority: number }

/**
 * Walks nested project directories inside the workspace (up to depth 4) to locate
 * `.claude/skills`, `.agents/skills`, and `.codex/skills` inside sub-repos (e.g. EDEN/eden-prompts-hub).
 */
function findWorkspaceSkillRoots(root: string): DiscoveredSkillRoot[] {
  const found: DiscoveredSkillRoot[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return
    const candidates: Array<[string, number]> = [
      [join(dir, '.claude', 'skills'), 0],
      [join(dir, '.agents', 'skills'), 1],
      [join(dir, '.codex', 'skills'), 2],
    ]
    for (const [cand, priority] of candidates) {
      if (existsSync(cand)) found.push({ dir: cand, depth, priority })
    }
    if (depth === 4) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (e.name.startsWith('.') || shouldSkipDir(e.name)) continue
      walk(join(dir, e.name), depth + 1)
    }
  }
  walk(root, 0)
  // Shallowest first; `.claude/skills` beats `.agents/skills` beats `.codex/skills`
  found.sort((a, b) => a.depth - b.depth || a.priority - b.priority || a.dir.localeCompare(b.dir))
  return found
}

// Discovers skills across the workspace root + nested sub-repo `.claude/skills`, `.agents/skills`,
// `.codex/skills`, plus user-global `~/.claude/skills` and `~/.agents/skills` in local mode.
export function discoverPodSkills(workspaceRoot: string, includeUserGlobal = false): PodSkill[] {
  const root = resolve(workspaceRoot)
  const seen = new Set<string>()
  const out: PodSkill[] = []

  const workspaceSkillRoots = findWorkspaceSkillRoots(root)
  for (const sr of workspaceSkillRoots) {
    scanSkillsTree(sr.dir, root, 'workspace', seen, out)
  }

  if (includeUserGlobal) {
    const home = homedir()
    scanSkillsTree(join(home, '.claude', 'skills'), home, 'global', seen, out)
    scanSkillsTree(join(home, '.agents', 'skills'), home, 'global', seen, out)
  }

  // Built-in pod skills (e.g. prepackaged playwright-cli) as fallback when not overridden
  scanSkillsTree(BUILTIN_SKILLS_DIR, BUILTIN_SKILLS_DIR, 'global', seen, out)
  return out
}
