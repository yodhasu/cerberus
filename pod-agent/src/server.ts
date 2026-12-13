import { mkdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { exportWorkspaceZip, extractZipToWorkspace, saveFileToWorkspace } from './archive.ts'
import { podExec } from './exec-ops.ts'
import { podEditFile, podFileTree, podGlob, podGrep, podReadFile, podWriteFile } from './fs-ops.ts'
import { podSandboxRun } from './sandbox-ops.ts'
import { discoverPodSkills } from './skills-ops.ts'

const PORT = Number(process.env.POD_PORT || 4101)
const HOST = process.env.POD_HOST || '127.0.0.1'
const WORKSPACE_ROOT = resolve(process.env.WORKSPACE_ROOT || './data/workspaces/default')
const POD_TOKEN = process.env.POD_TOKEN || 'dev-pod-token'
const POD_ID = process.env.POD_ID || 'default'
const ISOLATION_MODE = process.env.ISOLATION_MODE || 'local-process'
const MAX_BODY_BYTES = 150 * 1024 * 1024 // 150 MB for zip uploads

await mkdir(WORKSPACE_ROOT, { recursive: true })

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
        isolationMode: ISOLATION_MODE,
        workspaceRoot: '/workspace',
      })
    }

    // Authenticate all other requests with X-Pod-Token
    if (req.headers['x-pod-token'] !== POD_TOKEN) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid X-Pod-Token' })
    }

    if (req.method === 'GET' && path === '/fs/tree') {
      const depth = Number(url.searchParams.get('depth') || 4)
      const data = await podFileTree(WORKSPACE_ROOT, Number.isFinite(depth) ? depth : 4)
      return sendJson(res, 200, { ok: true, ...data })
    }

    if (req.method === 'POST' && path === '/fs/read') {
      const body = await readJson<{ file_path?: string; offset?: number; limit?: number; raw?: boolean }>(req)
      const result = await podReadFile(WORKSPACE_ROOT, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/write') {
      const body = await readJson<{ file_path?: string; content?: string }>(req)
      const result = await podWriteFile(WORKSPACE_ROOT, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/edit') {
      const body = await readJson<{ file_path?: string; old_string?: string; new_string?: string; replace_all?: boolean }>(req)
      const result = await podEditFile(WORKSPACE_ROOT, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/fs/glob') {
      const body = await readJson<{ pattern?: string; path?: string }>(req)
      const result = await podGlob(WORKSPACE_ROOT, body)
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
      const result = await podGrep(WORKSPACE_ROOT, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'POST' && path === '/exec') {
      const body = await readJson<{ command?: string; cwd?: string; timeout?: number }>(req)
      const result = await podExec(WORKSPACE_ROOT, body)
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
      const result = await podSandboxRun(WORKSPACE_ROOT, body)
      return sendJson(res, 200, result)
    }

    if (req.method === 'GET' && path === '/skills') {
      const skills = discoverPodSkills(WORKSPACE_ROOT)
      return sendJson(res, 200, { ok: true, skills })
    }

    if (req.method === 'POST' && path === '/archive/upload-zip') {
      const subdir = url.searchParams.get('subdir') || '.'
      const buf = await readBody(req)
      if (!buf.length) return sendJson(res, 400, { ok: false, error: 'Empty zip body' })
      const summary = await extractZipToWorkspace(WORKSPACE_ROOT, buf, subdir)
      return sendJson(res, 200, { ok: true, ...summary })
    }

    if (req.method === 'POST' && path === '/archive/upload-file') {
      const relPath = url.searchParams.get('path') || ''
      if (!relPath) return sendJson(res, 400, { ok: false, error: 'Missing ?path= query param' })
      const buf = await readBody(req)
      const summary = await saveFileToWorkspace(WORKSPACE_ROOT, relPath, buf)
      return sendJson(res, 200, { ok: true, ...summary })
    }

    if (req.method === 'GET' && path === '/archive/export-zip') {
      const zipBuf = await exportWorkspaceZip(WORKSPACE_ROOT)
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

server.listen(PORT, HOST, () => {
  console.log(`[pod-agent] pod=${POD_ID} isolation=${ISOLATION_MODE} root=${WORKSPACE_ROOT} listening=http://${HOST}:${PORT}`)
})
