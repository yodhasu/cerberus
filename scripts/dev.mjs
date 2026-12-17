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

const podPort = process.env.POD_PORT || '4101'
const harnessPort = process.env.HARNESS_PORT || '4100'
const podToken = process.env.POD_TOKEN || 'dev-pod-token'
const workspaceRoot = resolve(process.env.WORKSPACE_ROOT || resolve(ROOT, 'data/workspaces/default'))
const harnessDataDir = resolve(ROOT, 'data/harness')

// Intentionally strip LLM API keys from pod-agent's environment to enforce runtime/workspace separation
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

function shutdown() {
  pod.kill()
  harness.kill()
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

pod.on('exit', (code) => {
  console.log(`[dev] pod-agent exited (${code})`)
  harness.kill()
  process.exit(code ?? 0)
})
harness.on('exit', (code) => {
  console.log(`[dev] harness exited (${code})`)
  pod.kill()
  process.exit(code ?? 0)
})
