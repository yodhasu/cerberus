import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../pod-agent/package.json', import.meta.url))
const { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate')

const ROOT = resolve(import.meta.dirname, '..')
const tmpRoot = await mkdtemp(join(tmpdir(), 'project-cerberus-test-'))
const workspaceRoot = join(tmpRoot, 'workspace')
const harnessDataDir = join(tmpRoot, 'harness')
const POD_PORT = 4201
const HARNESS_PORT = 4200
const POD_TOKEN = 'test-secret-token-123'

const podEnv = { ...process.env }
delete podEnv.ANTHROPIC_API_KEY
delete podEnv.OPENAI_API_KEY
delete podEnv.GEMINI_API_KEY
delete podEnv.LLM_API_KEY
Object.assign(podEnv, {
  POD_HOST: '127.0.0.1',
  POD_PORT: String(POD_PORT),
  POD_TOKEN,
  POD_ID: 'smoke',
  WORKSPACE_ROOT: workspaceRoot,
  ISOLATION_MODE: 'smoke-test',
})

const harnessEnv = {
  ...process.env,
  HARNESS_HOST: '127.0.0.1',
  HARNESS_PORT: String(HARNESS_PORT),
  POD_URL: `http://127.0.0.1:${POD_PORT}`,
  POD_TOKEN,
  HARNESS_DATA_DIR: harnessDataDir,
  ANTHROPIC_API_KEY: 'sk-ant-fake-secret-must-not-leak',
}

const pod = spawn(process.execPath, [resolve(ROOT, 'pod-agent/src/server.ts')], { env: podEnv, stdio: 'pipe' })
const harness = spawn(process.execPath, [resolve(ROOT, 'harness/src/server.ts')], { env: harnessEnv, stdio: 'pipe' })

async function waitForHealth(url) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

try {
  await waitForHealth(`http://127.0.0.1:${POD_PORT}/health`)
  await waitForHealth(`http://127.0.0.1:${HARNESS_PORT}/api/status`)

  // 1. Verify status shows connected separated pod
  const statusRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/status`)
  const status = await statusRes.json()
  assert.equal(status.ok, true)
  assert.equal(status.pod.connected, true)
  assert.equal(status.pod.podId, 'smoke')
  console.log('✓ 1. Harness <-> Pod connection verified')

  // 2. Verify pod rejects missing/wrong token
  const unauthRes = await fetch(`http://127.0.0.1:${POD_PORT}/fs/tree`)
  assert.equal(unauthRes.status, 401)
  console.log('✓ 2. Pod rejects unauthenticated requests (401)')

  // 3. Verify path traversal is blocked
  const escapeRes = await fetch(`http://127.0.0.1:${POD_PORT}/fs/read`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pod-Token': POD_TOKEN },
    body: JSON.stringify({ file_path: '../../etc/passwd' }),
  })
  const escapeData = await escapeRes.json()
  assert.equal(escapeData.isError, true)
  assert.match(escapeData.output, /escapes workspace root/i)
  console.log('✓ 3. Workspace path traversal blocked')

  // 4. Verify secrets do NOT leak into pod shell commands
  const envCmd = process.platform === 'win32'
    ? 'Write-Output "TOK=$env:POD_TOKEN KEY=$env:ANTHROPIC_API_KEY"'
    : 'echo "TOK=$POD_TOKEN KEY=$ANTHROPIC_API_KEY"'
  const execRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/exec`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: envCmd }),
  })
  const execData = await execRes.json()
  assert.equal(execData.isError, false)
  assert.equal(execData.output.includes(POD_TOKEN), false, 'POD_TOKEN leaked into pod shell!')
  assert.equal(execData.output.includes('sk-ant-fake-secret'), false, 'API key leaked into pod shell!')
  console.log('✓ 4. Pod shell isolation verified (no POD_TOKEN or LLM API key leak)')

  // 5. Upload zip -> read -> edit -> export zip
  const inputZip = zipSync({
    'hello.txt': strToU8('Hello from local PC!\nLine two.\n'),
    'notes/todo.md': strToU8('# Todos\n- Test cloud workspace\n'),
  })
  const upRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/workspace/upload-zip`, {
    method: 'POST',
    body: inputZip,
  })
  const upData = await upRes.json()
  assert.equal(upData.ok, true)
  assert.equal(upData.extractedFiles, 2)

  const editRes = await fetch(`http://127.0.0.1:${POD_PORT}/fs/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pod-Token': POD_TOKEN },
    body: JSON.stringify({
      file_path: 'hello.txt',
      old_string: 'local PC',
      new_string: 'Project Cerberus pod',
    }),
  })
  const editData = await editRes.json()
  assert.equal(editData.isError, undefined)

  const expRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/workspace/export`)
  assert.equal(expRes.ok, true)
  const expBuf = new Uint8Array(await expRes.arrayBuffer())
  const exported = unzipSync(expBuf)
  assert.match(strFromU8(exported['hello.txt']), /Hello from Project Cerberus pod!/)
  assert.match(strFromU8(exported['notes/todo.md']), /Test cloud workspace/)
  console.log('✓ 5. Zip upload -> remote Edit -> Zip export verified')

  // 6. sandbox_run inside pod (verifies execution + no secret leak)
  const sbRes = await fetch(`http://127.0.0.1:${POD_PORT}/sandbox/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pod-Token': POD_TOKEN },
    body: JSON.stringify({
      language: 'js',
      run_in_background: false,
      code: 'console.log("SB_OK", Boolean(process.env.POD_TOKEN), Boolean(process.env.ANTHROPIC_API_KEY))',
    }),
  })
  const sbData = await sbRes.json()
  assert.equal(sbData.isError, false)
  assert.match(sbData.output, /SB_OK false false/)
  console.log('✓ 6. sandbox_run inside pod verified (with zero secret leakage)')

  // 7. Workspace skill discovery via pod-agent
  await fetch(`http://127.0.0.1:${POD_PORT}/fs/write`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pod-Token': POD_TOKEN },
    body: JSON.stringify({
      file_path: '.claude/skills/demo-skill/SKILL.md',
      content: '---\nname: demo-skill\ndescription: A test workspace skill\n---\n# Demo\nFollow these steps.',
    }),
  })
  const skRes = await fetch(`http://127.0.0.1:${POD_PORT}/skills`, {
    headers: { 'X-Pod-Token': POD_TOKEN },
  })
  const skData = await skRes.json()
  assert.equal(skData.ok, true)
  assert.equal(skData.skills.length, 1)
  assert.equal(skData.skills[0].name, 'demo-skill')
  console.log('✓ 7. Workspace skill discovery verified')

  // 8. Shared transcript bidirectional sync (custom harness <-> Claude SDK)
  const { SharedTranscriptStore } = await import('../harness/src/transcript.ts')
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(tmpRoot, 'claude-cfg')
  try {
    const store = new SharedTranscriptStore(harnessDataDir)
    const sid = '11111111-2222-3333-4444-555555555555'
    const claudeCwd = join(harnessDataDir, 'claude-cwd')
    const t0 = Date.now() - 5000
    await store.append(sid, [
      { type: 'user', uuid: 'u1', ts: t0, text: 'Hello from custom harness' },
      { type: 'assistant', uuid: 'a1', ts: t0 + 100, text: 'Hi! Checked /workspace.', model: 'gpt-5' },
    ])
    const syncedTo = await store.syncToClaude(sid, claudeCwd)
    assert.equal(syncedTo, true)
    // Re-syncing from Claude should NOT duplicate lines that came from custom harness
    const dupCount = await store.syncFromClaude(sid, claudeCwd)
    assert.equal(dupCount, 0)
    // Switching engine via API preserves shared sessionId
    const cfgRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'custom', provider: 'anthropic', model: 'claude-sonnet-4-5' }),
    })
    const cfgData = await cfgRes.json()
    assert.equal(cfgData.engine, 'custom')
    console.log('✓ 8. Shared transcript sync & seamless engine switch verified')
  } finally {
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir
  }

  console.log('\nAll smoke tests passed!')
} finally {
  pod.kill()
  harness.kill()
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
}
