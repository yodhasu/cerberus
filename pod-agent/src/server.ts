import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, extname, join, parse, relative, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { exportWorkspaceZip, extractZipToWorkspace, saveFileToWorkspace } from './archive.ts'
import { detectPlaywrightAvailable, detectPodShell, podExec } from './exec-ops.ts'
import { podEditFile, podFileTree, podGlob, podGrep, podListReports, podReadFile, podWriteFile, resolveConfinedPath } from './fs-ops.ts'
import { attachPodTerminal } from './pty-ops.ts'
import { podSandboxRun } from './sandbox-ops.ts'
import { discoverPodSkills } from './skills-ops.ts'

const PORT = Number(process.env.POD_PORT || 4101)
const HOST = process.env.POD_HOST || '127.0.0.1'
const DEFAULT_WORKSPACE_ROOT = resolve(process.env.WORKSPACE_ROOT || './data/workspaces/default')
let workspaceRoot = DEFAULT_WORKSPACE_ROOT
const POD_TOKEN = process.env.POD_TOKEN || 'dev-pod-token'
const POD_ID = process.env.POD_ID || 'default'
const ISOLATION_MODE = process.env.ISOLATION_MODE || 'local-process'
const ALLOW_WORKSPACE_SWITCH =
  process.env.ALLOW_WORKSPACE_SWITCH === '1' ||
  (process.env.ALLOW_WORKSPACE_SWITCH !== '0' && (ISOLATION_MODE === 'local-process' || ISOLATION_MODE === 'smoke-test'))
const MAX_BODY_BYTES = Math.max(50, Number(process.env.MAX_UPLOAD_MB || 512)) * 1024 * 1024 // default 512 MB for zip uploads

await mkdir(workspaceRoot, { recursive: true })

const RAW_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Payload too large'), { status: 413 })
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const buf = await readBody(req)
  if (!buf.length) return {} as T
  return JSON.parse(buf.toString('utf8')) as T
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname

    // Health endpoint (no auth required for container healthchecks)
    if (req.method === 'GET' && path === '/health') {
      return sendJson(res, 200, {
        ok: true,
        podId: POD_ID,
        platform: process.platform,
        arch: process.arch,
        shell: detectPodShell().kind,
        playwright: detectPlaywrightAvailable(),
        isolationMode: ISOLATION_MODE,
        workspaceRoot: ALLOW_WORKSPACE_SWITCH ? workspaceRoot : '/workspace',
        defaultWorkspaceRoot: ALLOW_WORKSPACE_SWITCH ? DEFAULT_WORKSPACE_ROOT : '/workspace',
        allowWorkspaceSwitch: ALLOW_WORKSPACE_SWITCH,
      })
    }

    // Authenticate all other requests with X-Pod-Token
    if (req.headers['x-pod-token'] !== POD_TOKEN) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid X-Pod-Token' })
    }

    if (req.method === 'GET' && path === '/workspace/config') {
      return sendJson(res, 200, {
        ok: true,
        workspaceRoot: ALLOW_WORKSPACE_SWITCH ? workspaceRoot : '/workspace',
        defaultWorkspaceRoot: ALLOW_WORKSPACE_SWITCH ? DEFAULT_WORKSPACE_ROOT : '/workspace',
        isDefault: workspaceRoot === DEFAULT_WORKSPACE_ROOT,
        allowWorkspaceSwitch: ALLOW_WORKSPACE_SWITCH,
        isolationMode: ISOLATION_MODE,
      })
    }

    if (req.method === 'POST' && path === '/workspace/select') {
      if (!ALLOW_WORKSPACE_SWITCH) {
        return sendJson(res, 403, { ok: false, error: `Workspace switching is disabled in ${ISOLATION_MODE} mode.` })
      }
      const body = await readJson<{ path?: string; reset?: boolean }>(req)
      if (body.reset) {
        workspaceRoot = DEFAULT_WORKSPACE_ROOT
        await mkdir(workspaceRoot, { recursive: true })
        console.log(`[pod-agent] workspace reset -> ${workspaceRoot}`)
        return sendJson(res, 200, { ok: true, workspaceRoot, isDefault: true })
      }
      const rawPath = typeof body.path === 'string' ? body.path.trim() : ''
      if (!rawPath) {
        return sendJson(res, 400, { ok: false, error: 'Folder path is required.' })
      }
      const candidate = resolve(rawPath)
      if (!existsSync(candidate)) {
        return sendJson(res, 400, { ok: false, error: `Folder does not exist: ${candidate}` })
      }
      const st = await stat(candidate)
      if (!st.isDirectory()) {
        return sendJson(res, 400, { ok: false, error: `Path is not a directory: ${candidate}` })
      }
      workspaceRoot = candidate
      console.log(`[pod-agent] workspace switched -> ${workspaceRoot}`)
      return sendJson(res, 200, {
        ok: true,
        workspaceRoot,
        isDefault: workspaceRoot === DEFAULT_WORKSPACE_ROOT,
      })
    }

    if (req.method === 'POST' && path === '/workspace/browse') {
      if (!ALLOW_WORKSPACE_SWITCH) {
        return sendJson(res, 403, { ok: false, error: `Directory browsing is disabled in ${ISOLATION_MODE} mode.` })
      }
      const body = await readJson<{ dir?: string }>(req)
      const target = resolve(typeof body.dir === 'string' && body.dir.trim() ? body.dir.trim() : workspaceRoot)
      if (!existsSync(target)) {
        return sendJson(res, 400, { ok: false, error: `Directory does not exist: ${target}` })
      }
      const st = await stat(target)
      if (!st.isDirectory()) {
        return sendJson(res, 400, { ok: false, error: `Not a directory: ${target}` })
      }
      const entries = await readdir(target, { withFileTypes: true }).catch(() => [])
      const dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, path: resolve(target, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200)
      const rootDir = parse(target).root
      const parent = target === rootDir ? null : dirname(target)
      return sendJson(res, 200, { ok: true, dir: target, parent, dirs })
    }

    if (req.method === 'GET' && path === '/fs/raw') {
      const rawParam = (url.searchParams.get('path') || '').trim()
      if (!rawParam) return sendJson(res, 400, { ok: false, error: 'Missing ?path= query param' })
      let full: string
      try {
        full = resolveConfinedPath(rawParam, workspaceRoot)
      } catch {
        return sendJson(res, 403, { ok: false, error: 'Path escapes workspace root' })
      }
      if (!existsSync(full)) return sendJson(res, 404, { ok: false, error: 'File not found' })
      const st = await stat(full)
      if (!st.isFile()) return sendJson(res, 400, { ok: false, error: 'Path is not a file' })
      if (st.size > 50 * 1024 * 1024) return sendJson(res, 413, { ok: false, error: 'File exceeds 50MB viewer limit' })
      const buf = await readFile(full)
      const mime = RAW_MIME[extname(full).toLowerCase()] || 'application/octet-stream'
      const baseName = parse(full).base
      const asciiName = baseName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '')
      const encodedName = encodeURIComponent(baseName)
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(buf.byteLength),
        'Content-Disposition': `inline; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        'Cache-Control': 'no-store',
      })
      res.end(buf)
      return
    }

    if (req.method === 'GET' && path === '/fs/tree') {
      const depth = Number(url.searchParams.get('depth') || 2)
      const subPath = url.searchParams.get('path') || undefined
      const data = await podFileTree(workspaceRoot, Number.isFinite(depth) ? Math.min(Math.max(depth, 0), 6) : 2, subPath)
      return sendJson(res, 200, { ok: true, ...data })
    }

    if (req.method === 'GET' && path === '/fs/reports') {
      const data = await podListReports(workspaceRoot)
      return sendJson(res, 200, { ok: true, ...data })
    }

    if (req.method === 'POST' && path === '/fs/read') {
      const body = await readJson<{ file_path?: string; offset?: number; limit?: number; raw?: boolean }>(req)
      const home = homedir()
      const extraReadRoots =
        ALLOW_WORKSPACE_SWITCH && ISOLATION_MODE === 'local-process'
          ? [
              join(home, '.claude', 'skills'),
              join(home, '.claude', 'commands'),
              join(home, '.claude', 'plugins'),
              join(home, '.agents', 'skills'),
            ]
          : undefined
      const result = await podReadFile(workspaceRoot, body, { extraReadRoots })
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/write') {
      const body = await readJson<{ file_path?: string; content?: string }>(req)
      const result = await podWriteFile(workspaceRoot, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/edit') {
      const body = await readJson<{ file_path?: string; old_string?: string; new_string?: string; replace_all?: boolean }>(req)
      const result = await podEditFile(workspaceRoot, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/glob') {
      const body = await readJson<{ pattern?: string; path?: string }>(req)
      const result = await podGlob(workspaceRoot, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/grep') {
      const body = await readJson<{
        pattern?: string
        path?: string
        glob?: string
        '-i'?: boolean
        output_mode?: string
        head_limit?: number
      }>(req)
      const result = await podGrep(workspaceRoot, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/exec') {
      const body = await readJson<{ command?: string; cwd?: string; timeout?: number }>(req)
      const result = await podExec(workspaceRoot, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/sandbox/run') {
      const body = await readJson<{
        language?: string
        code?: string
        args?: string[]
        run_in_background?: boolean
        timeout_ms?: number
        description?: string
        mcp_bridge_url?: string
        mcp_bridge_token?: string
      }>(req)
      const result = await podSandboxRun(workspaceRoot, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'GET' && path === '/skills') {
      const skills = discoverPodSkills(workspaceRoot, ALLOW_WORKSPACE_SWITCH && ISOLATION_MODE === 'local-process')
      return sendJson(res, 200, { ok: true, skills })
    }

    if (req.method === 'POST' && path === '/archive/upload-zip') {
      const subdir = url.searchParams.get('subdir') || '.'
      const buf = await readBody(req)
      if (!buf.length) return sendJson(res, 400, { ok: false, error: 'Empty zip body' })
      const summary = await extractZipToWorkspace(workspaceRoot, buf, subdir)
      return sendJson(res, 200, { ok: true, ...summary })
    }

    if (req.method === 'POST' && path === '/archive/upload-file') {
      const relPath = url.searchParams.get('path') || ''
      if (!relPath) return sendJson(res, 400, { ok: false, error: 'Missing ?path= query param' })
      const buf = await readBody(req)
      const summary = await saveFileToWorkspace(workspaceRoot, relPath, buf)
      return sendJson(res, 200, { ok: true, ...summary })
    }

    if (req.method === 'GET' && path === '/archive/export-zip') {
      const zipBuf = await exportWorkspaceZip(workspaceRoot)
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="workspace-${POD_ID}.zip"`,
        'Content-Length': String(zipBuf.byteLength),
      })
      res.end(zipBuf)
      return
    }

    return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${req.method} ${path}` })
  } catch (e) {
    const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : 500
    const msg = e instanceof Error ? e.message : String(e)
    sendJson(res, status, { ok: false, output: msg, isError: true, error: msg })
  }
})

const termWss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (url.pathname !== '/ws/terminal') {
    socket.destroy()
    return
  }
  if (req.headers['x-pod-token'] !== POD_TOKEN) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }
  const cols = Number(url.searchParams.get('cols') || 100)
  const rows = Number(url.searchParams.get('rows') || 28)
  termWss.handleUpgrade(req, socket, head, (ws) => {
    attachPodTerminal(ws, workspaceRoot, {
      cols: Number.isFinite(cols) ? cols : 100,
      rows: Number.isFinite(rows) ? rows : 28,
    })
  })
})

// Disable Node HTTP request/socket timeouts so long /exec and /sandbox/run calls
// are governed solely by their explicit command timeout (not Node's 300s requestTimeout).
server.requestTimeout = 0
server.headersTimeout = 0
server.timeout = 0
server.keepAliveTimeout = 65_000

server.listen(PORT, HOST, () => {
  console.log(`[pod-agent] pod=${POD_ID} isolation=${ISOLATION_MODE} root=${workspaceRoot} listening=http://${HOST}:${PORT}`)
})
