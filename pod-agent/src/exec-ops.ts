import { spawn } from 'node:child_process'
import { resolveConfinedPath, type PodOpResult } from './fs-ops.ts'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_BUFFER_CHARS = 256_000

export async function podExec(
  workspaceRoot: string,
  params: { command?: string; cwd?: string; timeout?: number },
): Promise<PodOpResult> {
  const command = typeof params.command === 'string' ? params.command.trim() : ''
  if (!command) return { output: 'command is required.', isError: true }

  const cwd = resolveConfinedPath(params.cwd || '.', workspaceRoot)
  const timeoutMs =
    typeof params.timeout === 'number' && params.timeout > 0
      ? Math.min(Math.floor(params.timeout), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS

  const isWin = process.platform === 'win32'
  // Strip pod-agent's own secrets from the child environment so commands inside
  // the workspace cannot read POD_TOKEN or host credentials.
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  delete childEnv.POD_TOKEN
  delete childEnv.ANTHROPIC_API_KEY
  delete childEnv.OPENAI_API_KEY
  delete childEnv.GEMINI_API_KEY
  childEnv.WORKSPACE_ROOT = workspaceRoot

  const child = isWin
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
        cwd,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    : spawn('/bin/bash', ['-lc', command], {
        cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

  let out = ''
  let truncated = false
  const append = (chunk: Buffer) => {
    if (out.length < MAX_BUFFER_CHARS) {
      out += chunk.toString('utf8')
      if (out.length >= MAX_BUFFER_CHARS) {
        out = out.slice(0, MAX_BUFFER_CHARS)
        truncated = true
      }
    }
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)

  const killChild = () => {
    try {
      if (isWin && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill('SIGTERM')
      }
    } catch {
      // ignore
    }
  }

  const result = await new Promise<{ code: number; timedOut: boolean }>((done) => {
    let settled = false
    const finish = (code: number, timedOut = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done({ code, timedOut })
    }
    const timer = setTimeout(() => {
      killChild()
      finish(124, true)
    }, timeoutMs)

    child.on('error', (e) => {
      out += `\n[spawn error] ${e.message}`
      finish(1)
    })
    child.on('close', (code) => finish(code ?? 0))
  })

  const header = result.timedOut
    ? `[timed out after ${timeoutMs}ms]\n`
    : result.code !== 0
      ? `[exit code ${result.code}]\n`
      : ''
  const footer = truncated ? '\n... [output truncated]' : ''
  const combined = (header + (out.trim() || '(no output)') + footer).trim()

  return {
    output: combined,
    isError: result.code !== 0 || result.timedOut,
  }
}
