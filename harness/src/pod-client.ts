import http from 'node:http'
import https from 'node:https'

export type ToolImageBlock = {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  data: string
}

export type PodOpResult = {
  output: string
  isError?: boolean
  images?: ToolImageBlock[]
}

export type PodHealth = {
  ok: boolean
  podId: string
  platform: string
  arch: string
  shell?: 'git-bash' | 'powershell' | 'bash'
  playwright?: boolean
  isolationMode: string
  workspaceRoot: string
  defaultWorkspaceRoot?: string
  allowWorkspaceSwitch?: boolean
}

export type PodWorkspaceConfig = {
  ok: boolean
  workspaceRoot: string
  defaultWorkspaceRoot: string
  isDefault: boolean
  allowWorkspaceSwitch: boolean
  isolationMode: string
}

export type PodBrowseResult = {
  ok: boolean
  dir: string
  parent: string | null
  dirs: Array<{ name: string; path: string }>
  error?: string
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

export type ReportEntry = {
  name: string
  path: string
  size: number
  mtimeMs: number
}

export type PodSkill = {
  name: string
  description: string
  path: string
  scope?: 'workspace' | 'plugin' | 'global'
  content: string
}

/**
 * Clean transport boundary between the shared AI Harness and an isolated User Workspace Pod.
 * The harness NEVER touches the user's workspace filesystem directly — every tool and file
 * operation crosses this authenticated HTTP boundary into the pod-agent daemon.
 */
export class WorkspaceClient {
  readonly baseUrl: string
  private readonly token: string

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.token = token
  }

  private async requestJson<T>(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`)
    const headers: Record<string, string> = {
      'X-Pod-Token': this.token,
      ...(init.body && !(init.body instanceof Uint8Array) && !Buffer.isBuffer(init.body)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...((init.headers as Record<string, string> | undefined) || {}),
    }
    const bodyBuf =
      init.body == null
        ? undefined
        : Buffer.isBuffer(init.body)
          ? init.body
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : Buffer.from(String(init.body), 'utf8')
    if (bodyBuf && !headers['Content-Length'] && !headers['content-length']) {
      headers['Content-Length'] = String(bodyBuf.byteLength)
    }

    // Use node:http(s) directly instead of undici fetch() so long-running /exec and /sandbox/run
    // calls are never killed at undici's 60s/300s headersTimeout/bodyTimeout boundaries.
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      if (signal?.aborted) {
        return reject(new Error(`Pod request ${path} aborted`))
      }
      const mod = url.protocol === 'https:' ? https : http
      const req = mod.request(
        url,
        { method: init.method || 'GET', headers, timeout: 0 },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            cleanup()
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
          })
          res.on('error', (err) => {
            cleanup()
            reject(new Error(`Pod request ${path} failed: ${err.message}`))
          })
        },
      )
      req.setTimeout(0)
      const onAbort = () => {
        req.destroy(new Error('Aborted'))
      }
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      req.on('error', (err) => {
        cleanup()
        reject(new Error(`Pod request ${path} failed: ${err.message}`))
      })
      if (bodyBuf) req.write(bodyBuf)
      req.end()
    })

    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = { ok: false, output: text || `HTTP ${status}`, isError: true }
    }
    if ((status < 200 || status >= 300) && !(parsed && typeof parsed === 'object' && 'output' in parsed)) {
      throw new Error(`Pod request ${path} failed (${status}): ${text.slice(0, 300)}`)
    }
    return parsed as T
  }

  async health(): Promise<PodHealth> {
    const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) })
    if (!res.ok) throw new Error(`Pod healthcheck failed (${res.status})`)
    return (await res.json()) as PodHealth
  }

  async tree(depth = 2, subPath?: string): Promise<{ ok: boolean; tree: TreeNode[]; fileCount: number; totalBytes: number }> {
    const qs = new URLSearchParams({ depth: String(depth) })
    if (subPath && subPath.trim()) qs.set('path', subPath.trim())
    return this.requestJson(`/fs/tree?${qs.toString()}`, { method: 'GET' })
  }

  async reports(): Promise<{ ok: boolean; reports: ReportEntry[] }> {
    return this.requestJson('/fs/reports', { method: 'GET' })
  }

  async readFile(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/fs/read', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async writeFile(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/fs/write', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async editFile(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/fs/edit', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async glob(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/fs/glob', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async grep(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/fs/grep', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async exec(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/exec', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async sandboxRun(input: Record<string, unknown>, signal?: AbortSignal): Promise<PodOpResult> {
    return this.requestJson('/sandbox/run', { method: 'POST', body: JSON.stringify(input) }, signal)
  }

  async skills(): Promise<PodSkill[]> {
    const res = await this.requestJson<{ ok: boolean; skills?: PodSkill[] }>('/skills', { method: 'GET' })
    return res.skills ?? []
  }

  async workspaceConfig(): Promise<PodWorkspaceConfig> {
    return this.requestJson('/workspace/config', { method: 'GET' })
  }

  async selectWorkspace(opts: { path?: string; reset?: boolean }): Promise<{ ok: boolean; workspaceRoot?: string; isDefault?: boolean; error?: string }> {
    return this.requestJson('/workspace/select', { method: 'POST', body: JSON.stringify(opts) })
  }

  async browseDirs(dir?: string): Promise<PodBrowseResult> {
    return this.requestJson('/workspace/browse', { method: 'POST', body: JSON.stringify(dir ? { dir } : {}) })
  }

  async uploadZip(zipBuf: Buffer, subdir = '.'): Promise<{ ok: boolean; extractedFiles: number; totalBytes: number }> {
    const res = await fetch(`${this.baseUrl}/archive/upload-zip?subdir=${encodeURIComponent(subdir)}`, {
      method: 'POST',
      headers: {
        'X-Pod-Token': this.token,
        'Content-Type': 'application/zip',
      },
      body: new Uint8Array(zipBuf),
    })
    const data = (await res.json()) as { ok: boolean; extractedFiles: number; totalBytes: number; error?: string }
    if (!res.ok || !data.ok) throw new Error(data.error || `Upload zip failed (${res.status})`)
    return data
  }

  async uploadFile(relPath: string, buf: Buffer): Promise<{ ok: boolean; path: string; bytes: number }> {
    const res = await fetch(`${this.baseUrl}/archive/upload-file?path=${encodeURIComponent(relPath)}`, {
      method: 'POST',
      headers: {
        'X-Pod-Token': this.token,
        'Content-Type': 'application/octet-stream',
      },
      body: new Uint8Array(buf),
    })
    const data = (await res.json()) as { ok: boolean; path: string; bytes: number; error?: string }
    if (!res.ok || !data.ok) throw new Error(data.error || `Upload file failed (${res.status})`)
    return data
  }

  async readRaw(relPath: string): Promise<{ ok: boolean; status: number; contentType: string; disposition?: string; body: Buffer }> {
    const res = await fetch(`${this.baseUrl}/fs/raw?path=${encodeURIComponent(relPath)}`, {
      method: 'GET',
      headers: { 'X-Pod-Token': this.token },
    })
    const body = Buffer.from(await res.arrayBuffer())
    return {
      ok: res.ok,
      status: res.status,
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      disposition: res.headers.get('content-disposition') || undefined,
      body,
    }
  }

  async exportZip(): Promise<Buffer> {
    const res = await fetch(`${this.baseUrl}/archive/export-zip`, {
      method: 'GET',
      headers: { 'X-Pod-Token': this.token },
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`Export zip failed (${res.status}): ${txt.slice(0, 200)}`)
    }
    return Buffer.from(await res.arrayBuffer())
  }
}
