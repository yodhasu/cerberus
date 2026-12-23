import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolveConfinedPath, type PodOpResult } from './fs-ops.ts'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_BUFFER_CHARS = 256_000

export type PodShellKind = 'git-bash' | 'powershell' | 'bash'

const GIT_BASH_CANDIDATES = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
]

let cachedShell: { kind: PodShellKind; bin: string } | undefined
let cachedPlaywright: boolean | undefined

export function detectPlaywrightAvailable(): boolean {
  if (cachedPlaywright !== undefined) return cachedPlaywright
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync(process.env.PLAYWRIGHT_BROWSERS_PATH)) {
    cachedPlaywright = true
    return true
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const res = spawnSync(cmd, ['playwright-cli'], { windowsHide: true, stdio: 'ignore', timeout: 2000 })
    cachedPlaywright = res.status === 0
  } catch {
    cachedPlaywright = false
  }
  return cachedPlaywright
}

export function detectPodShell(): { kind: PodShellKind; bin: string } {
  if (cachedShell) return cachedShell
  if (process.platform !== 'win32') {
    cachedShell = { kind: 'bash', bin: '/bin/bash' }
    return cachedShell
  }
  const forced = (process.env.POD_SHELL || '').trim().toLowerCase()
  if (forced !== 'powershell') {
    const envBin = process.env.POD_GIT_BASH?.trim()
    const candidates = envBin ? [envBin, ...GIT_BASH_CANDIDATES] : GIT_BASH_CANDIDATES
    for (const c of candidates) {
      if (existsSync(c)) {
        cachedShell = { kind: 'git-bash', bin: c }
        return cachedShell
      }
    }
  }
  cachedShell = { kind: 'powershell', bin: 'powershell.exe' }
  return cachedShell
}

const GREP_AUTO_EXCLUDES =
  '--exclude-dir=node_modules --exclude-dir=.git --exclude-dir=_wt --exclude-dir=dist --exclude-dir=.next'

/**
 * Prevents recursive GNU `grep -r` commands from walking `node_modules`/`.git`/`_wt`
 * and hanging until timeout (e.g. `grep -rln foo . | grep -v node_modules`).
 * Leaves `git grep` and commands that already specify `--exclude-dir` untouched.
 */
export function guardSlowRecursiveGrep(command: string): string {
  return command.replace(
    /(^|[;&|(\n]\s*)(grep)(\s+[^\n;&|]+)/g,
    (full, prefix: string, bin: string, rest: string) => {
      if (/--exclude-dir(?:=|\s)/.test(rest)) return full
      const isRecursive = /(?:^|\s)--recursive(?:\s|$)|(?:^|\s)-[a-zA-Z]*[rR][a-zA-Z]*(?:\s|$)/.test(rest)
      if (!isRecursive) return full
      return `${prefix}${bin} ${GREP_AUTO_EXCLUDES}${rest}`
    },
  )
}

export async function podExec(
  workspaceRoot: string,
  params: { command?: string; cwd?: string; timeout?: number },
): Promise<PodOpResult> {
  const rawCommand = typeof params.command === 'string' ? params.command.trim() : ''
  if (!rawCommand) return { output: 'command is required.', isError: true }

  const cwd = resolveConfinedPath(params.cwd || '.', workspaceRoot)
  // Models occasionally pass seconds (e.g. 30, 120, 240) into the millisecond `timeout` field.
  // Normalize values <= 600 as seconds so commands are never insta-killed at 30ms–240ms.
  const rawTimeout = typeof params.timeout === 'number' && Number.isFinite(params.timeout) && params.timeout > 0 ? params.timeout : undefined
  const normalizedMs = rawTimeout !== undefined ? (rawTimeout <= 600 ? rawTimeout * 1000 : rawTimeout) : DEFAULT_TIMEOUT_MS
  const timeoutMs = Math.min(Math.max(Math.floor(normalizedMs), 1_000), MAX_TIMEOUT_MS)

  const isWin = process.platform === 'win32'
  const shell = detectPodShell()
  const command = shell.kind === 'powershell' ? rawCommand : guardSlowRecursiveGrep(rawCommand)
  // Strip pod-agent's own secrets from the child environment so commands inside
  // the workspace cannot read POD_TOKEN or host credentials.
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  delete childEnv.POD_TOKEN
  delete childEnv.ANTHROPIC_API_KEY
  delete childEnv.OPENAI_API_KEY
  delete childEnv.GEMINI_API_KEY
  childEnv.WORKSPACE_ROOT = workspaceRoot
  if (shell.kind === 'git-bash') {
    childEnv.MSYS_NO_PATHCONV = '1'
    childEnv.MSYS2_ARG_CONV_EXCL = '*'
  }

  const psCommand = `$ProgressPreference = 'SilentlyContinue'\n${command}`
  const child =
    shell.kind === 'powershell'
      ? spawn(shell.bin, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCommand], {
          cwd,
          env: childEnv,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : shell.kind === 'git-bash'
        ? spawn(shell.bin, ['-lc', command], {
            cwd,
            env: childEnv,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(shell.bin, ['-lc', command], {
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
