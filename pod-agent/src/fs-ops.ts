import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAX_READ_LINES = 2000
const MAX_LINE_CHARS = 2000
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '_wt',
])
const RG_EXCLUDE_GLOBS = [
  '!**/node_modules/**',
  '!**/.git/**',
  '!**/dist/**',
  '!**/build/**',
  '!**/target/**',
  '!**/.next/**',
  '!**/.turbo/**',
  '!**/__pycache__/**',
  '!**/.venv/**',
  '!**/venv/**',
  '!**/.cache/**',
  '!**/_wt/**',
  '!**/_wt-*/**',
]

function isIgnoredDirName(name: string): boolean {
  return IGNORED_DIRS.has(name) || name.startsWith('_wt-')
}

export type ToolImageBlock = {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  data: string
}

export type PodOpResult = {
  output: string
  isError?: boolean
  images?: ToolImageBlock[]
}

export type TreeNode = {
  name: string
  path: string
  type: 'dir' | 'file'
  size?: number
  mtimeMs?: number
  hasChildren?: boolean
  children?: TreeNode[]
}

/**
 * Resolves a user-supplied path strictly within workspaceRoot.
 * Accepts relative paths ("src/index.ts") or workspace-rooted paths ("/workspace/src/index.ts" or "/src/index.ts").
 * Rejects any attempt to escape workspaceRoot via "..".
 */
export function resolveConfinedPath(rawPath: string, workspaceRoot: string): string {
  const root = resolve(workspaceRoot)
  const trimmed = (rawPath || '.').trim()

  let candidate: string
  if (trimmed === '' || trimmed === '.' || trimmed === '/' || trimmed === '/workspace') {
    candidate = root
  } else if (trimmed.startsWith('/workspace/')) {
    candidate = resolve(root, trimmed.slice('/workspace/'.length))
  } else if (isAbsolute(trimmed)) {
    const resolvedRaw = resolve(trimmed)
    if (resolvedRaw === root || resolvedRaw.startsWith(root + sep)) {
      candidate = resolvedRaw
    } else if (trimmed.startsWith('/')) {
      // Treat leading slash on POSIX-style virtual paths as relative to workspace root
      candidate = resolve(root, trimmed.slice(1))
    } else {
      throw new Error(`Path escapes workspace root: ${rawPath}`)
    }
  } else {
    candidate = resolve(root, trimmed)
  }

  if (candidate !== root && !candidate.startsWith(root + sep)) {
    throw new Error(`Path escapes workspace root: ${rawPath}`)
  }
  return candidate
}

function normalizeMaybePosixDrivePath(rawPath: string): string {
  // Convert Git Bash drive paths like /c/Users/... -> C:\Users\... on win32
  if (process.platform === 'win32' && /^\/([a-zA-Z])\/(.*)$/.test(rawPath)) {
    return rawPath.replace(/^\/([a-zA-Z])\//, (_, d: string) => `${d.toUpperCase()}:/`)
  }
  return rawPath
}

function isWithinDir(targetAbs: string, rootAbs: string): boolean {
  if (process.platform === 'win32') {
    const t = targetAbs.toLowerCase()
    const r = rootAbs.toLowerCase()
    return t === r || t.startsWith(r + sep)
  }
  return targetAbs === rootAbs || targetAbs.startsWith(rootAbs + sep)
}

function resolveAllowedReadPath(
  rawPath: string,
  workspaceRoot: string,
  extraReadRoots: string[] = [],
): { abs: string; root: string; isExternal: boolean } {
  const trimmed = normalizeMaybePosixDrivePath((rawPath || '.').trim())
  if (extraReadRoots.length > 0 && isAbsolute(trimmed)) {
    const resolvedRaw = resolve(trimmed)
    for (const extra of extraReadRoots) {
      const extraRoot = resolve(extra)
      if (isWithinDir(resolvedRaw, extraRoot)) {
        return { abs: resolvedRaw, root: extraRoot, isExternal: true }
      }
    }
  }
  return { abs: resolveConfinedPath(rawPath, workspaceRoot), root: resolve(workspaceRoot), isExternal: false }
}

async function assertSymlinkConfined(absPath: string, allowedRoot: string): Promise<void> {
  const rootReal = await realpath(allowedRoot).catch(() => resolve(allowedRoot))
  if (existsSync(absPath)) {
    const targetReal = await realpath(absPath)
    if (!isWithinDir(targetReal, rootReal)) {
      throw new Error(`Symlink escapes workspace root: ${absPath}`)
    }
  }
}

function toVirtualPath(absPath: string, workspaceRoot: string): string {
  const rel = relative(resolve(workspaceRoot), absPath).replaceAll('\\', '/')
  return rel ? `/workspace/${rel}` : '/workspace'
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true
  }
  return false
}

async function atomicWrite(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, targetPath)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

function formatUnifiedDiff(filePath: string, before: string, after: string): string {
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  const out: string[] = [`--- ${filePath}`, `+++ ${filePath}`]
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--
    endB--
  }
  const ctxStart = Math.max(0, start - 2)
  const ctxEndA = Math.min(a.length - 1, endA + 2)
  const ctxEndB = Math.min(b.length - 1, endB + 2)
  out.push(`@@ -${ctxStart + 1},${ctxEndA - ctxStart + 1} +${ctxStart + 1},${ctxEndB - ctxStart + 1} @@`)
  for (let i = ctxStart; i < start; i++) out.push(` ${a[i]}`)
  for (let i = start; i <= endA; i++) out.push(`-${a[i]}`)
  for (let i = start; i <= endB; i++) out.push(`+${b[i]}`)
  for (let i = endA + 1; i <= ctxEndA; i++) out.push(` ${a[i]}`)
  return out.slice(0, 120).join('\n')
}

function reindentLines(newLines: string[], oldLines: string[], matchedFileLines: string[]): string[] {
  const refIdx = oldLines.findIndex((l) => l.trim().length > 0)
  if (refIdx === -1) return newLines
  const oldIndent = oldLines[refIdx]!.match(/^[ \t]*/)?.[0] ?? ''
  const fileIndent = matchedFileLines[refIdx]!.match(/^[ \t]*/)?.[0] ?? ''
  if (oldIndent === fileIndent) return newLines
  return newLines.map((line) => {
    if (line.trim().length === 0) return ''
    if (oldIndent && line.startsWith(oldIndent)) return fileIndent + line.slice(oldIndent.length)
    if (!oldIndent) return fileIndent + line
    return line
  })
}

function applyEditNormalized(
  beforeNorm: string,
  oldNorm: string,
  newNorm: string,
  replaceAll: boolean,
): { ok: true; afterNorm: string; count: number } | { ok: false; count: number } {
  let exactCount = 0
  let idx = 0
  while ((idx = beforeNorm.indexOf(oldNorm, idx)) !== -1) {
    exactCount++
    idx += oldNorm.length
  }
  if (exactCount === 1 || (exactCount > 1 && replaceAll)) {
    const afterNorm = replaceAll ? beforeNorm.split(oldNorm).join(newNorm) : beforeNorm.replace(oldNorm, () => newNorm)
    return { ok: true, afterNorm, count: exactCount }
  }
  if (exactCount > 1) return { ok: false, count: exactCount }

  const fileLines = beforeNorm.split('\n')
  const trailingNl = oldNorm.endsWith('\n') && newNorm.endsWith('\n')
  const oldLines = (trailingNl ? oldNorm.slice(0, -1) : oldNorm).split('\n')
  const newLines = (trailingNl ? newNorm.slice(0, -1) : newNorm).split('\n')
  if (oldLines.length === 0 || oldLines.length > fileLines.length) return { ok: false, count: 0 }

  const findSpans = (cmp: (fileLine: string, oldLine: string) => boolean): number[] => {
    const spans: number[] = []
    for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
      let ok = true
      for (let j = 0; j < oldLines.length; j++) {
        if (!cmp(fileLines[i + j]!, oldLines[j]!)) {
          ok = false
          break
        }
      }
      if (ok) {
        spans.push(i)
        i += oldLines.length - 1
      }
    }
    return spans
  }

  const trimEndSpans = findSpans((a, b) => a.trimEnd() === b.trimEnd())
  if (trimEndSpans.length === 1 || (trimEndSpans.length > 1 && replaceAll)) {
    const out = [...fileLines]
    for (let s = trimEndSpans.length - 1; s >= 0; s--) {
      out.splice(trimEndSpans[s]!, oldLines.length, ...newLines)
    }
    return { ok: true, afterNorm: out.join('\n'), count: trimEndSpans.length }
  }
  if (trimEndSpans.length > 1) return { ok: false, count: trimEndSpans.length }

  if (oldLines.some((l) => l.trim().length > 0)) {
    const trimSpans = findSpans((a, b) => a.trim() === b.trim())
    if (trimSpans.length === 1 || (trimSpans.length > 1 && replaceAll)) {
      const out = [...fileLines]
      for (let s = trimSpans.length - 1; s >= 0; s--) {
        const start = trimSpans[s]!
        const matched = fileLines.slice(start, start + oldLines.length)
        out.splice(start, oldLines.length, ...reindentLines(newLines, oldLines, matched))
      }
      return { ok: true, afterNorm: out.join('\n'), count: trimSpans.length }
    }
    if (trimSpans.length > 1) return { ok: false, count: trimSpans.length }
  }

  return { ok: false, count: 0 }
}

export async function podReadFile(
  workspaceRoot: string,
  params: { file_path?: string; offset?: number; limit?: number; raw?: boolean },
  opts?: { extraReadRoots?: string[] },
): Promise<PodOpResult> {
  const rawPath = typeof params.file_path === 'string' ? params.file_path : ''
  if (!rawPath) return { output: 'file_path is required.', isError: true }

  const resolved = resolveAllowedReadPath(rawPath, workspaceRoot, opts?.extraReadRoots)
  const abs = resolved.abs
  await assertSymlinkConfined(abs, resolved.root)
  const vpath = resolved.isExternal ? abs.replaceAll('\\', '/') : toVirtualPath(abs, workspaceRoot)

  if (!existsSync(abs)) {
    return { output: `File not found: ${vpath}`, isError: true }
  }

  const st = await stat(abs)
  if (st.isDirectory()) {
    const entries = (await readdir(abs, { withFileTypes: true })).slice(0, 200)
    const listing = entries
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((e) => `${e.isDirectory() ? '[dir]  ' : '[file] '}${e.name}`)
      .join('\n')
    return { output: `Directory listing of ${vpath}:\n${listing || '(empty)'}` }
  }

  const ext = extname(abs).toLowerCase()
  if (IMAGE_EXTS.has(ext)) {
    const MAX_IMAGE_BYTES = 5 * 1024 * 1024
    if (st.size > MAX_IMAGE_BYTES) {
      return { output: `Image file too large to inline: ${vpath} (${st.size} bytes, max 5 MB).`, isError: true }
    }
    const mediaMap: Record<string, ToolImageBlock['mediaType']> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
    }
    const buf = await readFile(abs)
    const mediaType = mediaMap[ext] ?? 'image/png'
    return {
      output: `Loaded image ${vpath} (${st.size} bytes, ${mediaType}).`,
      images: [{ mediaType, data: buf.toString('base64') }],
    }
  }

  const offset = typeof params.offset === 'number' && params.offset >= 1 ? Math.floor(params.offset) : 1
  const limit =
    typeof params.limit === 'number' && params.limit >= 1
      ? Math.min(Math.floor(params.limit), MAX_READ_LINES)
      : MAX_READ_LINES

  const buf = await readFile(abs)
  if (isBinaryBuffer(buf)) {
    return { output: `Refusing to read binary file: ${vpath} (${buf.length} bytes).`, isError: true }
  }

  if (params.raw === true) {
    const MAX_RAW_TEXT_BYTES = 10 * 1024 * 1024
    if (buf.length > MAX_RAW_TEXT_BYTES) {
      const head = buf.subarray(0, MAX_RAW_TEXT_BYTES).toString('utf8')
      return {
        output: `${head}\n\n... [Truncated at 10 MB for browser viewer; full file is ${(buf.length / (1024 * 1024)).toFixed(1)} MB — download via Save button]`,
      }
    }
    return { output: buf.toString('utf8') }
  }

  const lines = buf.toString('utf8').split(/\r?\n/)
  const startIdx = Math.min(offset - 1, lines.length)
  const endIdx = Math.min(startIdx + limit, lines.length)
  const formatted = lines
    .slice(startIdx, endIdx)
    .map((line, i) => {
      const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line
      return `${startIdx + i + 1}: ${clipped}`
    })
    .join('\n')

  const footer =
    endIdx < lines.length ? `\n... (${lines.length - endIdx} more lines; pass offset=${endIdx + 1} to continue)` : ''
  return { output: formatted + footer }
}

export async function podWriteFile(
  workspaceRoot: string,
  params: { file_path?: string; content?: string },
): Promise<PodOpResult> {
  const rawPath = typeof params.file_path === 'string' ? params.file_path : ''
  const content = typeof params.content === 'string' ? params.content : ''
  if (!rawPath) return { output: 'file_path is required.', isError: true }

  const abs = resolveConfinedPath(rawPath, workspaceRoot)
  await assertSymlinkConfined(abs, workspaceRoot)
  await atomicWrite(abs, content)

  const buf = Buffer.from(content, 'utf8')
  return { output: `Wrote ${toVirtualPath(abs, workspaceRoot)} (${buf.length} bytes, ${content.split(/\r?\n/).length} lines).` }
}

export async function podEditFile(
  workspaceRoot: string,
  params: { file_path?: string; old_string?: string; new_string?: string; replace_all?: boolean },
): Promise<PodOpResult> {
  const rawPath = typeof params.file_path === 'string' ? params.file_path : ''
  const oldStr = typeof params.old_string === 'string' ? params.old_string : ''
  const newStr = typeof params.new_string === 'string' ? params.new_string : ''
  const replaceAll = params.replace_all === true

  if (!rawPath) return { output: 'file_path is required.', isError: true }
  if (!oldStr) return { output: 'old_string must be non-empty.', isError: true }
  if (oldStr === newStr) return { output: 'old_string and new_string are identical; no edit needed.', isError: true }

  const abs = resolveConfinedPath(rawPath, workspaceRoot)
  await assertSymlinkConfined(abs, workspaceRoot)
  const vpath = toVirtualPath(abs, workspaceRoot)

  if (!existsSync(abs)) {
    return { output: `File not found: ${vpath}`, isError: true }
  }

  const before = await readFile(abs, 'utf8')
  const usesCrlf = before.includes('\r\n')
  const beforeNorm = usesCrlf ? before.replace(/\r\n/g, '\n') : before
  const oldNorm = oldStr.replace(/\r\n/g, '\n')
  const newNorm = newStr.replace(/\r\n/g, '\n')
  if (oldNorm === newNorm) return { output: 'old_string and new_string are identical; no edit needed.', isError: true }

  const match = applyEditNormalized(beforeNorm, oldNorm, newNorm, replaceAll)
  if (!match.ok) {
    if (match.count === 0) {
      return {
        output: `old_string not found in ${vpath}. Re-read the relevant lines with Read and copy the surrounding context.`,
        isError: true,
      }
    }
    return {
      output: `old_string matched ${match.count} times in ${vpath}. Include more surrounding context to make the match unique, or pass replace_all: true.`,
      isError: true,
    }
  }

  const after = usesCrlf ? match.afterNorm.replace(/\n/g, '\r\n') : match.afterNorm
  await atomicWrite(abs, after)

  const diff = formatUnifiedDiff(vpath, before, after)
  return { output: `Edited ${vpath} (${replaceAll ? `${match.count} occurrences` : '1 occurrence'}).\n${diff}` }
}

function globMatch(pattern: string, relPath: string): boolean {
  const p = pattern.replaceAll('\\', '/').replace(/^\.\//, '')
  const r = relPath.replaceAll('\\', '/')
  let re = '^'
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!
    if (ch === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i++
      }
    } else if (ch === '*') {
      re += '[^/]*'
    } else if (ch === '?') {
      re += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re, process.platform === 'win32' ? 'i' : '').test(r)
}

async function walkFiles(rootDir: string, maxFiles: number, out: string[]): Promise<boolean> {
  if (out.length >= maxFiles) return true
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (out.length >= maxFiles) return true
    if (e.isDirectory() && isIgnoredDirName(e.name)) continue
    const full = join(rootDir, e.name)
    if (e.isDirectory()) {
      const truncated = await walkFiles(full, maxFiles, out)
      if (truncated) return true
    } else if (e.isFile()) {
      out.push(full)
    }
  }
  return false
}

export async function podGlob(
  workspaceRoot: string,
  params: { pattern?: string; path?: string },
): Promise<PodOpResult> {
  const pattern = typeof params.pattern === 'string' ? params.pattern.trim() : ''
  if (!pattern) return { output: 'pattern is required.', isError: true }

  const base = resolveConfinedPath(params.path || '.', workspaceRoot)
  await assertSymlinkConfined(base, workspaceRoot)

  const all: string[] = []
  await walkFiles(base, 8000, all)
  const matched: string[] = []
  for (const full of all) {
    const rel = relative(base, full).replaceAll('\\', '/')
    if (globMatch(pattern, rel) || (!pattern.includes('/') && globMatch(`**/${pattern}`, rel))) {
      matched.push(rel)
    }
  }

  const cap = 200
  const shown = matched.slice(0, cap)
  const suffix = matched.length > cap ? `\n... (showing ${cap} of ${matched.length} matches)` : ''
  return {
    output: shown.length
      ? shown.join('\n') + suffix
      : `No files matched "${pattern}" in ${toVirtualPath(base, workspaceRoot)}.`,
  }
}

type RipgrepResult =
  | { ok: true; stdout: string }
  | { ok: false; reason: 'enoent' | 'timeout' | 'error'; stdout: string; stderr: string }

function tryRipgrep(args: string[], cwd: string): Promise<RipgrepResult> {
  return new Promise((done) => {
    execFile('rg', args, { cwd, windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return done({ ok: true, stdout })
      const e = err as { code?: unknown; killed?: boolean; signal?: string }
      if (e.code === 1) return done({ ok: true, stdout: '' })
      if (e.code === 'ENOENT') return done({ ok: false, reason: 'enoent', stdout: stdout ?? '', stderr: stderr ?? '' })
      if (e.killed || e.signal === 'SIGTERM') {
        return done({ ok: false, reason: 'timeout', stdout: stdout ?? '', stderr: stderr ?? '' })
      }
      done({ ok: false, reason: 'error', stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

export async function podGrep(
  workspaceRoot: string,
  params: {
    pattern?: string
    path?: string
    glob?: string
    '-i'?: boolean
    output_mode?: string
    head_limit?: number
  },
): Promise<PodOpResult> {
  const pattern = typeof params.pattern === 'string' ? params.pattern : ''
  if (!pattern) return { output: 'pattern is required.', isError: true }

  const target = resolveConfinedPath(params.path || '.', workspaceRoot)
  await assertSymlinkConfined(target, workspaceRoot)

  const mode = typeof params.output_mode === 'string' ? params.output_mode : 'files_with_matches'
  const ignoreCase = params['-i'] === true
  const headLimit =
    typeof params.head_limit === 'number' && params.head_limit > 0 ? Math.min(Math.floor(params.head_limit), 500) : 100
  const globFilter = typeof params.glob === 'string' && params.glob.trim() ? params.glob.trim() : undefined

  const rgArgs = ['--no-heading', '--color=never', '--max-filesize', '2M']
  for (const ex of RG_EXCLUDE_GLOBS) rgArgs.push('--glob', ex)
  if (ignoreCase) rgArgs.push('-i')
  if (mode === 'files_with_matches') rgArgs.push('-l')
  else if (mode === 'count') rgArgs.push('-c')
  else rgArgs.push('-n')
  if (globFilter) rgArgs.push('--glob', globFilter)
  rgArgs.push('--', pattern, relative(resolve(workspaceRoot), target) || '.')

  const rgRes = await tryRipgrep(rgArgs, resolve(workspaceRoot))
  if (rgRes.ok) {
    const lines = rgRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
    const shown = lines.slice(0, headLimit)
    const suffix = lines.length > headLimit ? `\n... (showing ${headLimit} of ${lines.length} results)` : ''
    return {
      output: shown.length ? shown.join('\n') + suffix : `No matches for /${pattern}/ in ${toVirtualPath(target, workspaceRoot)}.`,
    }
  }
  if (rgRes.reason === 'timeout') {
    const partial = rgRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, headLimit)
    if (partial.length) {
      return { output: `${partial.join('\n')}\n... [grep timed out after 15s; showing ${partial.length} partial results — narrow path or glob]` }
    }
    return {
      output: `Grep timed out after 15s searching ${toVirtualPath(target, workspaceRoot)} — narrow the path or glob filter.`,
      isError: true,
    }
  }
  if (rgRes.reason === 'error') {
    const msg = rgRes.stderr.trim() || `rg failed for pattern "${pattern}"`
    return { output: msg, isError: true }
  }

  let jsPattern = pattern
  let jsFlags = ignoreCase ? 'i' : ''
  const inlineFlags = /^\(\?([imsu]+)\)/.exec(jsPattern)
  if (inlineFlags) {
    for (const f of inlineFlags[1]!) {
      if (!jsFlags.includes(f)) jsFlags += f
    }
    jsPattern = jsPattern.slice(inlineFlags[0].length)
  }

  let re: RegExp
  try {
    re = new RegExp(jsPattern, jsFlags)
  } catch (e) {
    return { output: `Invalid regex "${pattern}": ${e instanceof Error ? e.message : e}`, isError: true }
  }

  const st = await stat(target).catch(() => null)
  const files: string[] = []
  if (st?.isFile()) files.push(target)
  else if (st?.isDirectory()) await walkFiles(target, 4000, files)
  else return { output: `Path not found: ${toVirtualPath(target, workspaceRoot)}`, isError: true }

  const out: string[] = []
  for (const file of files) {
    if (out.length >= headLimit) break
    const rel = relative(resolve(workspaceRoot), file).replaceAll('\\', '/')
    if (globFilter && !globMatch(globFilter, rel) && !globMatch(`**/${globFilter}`, rel)) continue
    const buf = await readFile(file).catch(() => null)
    if (!buf || buf.length > 2 * 1024 * 1024 || isBinaryBuffer(buf)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    let matchCount = 0
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]!)) {
        matchCount++
        if (mode === 'content') {
          out.push(`${rel}:${i + 1}:${lines[i]!.slice(0, 300)}`)
          if (out.length >= headLimit) break
        } else if (mode === 'files_with_matches') {
          out.push(rel)
          break
        }
      }
    }
    if (mode === 'count' && matchCount > 0) out.push(`${rel}:${matchCount}`)
  }

  return {
    output: out.length ? out.join('\n') : `No matches for /${pattern}/ in ${toVirtualPath(target, workspaceRoot)}.`,
  }
}

export async function podFileTree(
  workspaceRoot: string,
  maxDepth = 2,
  subPath?: string,
): Promise<{ tree: TreeNode[]; fileCount: number; totalBytes: number }> {
  const root = resolve(workspaceRoot)
  const startDir = subPath && subPath.trim() && subPath.trim() !== '.' ? resolveConfinedPath(subPath, root) : root
  let fileCount = 0
  let totalBytes = 0

  async function build(dir: string, depth: number): Promise<TreeNode[]> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const nodes: TreeNode[] = []
    const sorted = entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    for (const e of sorted) {
      if (e.name === '.DS_Store') continue
      const full = join(dir, e.name)
      const rel = relative(root, full).replaceAll('\\', '/')
      if (e.isDirectory()) {
        const st = await stat(full).catch(() => null)
        const ignored = isIgnoredDirName(e.name)
        const defer = ignored || depth >= maxDepth
        const children = defer ? undefined : await build(full, depth + 1)
        nodes.push({
          name: e.name,
          path: rel,
          type: 'dir',
          mtimeMs: st?.mtimeMs ?? 0,
          hasChildren: defer ? true : (children?.length ?? 0) > 0,
          ...(children !== undefined ? { children } : {}),
        })
      } else if (e.isFile()) {
        const st = await stat(full).catch(() => null)
        const size = st?.size ?? 0
        fileCount++
        totalBytes += size
        nodes.push({ name: e.name, path: rel, type: 'file', size, mtimeMs: st?.mtimeMs ?? 0 })
      }
    }
    return nodes
  }

  const tree = await build(startDir, 0)
  return { tree, fileCount, totalBytes }
}

export type ReportEntry = {
  name: string
  path: string
  size: number
  mtimeMs: number
}

export async function podListReports(workspaceRoot: string): Promise<{ reports: ReportEntry[] }> {
  const root = resolve(workspaceRoot)
  const reports: ReportEntry[] = []
  const seen = new Set<string>()

  async function scanDir(dir: string, depth: number, requireReportName: boolean): Promise<void> {
    if (depth > 3) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.name === '.DS_Store') continue
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (isIgnoredDirName(e.name)) continue
        if (!requireReportName) await scanDir(full, depth + 1, false)
      } else if (e.isFile()) {
        const rel = relative(root, full).replaceAll('\\', '/')
        if (seen.has(rel)) continue
        if (requireReportName && !(e.name.toLowerCase().endsWith('.md') && e.name.toLowerCase().includes('report'))) {
          continue
        }
        const st = await stat(full).catch(() => null)
        seen.add(rel)
        reports.push({
          name: e.name,
          path: rel,
          size: st?.size ?? 0,
          mtimeMs: st?.mtimeMs ?? 0,
        })
      }
    }
  }

  const reportsDir = join(root, '.cerberus', 'reports')
  if (existsSync(reportsDir)) {
    await scanDir(reportsDir, 0, false)
  }
  await scanDir(root, 0, true)

  reports.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
  return { reports }
}
