import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { PodOpResult } from './fs-ops.ts'

export type SandboxLanguage = 'js' | 'ts' | 'python' | 'powershell' | 'bash' | 'rust' | 'c'

const LANGUAGES: readonly SandboxLanguage[] = ['js', 'ts', 'python', 'powershell', 'bash', 'rust', 'c']
const DEFAULT_TIMEOUT_MS = 600_000
const MAX_TIMEOUT_MS = 3_600_000
const DEFAULT_GRACE_MS = 2_000
const MAX_BUFFER_CHARS = 512_000

function extForLanguage(lang: SandboxLanguage): string {
  switch (lang) {
    case 'js': return '.mjs'
    case 'ts': return '.ts'
    case 'python': return '.py'
    case 'powershell': return '.ps1'
    case 'bash': return '.sh'
    case 'rust': return '.rs'
    case 'c': return '.c'
  }
}

function killProcessTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    // ignore
  }
}

function runCommandToPromise(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; onOutput: (text: string) => void },
): Promise<{ code: number; timedOut: boolean; spawnError?: string }> {
  return new Promise((done) => {
    let settled = false
    const finish = (code: number, timedOut = false, spawnError?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done({ code, timedOut, spawnError })
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (c: Buffer) => opts.onOutput(c.toString('utf8')))
    child.stderr.on('data', (c: Buffer) => opts.onOutput(c.toString('utf8')))
    child.on('error', (e) => {
      opts.onOutput(`[spawn error: ${cmd}] ${e.message}\n`)
      finish(1, false, e.message)
    })
    child.on('close', (code) => finish(code ?? 0))

    const timer = setTimeout(() => {
      killProcessTree(child)
      finish(124, true)
    }, opts.timeoutMs)
  })
}

async function resolveExecSpec(
  lang: SandboxLanguage,
  scriptPath: string,
  runDir: string,
  scriptArgs: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onOutput: (text: string) => void,
): Promise<{ ok: true; cmd: string; args: string[] } | { ok: false; error: string }> {
  const isWin = process.platform === 'win32'
  switch (lang) {
    case 'js':
    case 'ts':
      return { ok: true, cmd: process.execPath, args: [scriptPath, ...scriptArgs] }
    case 'python':
      return { ok: true, cmd: isWin ? 'python' : 'python3', args: [scriptPath, ...scriptArgs] }
    case 'powershell':
      return {
        ok: true,
        cmd: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...scriptArgs],
      }
    case 'bash':
      return { ok: true, cmd: isWin ? 'bash' : '/bin/bash', args: [scriptPath, ...scriptArgs] }
    case 'rust': {
      const binPath = join(runDir, isWin ? 'script.exe' : 'script')
      onOutput(`[compile] rustc ${scriptPath} -o ${binPath}\n`)
      const comp = await runCommandToPromise('rustc', [scriptPath, '-o', binPath], {
        cwd,
        env,
        timeoutMs: 120_000,
        onOutput,
      })
      if (comp.code !== 0) return { ok: false, error: `rustc compilation failed (exit ${comp.code})` }
      return { ok: true, cmd: binPath, args: scriptArgs }
    }
    case 'c': {
      const binPath = join(runDir, isWin ? 'script.exe' : 'script')
      onOutput(`[compile] gcc ${scriptPath} -o ${binPath}\n`)
      let comp = await runCommandToPromise('gcc', [scriptPath, '-o', binPath], {
        cwd,
        env,
        timeoutMs: 120_000,
        onOutput,
      })
      if (comp.spawnError) {
        onOutput(`[compile] gcc unavailable, trying clang\n`)
        comp = await runCommandToPromise('clang', [scriptPath, '-o', binPath], {
          cwd,
          env,
          timeoutMs: 120_000,
          onOutput,
        })
      }
      if (comp.code !== 0) return { ok: false, error: `C compilation failed (exit ${comp.code})` }
      return { ok: true, cmd: binPath, args: scriptArgs }
    }
  }
}

export async function podSandboxRun(
  workspaceRoot: string,
  params: {
    language?: string
    code?: string
    args?: string[]
    run_in_background?: boolean
    timeout_ms?: number
    description?: string
    mcp_bridge_url?: string
    mcp_bridge_token?: string
  },
): Promise<PodOpResult> {
  const rawLang = typeof params.language === 'string' ? params.language.trim().toLowerCase() : ''
  if (!LANGUAGES.includes(rawLang as SandboxLanguage)) {
    return { output: `Unsupported language "${rawLang}". Allowed: ${LANGUAGES.join(', ')}.`, isError: true }
  }
  const language = rawLang as SandboxLanguage
  const code = typeof params.code === 'string' ? params.code : ''
  if (!code.trim()) return { output: 'code is required.', isError: true }

  const scriptArgs = Array.isArray(params.args) ? params.args.filter((x): x is string => typeof x === 'string') : []
  const bg = params.run_in_background !== false
  const timeoutMs =
    typeof params.timeout_ms === 'number' && params.timeout_ms > 0
      ? Math.min(Math.floor(params.timeout_ms), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS
  const desc = typeof params.description === 'string' && params.description.trim() ? params.description.trim() : `${language} script`

  const root = resolve(workspaceRoot)
  const taskId = `sandbox-${randomUUID().slice(0, 8)}`
  const runDir = join(root, '.cloudworkspace', 'runs', taskId)
  await mkdir(runDir, { recursive: true })

  const scriptPath = join(runDir, `script${extForLanguage(language)}`)
  const logPath = join(runDir, 'output.log')
  const relLogPath = relative(root, logPath).replaceAll('\\', '/')
  await writeFile(scriptPath, code, 'utf8')

  const logStream = createWriteStream(logPath, { flags: 'a', encoding: 'utf8' })
  let outBuf = ''
  const appendOutput = (text: string) => {
    if (outBuf.length < MAX_BUFFER_CHARS) outBuf += text
    logStream.write(text)
  }

  // Strip pod-agent secrets; inject only the short-lived scoped MCP bridge if provided
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  delete childEnv.POD_TOKEN
  delete childEnv.ANTHROPIC_API_KEY
  delete childEnv.OPENAI_API_KEY
  delete childEnv.GEMINI_API_KEY
  delete childEnv.LLM_API_KEY
  childEnv.WORKSPACE_ROOT = root
  if (params.mcp_bridge_url && params.mcp_bridge_token) {
    childEnv.CLOUDWS_MCP_URL = params.mcp_bridge_url
    childEnv.CLOUDWS_MCP_TOKEN = params.mcp_bridge_token
    // Also set WAIFUFY_MCP_* aliases for compatibility with existing scripts
    childEnv.WAIFUFY_MCP_URL = params.mcp_bridge_url
    childEnv.WAIFUFY_MCP_TOKEN = params.mcp_bridge_token
  }

  const startedAt = Date.now()
  const spec = await resolveExecSpec(language, scriptPath, runDir, scriptArgs, root, childEnv, appendOutput)
  if (!spec.ok) {
    logStream.end(`\n[failed: ${spec.error}]\n`)
    return {
      output: `Compilation failed for ${language} script:\n${outBuf.trim() || spec.error}\n\nLog file: ${relLogPath}`,
      isError: true,
    }
  }

  const child = spawn(spec.cmd, spec.args, {
    cwd: root,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (c: Buffer) => appendOutput(c.toString('utf8')))
  child.stderr.on('data', (c: Buffer) => appendOutput(c.toString('utf8')))

  let settled = false
  let timedOut = false
  let exitCode = 0
  let resolveExit!: () => void
  const exitPromise = new Promise<void>((r) => {
    resolveExit = r
  })

  const cleanup = (codeNum: number) => {
    if (settled) return
    settled = true
    exitCode = codeNum
    clearTimeout(timer)
    const durationMs = Date.now() - startedAt
    const statusLabel = timedOut ? `timed out after ${timeoutMs}ms` : `exit ${codeNum}`
    logStream.end(`\n[${statusLabel} | ${durationMs}ms]\n`)
    resolveExit()
  }

  const timer = setTimeout(() => {
    timedOut = true
    killProcessTree(child)
    cleanup(124)
  }, timeoutMs)

  child.on('error', (e) => {
    appendOutput(`\n[spawn error] ${e.message}\n`)
    cleanup(1)
  })
  child.on('close', (codeNum) => cleanup(codeNum ?? 0))

  if (bg) {
    await Promise.race([exitPromise, new Promise<void>((r) => setTimeout(r, DEFAULT_GRACE_MS))])
    if (!settled) {
      const preview = outBuf.trim() ? `\nInitial output:\n${outBuf.slice(0, 1000).trim()}\n` : ''
      return {
        output:
          `Started background sandbox_run (${taskId}, ${language}): ${desc}\n` +
          `Status: running\n` +
          `Log file: ${relLogPath}\n` +
          `${preview}` +
          `Use Read({ file_path: ${JSON.stringify(relLogPath)} }) to inspect live output and final results.`,
      }
    }
  } else {
    await exitPromise
  }

  const header = timedOut
    ? `[timed out after ${timeoutMs}ms]\n`
    : exitCode !== 0
      ? `[exit code ${exitCode}]\n`
      : ''
  const combined = `${header}${outBuf.trim() || '(no output)'}\n\nLog file: ${relLogPath}`.trim()
  return {
    output: combined,
    isError: exitCode !== 0 || timedOut,
  }
}
