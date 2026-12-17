import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { discoverClaudePlugins } from './claude-plugins.ts'
import type { PodSkill } from './pod-client.ts'
import { encodeClaudeProjectDir } from './transcript.ts'

export type ClaudeInstructionFile = {
  path: string
  content: string
}

const CLAUDE_MEMORY_MAX_LINES = 200
const MAX_TOTAL_INSTRUCTION_CHARS = 24_000

function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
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

function scanSkillsTree(
  dir: string,
  opts: {
    scope: 'workspace' | 'plugin' | 'global'
    prefix?: string
    baseRoot?: string
  },
  seen: Set<string>,
  out: PodSkill[],
  depth = 0,
): void {
  if (depth > 4 || !existsSync(dir)) return
  const direct = join(dir, 'SKILL.md')
  if (depth > 0 && existsSync(direct)) {
    try {
      const raw = readFileSync(direct, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const baseName = (meta.name || basename(dir)).trim()
      const name =
        opts.prefix && !baseName.toLowerCase().startsWith(`${opts.prefix.toLowerCase()}:`)
          ? `${opts.prefix}:${baseName}`
          : baseName
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase())
        out.push({
          name,
          description: meta.description || firstLineDesc(body) || `Skill ${name}`,
          path: opts.baseRoot
            ? relative(resolve(opts.baseRoot), direct).replaceAll('\\', '/')
            : direct.replaceAll('\\', '/'),
          scope: opts.scope,
          content: raw,
        })
      }
    } catch {
      // skip unreadable skill
    }
  }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue
    scanSkillsTree(join(dir, e.name), opts, seen, out, depth + 1)
  }
}

function scanCommandsDir(
  dir: string,
  opts: {
    scope: 'workspace' | 'plugin' | 'global'
    prefix?: string
    baseRoot?: string
  },
  seen: Set<string>,
  out: PodSkill[],
  depth = 0,
): void {
  if (depth > 3 || !existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      const nextPrefix = opts.prefix ? `${opts.prefix}:${e.name}` : e.name
      scanCommandsDir(full, { ...opts, prefix: nextPrefix }, seen, out, depth + 1)
      continue
    }
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue
    try {
      const raw = readFileSync(full, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const stem = (meta.name || e.name.slice(0, -3)).trim()
      const name =
        opts.prefix && !stem.toLowerCase().startsWith(`${opts.prefix.toLowerCase()}:`)
          ? `${opts.prefix}:${stem}`
          : stem
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      const hint = meta['argument-hint'] || meta.argumenthint
      const baseDesc = meta.description || firstLineDesc(body) || `Command /${name}`
      out.push({
        name,
        description: hint ? `${baseDesc} (args: ${hint})` : baseDesc,
        path: opts.baseRoot
          ? relative(resolve(opts.baseRoot), full).replaceAll('\\', '/')
          : full.replaceAll('\\', '/'),
        scope: opts.scope,
        content: raw,
      })
    } catch {
      // skip unreadable command
    }
  }
}

function isNestedSubrepoSkill(s: PodSkill): boolean {
  return s.scope === 'workspace' && /^(.+?)\/\.(?:claude|agents|codex)\/skills\//.test(s.path)
}

function skillPriority(s: PodSkill): number {
  if (s.scope === 'workspace' && !isNestedSubrepoSkill(s)) return 0
  if (s.scope === 'workspace') return 1
  if (s.scope === 'plugin') return 2
  return 3
}

/**
 * Merges pod-discovered workspace/global skills with Claude Code plugin skills,
 * plugin commands, and workspace/user `.claude/commands/*.md` so non-Claude brains
 * (DeepSeek, GPT, Gemini, etc.) have full parity with Claude Code's skill ecosystem.
 */
export function mergeSkillsWithClaudeCatalog(
  podSkills: PodSkill[],
  opts?: { workspaceRoot?: string; includeUserGlobal?: boolean },
): PodSkill[] {
  const seen = new Set<string>()
  const out: PodSkill[] = []

  const add = (skill: PodSkill) => {
    const key = skill.name.trim().toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(skill)
  }

  // 1. Existing pod workspace skills first
  for (const s of podSkills) {
    if (s.scope === 'workspace' || !s.scope) add(s)
  }

  // 2. Workspace `.claude/commands/*.md` (when local workspace path is accessible)
  if (opts?.workspaceRoot && existsSync(opts.workspaceRoot)) {
    scanCommandsDir(
      join(opts.workspaceRoot, '.claude', 'commands'),
      { scope: 'workspace', baseRoot: opts.workspaceRoot },
      seen,
      out,
    )
  }

  // 3. Enabled Claude Code plugins' `skills/` and `commands/`
  if (opts?.includeUserGlobal !== false) {
    for (const plugin of discoverClaudePlugins()) {
      if (!plugin.enabled) continue
      scanSkillsTree(join(plugin.installPath, 'skills'), { scope: 'plugin', prefix: plugin.name }, seen, out)
      scanCommandsDir(join(plugin.installPath, 'commands'), { scope: 'plugin', prefix: plugin.name }, seen, out)
    }
  }

  // 4. Existing pod global skills (`~/.claude/skills`, `~/.agents/skills`)
  for (const s of podSkills) {
    if (s.scope === 'global') add(s)
  }

  // 5. User `~/.claude/commands/*.md`
  if (opts?.includeUserGlobal !== false) {
    scanCommandsDir(join(claudeDir(), 'commands'), { scope: 'global' }, seen, out)
  }

  return out.sort((a, b) => skillPriority(a) - skillPriority(b) || a.name.localeCompare(b.name))
}

function expandAtImports(filePath: string, content: string, visited = new Set<string>(), depth = 0): string {
  if (depth > 3) return content
  visited.add(resolve(filePath))
  return content.replace(/^@([^\s\r\n]+)$/gm, (match, rawRef: string) => {
    const target = isAbsolute(rawRef) ? resolve(rawRef) : resolve(dirname(filePath), rawRef)
    if (visited.has(target) || !existsSync(target)) return match
    try {
      const sub = readFileSync(target, 'utf8')
      return expandAtImports(target, sub, visited, depth + 1)
    } catch {
      return match
    }
  })
}

function readCappedMemory(filePath: string): string {
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) return ''
  const lines = raw.split(/\r?\n/)
  const clipped =
    lines.length > CLAUDE_MEMORY_MAX_LINES
      ? `${lines.slice(0, CLAUDE_MEMORY_MAX_LINES).join('\n')}\n\n[... truncated at ${CLAUDE_MEMORY_MAX_LINES} lines; read ${filePath} directly for the rest]`
      : raw
  return `> Inherited Claude Code auto-memory (topic files live in \`${dirname(filePath)}\` and can be inspected with Read).\n\n${clipped}`
}

/**
 * Relays Claude Code's instruction hierarchy (`~/.claude/CLAUDE.md`, workspace/ancestor
 * `CLAUDE.md`, `AGENTS.md`, `CLAUDE.local.md`, and Claude Code's project `MEMORY.md`)
 * to non-Claude brains so they have the same project context Claude Code gets natively.
 */
export function loadClaudeInstructions(
  workspaceRoot?: string,
  includeUserGlobal = true,
): ClaudeInstructionFile[] {
  const out: ClaudeInstructionFile[] = []
  const seen = new Set<string>()
  let totalChars = 0

  const addFile = (p: string, isClaudeMemory = false) => {
    if (totalChars >= MAX_TOTAL_INSTRUCTION_CHARS) return
    const abs = resolve(p)
    const key = abs.toLowerCase()
    if (seen.has(key) || !existsSync(abs)) return
    seen.add(key)
    try {
      const raw = isClaudeMemory ? readCappedMemory(abs) : readFileSync(abs, 'utf8').trim()
      if (!raw) return
      const expanded = isClaudeMemory ? raw : expandAtImports(abs, raw)
      const remaining = MAX_TOTAL_INSTRUCTION_CHARS - totalChars
      const content =
        expanded.length > remaining
          ? `${expanded.slice(0, remaining)}\n\n[... truncated to fit prompt budget; read ${abs} for full text]`
          : expanded
      totalChars += content.length
      out.push({ path: abs, content })
    } catch {
      // ignore unreadable instruction file
    }
  }

  if (includeUserGlobal) {
    addFile(join(claudeDir(), 'CLAUDE.md'))
  }

  if (workspaceRoot && existsSync(workspaceRoot)) {
    const dirs: string[] = []
    let cur = resolve(workspaceRoot)
    for (;;) {
      dirs.unshift(cur)
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    for (const d of dirs) {
      addFile(join(d, 'AGENTS.md'))
      addFile(join(d, 'CLAUDE.md'))
      addFile(join(d, 'CLAUDE.local.md'))
      if (includeUserGlobal) {
        const memPath = join(claudeDir(), 'projects', encodeClaudeProjectDir(d), 'memory', 'MEMORY.md')
        addFile(memPath, true)
      }
    }
  }

  return out
}

export function formatClaudeInstructionsBlock(instructions: ClaudeInstructionFile[]): string {
  if (!instructions.length) return ''
  const body = instructions
    .map((inst) => `<project_instructions path="${inst.path}">\n${inst.content}\n</project_instructions>`)
    .join('\n\n')
  return `<project_context>\n${body}\n</project_context>`
}

function normalizeSkillKey(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * Unified skill loader & keyword search used by both `load_skill` (provider brains)
 * and Claude SDK's workspace `load_skill` tool. Supports `{ name }`, `{ skill }`, and `{ query }`.
 */
export function runLoadSkillLookup(
  skills: PodSkill[],
  input: { name?: unknown; skill?: unknown; query?: unknown },
): { output: string; isError?: boolean } {
  const rawName =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : typeof input.skill === 'string' && input.skill.trim()
        ? input.skill.trim()
        : ''
  const query = typeof input.query === 'string' ? input.query.trim() : ''

  if (query && !rawName) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const scored = skills
      .map((s) => {
        const nl = s.name.toLowerCase()
        const dl = s.description.toLowerCase()
        const bl = s.content.toLowerCase()
        let score = 0
        for (const t of terms) {
          if (nl === t) score += 20
          else if (nl.includes(t)) score += 10
          if (dl.includes(t)) score += 4
          if (bl.includes(t)) score += 1
        }
        return { s, score }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)

    if (!scored.length) {
      return { output: `No skills matched "${query}" across ${skills.length} available skills.` }
    }
    const lines = scored
      .map(({ s }) => `- \`${s.name}\` [${s.scope ?? 'workspace'}]: ${s.description}\n  Path: ${s.path}`)
      .join('\n')
    return { output: `Matched ${scored.length} of ${skills.length} available skills for "${query}":\n\n${lines}` }
  }

  if (!rawName) {
    return {
      output: 'Provide either `name` (to load a skill) or `query` (to search available skills by keyword).',
      isError: true,
    }
  }

  const trimmed = rawName.replace(/^\//, '').trim()
  const lower = trimmed.toLowerCase()

  // 1. Exact case-insensitive match
  const exact = skills.find((s) => s.name.toLowerCase() === lower)
  if (exact) {
    return { output: `# Skill: ${exact.name} [${exact.scope ?? 'workspace'}] (${exact.path})\n\n${exact.content}` }
  }

  // 2. Unambiguous suffix match for namespaced plugin/command skills (e.g. "tickets" -> "waifufy-tickets:tickets")
  const suffixHits = skills.filter((s) => s.name.toLowerCase().endsWith(`:${lower}`))
  if (suffixHits.length === 1) {
    const hit = suffixHits[0]!
    return {
      output: `[Matched skill "${hit.name}" for requested "${rawName}"]\n# Skill: ${hit.name} [${hit.scope ?? 'workspace'}] (${hit.path})\n\n${hit.content}`,
    }
  }

  // 3. Normalized fuzzy match (ignores spaces, underscores, hyphens)
  const norm = normalizeSkillKey(trimmed)
  if (norm) {
    const normMatch =
      skills.find((s) => normalizeSkillKey(s.name) === norm) ??
      skills.find((s) => normalizeSkillKey(s.name).includes(norm) || norm.includes(normalizeSkillKey(s.name)))
    if (normMatch) {
      return {
        output: `[Matched skill "${normMatch.name}" for requested "${rawName}"]\n# Skill: ${normMatch.name} [${normMatch.scope ?? 'workspace'}] (${normMatch.path})\n\n${normMatch.content}`,
      }
    }
  }

  const suggestions = skills
    .filter((s) => s.name.toLowerCase().includes(lower) || s.description.toLowerCase().includes(lower))
    .slice(0, 8)
    .map((s) => s.name)
  const preview = skills.slice(0, 30).map((s) => s.name).join(', ')
  const extra =
    skills.length > 30
      ? ` ... (+${skills.length - 30} more; call load_skill({ query: "..." }) to search all ${skills.length})`
      : ''
  const sugLine = suggestions.length ? `\nClosest matches: ${suggestions.join(', ')}` : ''
  return {
    output: `Skill "${rawName}" not found.${sugLine}\nAvailable: ${preview || '(none)'}${extra}`,
    isError: true,
  }
}
