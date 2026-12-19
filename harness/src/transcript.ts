import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { sanitizeMessagesForProvider, type CanonicalContentBlock, type CanonicalMessage, type ProviderKind } from './providers/types.ts'

export type TranscriptRecord =
  | { type: 'user'; uuid: string; ts: number; text: string }
  | { type: 'assistant'; uuid: string; ts: number; text: string; model?: string }
  | { type: 'tool_use'; uuid: string; ts: number; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; uuid: string; ts: number; id: string; name: string; output: string; isError: boolean }

export type SessionSummary = {
  id: string
  title: string
  updatedAt: number
  recordCount: number
}

type ClaudeLine = {
  type?: string
  uuid?: string
  parentUuid?: string | null
  isSidechain?: boolean
  timestamp?: string
  sessionId?: string
  cwd?: string
  version?: string
  gitBranch?: string
  message?: {
    role?: string
    model?: string
    content?: string | Array<Record<string, unknown>>
  }
}

const EXPORT_TOOL_CHARS = 1500
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s)
const lineTs = (l: { timestamp?: string }) => Date.parse(l.timestamp ?? '') || 0

/**
 * Matches Claude Code's exact project-dir encoding (normalizes Windows drive letter to uppercase).
 */
export function encodeClaudeProjectDir(cwd: string): string {
  const normalized = process.platform === 'win32' && /^[a-z]:/.test(cwd) ? cwd[0]!.toUpperCase() + cwd.slice(1) : cwd
  return normalized.replace(/[^a-zA-Z0-9]/g, '-')
}

export function claudeTranscriptFile(sessionId: string, claudeCwd: string): string {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return join(base, 'projects', encodeClaudeProjectDir(claudeCwd), `${sessionId}.jsonl`)
}

export async function findClaudeTranscriptFile(sessionId: string, claudeCwd: string): Promise<string | undefined> {
  const direct = claudeTranscriptFile(sessionId, claudeCwd)
  if (existsSync(direct)) return direct
  const projectsDir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  if (!existsSync(projectsDir)) return undefined
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const candidate = join(projectsDir, e.name, `${sessionId}.jsonl`)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export class SharedTranscriptStore {
  readonly sessionsDir: string

  constructor(harnessDataDir: string) {
    this.sessionsDir = join(harnessDataDir, 'sessions')
  }

  filePath(sessionId: string): string {
    return join(this.sessionsDir, `${sessionId}.jsonl`)
  }

  async append(sessionId: string, records: TranscriptRecord[]): Promise<void> {
    if (!records.length) return
    const file = this.filePath(sessionId)
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  }

  async read(sessionId: string): Promise<TranscriptRecord[]> {
    const file = this.filePath(sessionId)
    if (!existsSync(file)) return []
    const raw = await readFile(file, 'utf8')
    const out: TranscriptRecord[] = []
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as TranscriptRecord)
      } catch {
        // skip malformed line
      }
    }
    return out
  }

  async listSessions(): Promise<SessionSummary[]> {
    if (!existsSync(this.sessionsDir)) return []
    const entries = await readdir(this.sessionsDir, { withFileTypes: true }).catch(() => [])
    const out: SessionSummary[] = []
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
      const id = e.name.slice(0, -6)
      const full = join(this.sessionsDir, e.name)
      const st = await stat(full).catch(() => null)
      const records = await this.read(id)
      const firstUser = records.find((r) => r.type === 'user')
      const title = firstUser && firstUser.type === 'user' ? clip(firstUser.text.replace(/\s+/g, ' '), 60) : `Session ${id.slice(0, 8)}`
      out.push({
        id,
        title,
        updatedAt: st?.mtimeMs ?? records.at(-1)?.ts ?? 0,
        recordCount: records.length,
      })
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const file = this.filePath(sessionId)
    await rm(file, { force: true }).catch(() => undefined)
  }

  toCanonicalMessages(records: TranscriptRecord[], targetProvider: ProviderKind): CanonicalMessage[] {
    const out: CanonicalMessage[] = []
    const push = (role: 'user' | 'assistant', block: CanonicalContentBlock) => {
      const prev = out.at(-1)
      if (prev && prev.role === role) prev.content.push(block)
      else out.push({ role, content: [block] })
    }

    for (const r of records) {
      if (r.type === 'user') {
        push('user', { type: 'text', text: r.text })
      } else if (r.type === 'assistant') {
        if (r.text.trim()) push('assistant', { type: 'text', text: r.text })
      } else if (r.type === 'tool_use') {
        push('assistant', { type: 'tool_use', id: r.id, name: r.name, input: r.input })
      } else if (r.type === 'tool_result') {
        push('user', { type: 'tool_result', toolUseId: r.id, name: r.name, output: r.output, isError: r.isError })
      }
    }

    return sanitizeMessagesForProvider(out, targetProvider)
  }

  /**
   * Before custom harness resumes a session: pulls any new lines written by Claude Agent SDK
   * since our canonical transcript's latest timestamp.
   */
  async syncFromClaude(sessionId: string, claudeCwd: string): Promise<number> {
    const claudeFile = await findClaudeTranscriptFile(sessionId, claudeCwd)
    if (!claudeFile) return 0

    const raw = await readFile(claudeFile, 'utf8')
    const claudeLines: ClaudeLine[] = []
    for (const l of raw.split(/\r?\n/)) {
      if (!l.trim()) continue
      try {
        claudeLines.push(JSON.parse(l) as ClaudeLine)
      } catch {
        // ignore
      }
    }

    const existing = await this.read(sessionId)
    const lastTs = Math.max(0, ...existing.map((r) => r.ts))
    const fresh = claudeLines.filter(
      (l) => !l.isSidechain && (l.type === 'user' || l.type === 'assistant') && lineTs(l) > lastTs,
    )
    if (!fresh.length) return 0

    const toAppend: TranscriptRecord[] = []
    const toolNames = new Map<string, string>()

    for (const l of fresh) {
      const ts = lineTs(l) || Date.now()
      const uuid = l.uuid || randomUUID()
      const content = l.message?.content

      if (l.type === 'user') {
        if (typeof content === 'string' && content.trim()) {
          toAppend.push({ type: 'user', uuid, ts, text: content.trim() })
        } else if (Array.isArray(content)) {
          for (const b of content) {
            if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
              toAppend.push({ type: 'user', uuid: randomUUID(), ts, text: b.text.trim() })
            } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
              const outStr =
                typeof b.content === 'string'
                  ? b.content
                  : Array.isArray(b.content)
                    ? b.content
                        .map((c) => (typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : JSON.stringify(c)))
                        .join('\n')
                    : JSON.stringify(b.content ?? '')
              toAppend.push({
                type: 'tool_result',
                uuid: randomUUID(),
                ts,
                id: b.tool_use_id,
                name: toolNames.get(b.tool_use_id) || 'tool',
                output: outStr,
                isError: b.is_error === true,
              })
            }
          }
        }
      } else if (l.type === 'assistant') {
        const model = l.message?.model
        if (typeof content === 'string' && content.trim()) {
          toAppend.push({ type: 'assistant', uuid, ts, text: content.trim(), model })
        } else if (Array.isArray(content)) {
          for (const b of content) {
            if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
              toAppend.push({ type: 'assistant', uuid: randomUUID(), ts, text: b.text.trim(), model })
            } else if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
              toolNames.set(b.id, b.name)
              toAppend.push({
                type: 'tool_use',
                uuid: randomUUID(),
                ts,
                id: b.id,
                name: b.name,
                input: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>,
              })
            }
          }
        }
      }
    }

    if (toAppend.length) await this.append(sessionId, toAppend)
    return toAppend.length
  }

  /**
   * Before Claude Agent SDK resumes a session: appends any new turns produced by the custom harness
   * into Claude's session JSONL (preserving original timestamps so syncFromClaude never re-reads them).
   */
  async syncToClaude(sessionId: string, claudeCwd: string): Promise<boolean> {
    const records = await this.read(sessionId)
    if (!records.length) return false

    const file = (await findClaudeTranscriptFile(sessionId, claudeCwd)) ?? claudeTranscriptFile(sessionId, claudeCwd)
    const lines: ClaudeLine[] = existsSync(file)
      ? (await readFile(file, 'utf8')).split(/\r?\n/).flatMap((l) => {
          try {
            return l.trim() ? [JSON.parse(l) as ClaudeLine] : []
          } catch {
            return []
          }
        })
      : []

    const lastTs = Math.max(0, ...lines.map(lineTs))
    const chain = lines.filter((l) => l.uuid && !l.isSidechain && (l.type === 'user' || l.type === 'assistant' || l.type === 'system'))
    const version = [...lines].reverse().find((l) => l.version)?.version
    const fresh = records.filter((r) => r.ts > lastTs)
    if (!fresh.length) return false

    let parent: string | null = chain.at(-1)?.uuid ?? null
    const out: string[] = []

    const push = (ts: number, kind: 'user' | 'assistant', text: string, model?: string) => {
      const uuid = randomUUID()
      const base = {
        parentUuid: parent,
        isSidechain: false,
        userType: 'external',
        cwd: claudeCwd,
        sessionId,
        ...(version ? { version } : {}),
        timestamp: new Date(ts).toISOString(),
        uuid,
      }
      const message =
        kind === 'user'
          ? { role: 'user', content: text }
          : {
              id: `msg_cerberus_${uuid.replace(/-/g, '')}`,
              type: 'message',
              role: 'assistant',
              model: model || 'project-cerberus-harness',
              content: [{ type: 'text', text }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            }
      out.push(JSON.stringify({ ...base, type: kind, message }))
      parent = uuid
    }

    let reply: { ts: number; parts: string[]; model?: string } | undefined
    const flush = () => {
      if (reply?.parts.length) push(reply.ts, 'assistant', reply.parts.join('\n\n'), reply.model)
      reply = undefined
    }
    const say = (ts: number, part: string, model?: string) => {
      reply ??= { ts, parts: [] }
      reply.ts = ts
      reply.parts.push(part)
      reply.model ??= model
    }

    for (const r of fresh) {
      if (r.type === 'user') {
        flush()
        push(r.ts, 'user', r.text)
      } else if (r.type === 'assistant') {
        if (r.text.trim()) say(r.ts, r.text, r.model)
      } else if (r.type === 'tool_use') {
        say(r.ts, `[${r.name}] ${clip(JSON.stringify(r.input), EXPORT_TOOL_CHARS)}`)
      } else if (r.type === 'tool_result') {
        say(r.ts, `[${r.name} ${r.isError ? 'failed' : 'result'}] ${clip(r.output, EXPORT_TOOL_CHARS)}`)
      }
    }
    flush()

    if (!out.length) return false
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, out.join('\n') + '\n', 'utf8')
    return true
  }
}
