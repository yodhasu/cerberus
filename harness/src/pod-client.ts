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
  isolationMode: string
  workspaceRoot: string
}

export type TreeNode = {
  name: string
  path: string
  type: 'dir' | 'file'
  size?: number
  children?: TreeNode[]
}

export type PodSkill = {
  name: string
  description: string
  path: string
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
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        'X-Pod-Token': this.token,
        ...(init.body && !(init.body instanceof Uint8Array) && !Buffer.isBuffer(init.body)
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...(init.headers || {}),
      },
      signal,
    })
    const text = await res.text()
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = { ok: false, output: text || `HTTP ${res.status}`, isError: true }
    }
    if (!res.ok && !(parsed && typeof parsed === 'object' && 'output' in parsed)) {
      throw new Error(`Pod request ${path} failed (${res.status}): ${text.slice(0, 300)}`)
    }
    return parsed as T
  }

  async health(): Promise<PodHealth> {
    const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) })
    if (!res.ok) throw new Error(`Pod healthcheck failed (${res.status})`)
    return (await res.json()) as PodHealth
  }

  async tree(depth = 4): Promise<{ ok: boolean; tree: TreeNode[]; fileCount: number; totalBytes: number }> {
    return this.requestJson(`/fs/tree?depth=${depth}`, { method: 'GET' })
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
