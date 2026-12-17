#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const envFile = resolve(ROOT, '.env')
if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envFile)
  } catch {
    // ignore
  }
}

// Parse simple CLI flags:
//   cerberus                  -> boot pod + harness & open UI in browser
//   cerberus --no-open        -> boot without opening browser
//   cerberus --port 4200      -> custom harness port (pod = port + 1)
//   cerberus --dir <folder>   -> override starting workspace folder
//   cerberus --help           -> print usage
const args = process.argv.slice(2)
let openBrowser = true
let customPort
let customDir

for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '-h' || a === '--help') {
    console.log(`
CERBERUS SYSTEM // 3-Head Stateless Relay CLI

Usage:
  cerberus [options]

Options:
  --port <num>    Harness HTTP port (default: 4100, pod uses port + 1)
  --dir <path>    Start with a specific local workspace directory
  --no-open       Start services without opening the browser automatically
  -h, --help      Show this help message
`)
    process.exit(0)
  } else if (a === '--no-open') {
    openBrowser = false
  } else if (a === '--port' && args[i + 1]) {
    customPort = args[++i]
  } else if (a === '--dir' && args[i + 1]) {
    customDir = resolve(process.cwd(), args[++i])
  } else if (a && !a.startsWith('-') && !customDir) {
    customDir = resolve(process.cwd(), a)
  }
}

const harnessPort = String(customPort || process.env.HARNESS_PORT || '4100')
const podPort = String(customPort ? Number(customPort) + 1 : process.env.POD_PORT || '4101')
const podToken = process.env.POD_TOKEN || 'dev-pod-token'
const workspaceRoot = resolve(customDir || process.env.WORKSPACE_ROOT || resolve(ROOT, 'data/workspaces/default'))
const harnessDataDir = resolve(process.env.HARNESS_DATA_DIR || resolve(ROOT, 'data/harness'))
const uiUrl = `http://127.0.0.1:${harnessPort}`

function launchBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
  } catch {
    // ignore browser launch errors
  }
}

async function isHarnessUp(url) {
  try {
    const res = await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(1200) })
    return res.ok
  } catch {
    return false
  }
}

// If Cerberus is already running on this port, open UI cleanly instead of failing with EADDRINUSE
if (await isHarnessUp(uiUrl)) {
  console.log(`[cerberus] Already running at ${uiUrl}`)
  if (openBrowser) {
    console.log(`[cerberus] Opening ${uiUrl}...`)
    launchBrowser(uiUrl)
  }
  process.exit(0)
}

console.log(`\n  CERBERUS SYSTEM // 3-HEAD STATELESS RELAY`)
console.log(`  UI:   ${uiUrl}`)
console.log(`  Pod:  http://127.0.0.1:${podPort} (local-process)`)
console.log(`  Root: ${ROOT}\n`)

// Strip LLM API keys from pod-agent environment to enforce workspace/runtime separation
const podEnv = { ...process.env }
delete podEnv.LLM_API_KEY
delete podEnv.ANTHROPIC_API_KEY
delete podEnv.OPENAI_API_KEY
delete podEnv.DEEPSEEK_API_KEY
delete podEnv.GEMINI_API_KEY
delete podEnv.GOOGLE_API_KEY
podEnv.POD_PORT = podPort
podEnv.POD_HOST = '127.0.0.1'
podEnv.POD_TOKEN = podToken
podEnv.POD_ID = 'default'
podEnv.WORKSPACE_ROOT = workspaceRoot
podEnv.ISOLATION_MODE = 'local-process'

const harnessEnv = {
  ...process.env,
  HARNESS_PORT: harnessPort,
  HARNESS_HOST: '127.0.0.1',
  POD_URL: `http://127.0.0.1:${podPort}`,
  POD_TOKEN: podToken,
  HARNESS_DATA_DIR: harnessDataDir,
}

const pod = spawn(process.execPath, [resolve(ROOT, 'pod-agent/src/server.ts')], {
  cwd: ROOT,
  env: podEnv,
  stdio: 'inherit',
})

const harness = spawn(process.execPath, [resolve(ROOT, 'harness/src/server.ts')], {
  cwd: ROOT,
  env: harnessEnv,
  stdio: 'inherit',
})

if (openBrowser) {
  void (async () => {
    for (let i = 0; i < 60; i++) {
      if (await isHarnessUp(uiUrl)) {
        launchBrowser(uiUrl)
        return
      }
      await new Promise((r) => setTimeout(r, 200))
    }
  })()
}

let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  try {
    pod.kill()
  } catch {
    // ignore
  }
  try {
    harness.kill()
  } catch {
    // ignore
  }
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

pod.on('exit', (code) => {
  if (!shuttingDown) {
    console.log(`[cerberus] pod-agent exited (${code})`)
    shutdown()
  }
})
harness.on('exit', (code) => {
  if (!shuttingDown) {
    console.log(`[cerberus] harness exited (${code})`)
    shutdown()
  }
})
