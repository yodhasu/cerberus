import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export type PodSkill = {
  name: string
  description: string
  path: string
  content: string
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

function scanSkillsDir(dir: string, workspaceRoot: string, seen: Set<string>, out: PodSkill[]): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const file = join(dir, e.name, 'SKILL.md')
    if (!existsSync(file)) continue
    try {
      const raw = readFileSync(file, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const name = (meta.name || e.name).trim()
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      out.push({
        name,
        description: meta.description || firstLineDesc(body) || `Skill ${name}`,
        path: relative(resolve(workspaceRoot), file).replaceAll('\\', '/'),
        content: raw,
      })
    } catch {
      // skip unreadable skill
    }
  }
}

// Discovers skills inside /workspace/.claude/skills/<name>/SKILL.md and /workspace/.agents/skills/<name>/SKILL.md.
export function discoverPodSkills(workspaceRoot: string): PodSkill[] {
  const root = resolve(workspaceRoot)
  const seen = new Set<string>()
  const out: PodSkill[] = []
  scanSkillsDir(join(root, '.claude', 'skills'), root, seen, out)
  scanSkillsDir(join(root, '.agents', 'skills'), root, seen, out)
  return out
}
