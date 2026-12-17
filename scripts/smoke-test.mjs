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
  RELAY_PREWARM: '0',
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
  const envCmd = status.pod.shell === 'powershell'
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
  const wsSkills = skData.skills.filter((s) => s.scope === 'workspace')
  assert.equal(wsSkills.length, 1)
  assert.equal(wsSkills[0].name, 'demo-skill')
  assert.equal(skData.skills.some((s) => s.name === 'playwright-cli'), true)
  console.log('✓ 7. Workspace & builtin skill discovery verified')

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

    // 9. Relay mode: config, bounce guard, external trace log, persona file
    const { RelayProgressGuard } = await import('../harness/src/relay-loop.ts')
    const { RelayLogStore } = await import('../harness/src/relay-log.ts')
    const { readOutputPersona } = await import('../harness/src/relay-config.ts')

    const guard = new RelayProgressGuard(3)
    assert.equal(guard.checkAndAcceptHandover('tier1', 'tier1').ok, false, 'Self-handover must be blocked')
    assert.equal(guard.checkAndAcceptHandover('tier1', 'tier2').ok, true, 'tier1 -> tier2 allowed')
    assert.equal(guard.checkAndAcceptHandover('tier2', 'tier1').ok, false, 'Blind tier2 -> tier1 bounce must be blocked')
    assert.equal(guard.checkAndAcceptHandover('tier2', 'tier3').ok, true, 'tier2 -> tier3 pass-through allowed')
    guard.recordWorkTool('Edit', { file_path: 'src/prompt.ts' }, true)
    assert.equal(guard.checkAndAcceptHandover('tier3', 'tier2').ok, true, 'Progress-gated tier3 -> tier2 allowed')
    assert.equal(guard.checkAndAcceptHandover('tier2', 'tier1').ok, false, 'Handover limit (3) must be enforced')

    // Unlimited hops mode (maxHandovers = 0): allows unlimited progress-gated hops, still blocks blind bounces
    const unlimitedGuard = new RelayProgressGuard(0)
    assert.equal(unlimitedGuard.checkAndAcceptHandover('tier1', 'tier2').ok, true)
    assert.equal(unlimitedGuard.checkAndAcceptHandover('tier2', 'tier1').ok, false, 'Blind bounce still blocked in unlimited mode')
    for (let i = 0; i < 8; i++) {
      unlimitedGuard.recordWorkTool('Edit', { file_path: `f${i}.ts` }, true)
      assert.equal(unlimitedGuard.checkAndAcceptHandover(i % 2 === 0 ? 'tier2' : 'tier3', i % 2 === 0 ? 'tier3' : 'tier2').ok, true)
    }

    const relayLog = new RelayLogStore(harnessDataDir)
    await relayLog.append(sid, { kind: 'user_task', turnId: 't1', text: 'Diagnose prompt issue' })
    await relayLog.append(sid, { kind: 'handover', turnId: 't1', from: 'tier1', to: 'tier2', brief: 'Needs code edit', artifacts: ['a.ts'] })
    await relayLog.append(sid, { kind: 'finish', turnId: 't1', from: 'tier2', whatToSay: 'Fixed prompt', bubbleCount: 2, reportPath: '.cerberus/reports/fix.md' })
    const logText = await relayLog.queryFormatted(sid, { tail: 10 })
    assert.match(logText, /HANDOVER tier1 -> tier2/)
    const digest = await relayLog.buildSessionDigest(sid, 5)
    assert.match(digest, /\.cerberus\/reports\/fix\.md/)

    const persona = await readOutputPersona(join(harnessDataDir, 'output-persona.md'))
    assert.match(persona, /---BUBBLE---/)

    const relaySwitchRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'relay' }),
    })
    const relaySwitch = await relaySwitchRes.json()
    assert.equal(relaySwitch.engine, 'relay')

    const statusRelay = await (await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/status`)).json()
    assert.equal(statusRelay.engine, 'relay')
    assert.equal(statusRelay.relay.units.tier1.model, 'haiku')
    assert.equal(statusRelay.relay.units.tier2.model, 'deepseek-flash')
    assert.equal(statusRelay.relay.units.tier3.model, 'opus')
    assert.equal(statusRelay.relay.units.output.model, 'gpt-6-luna')

    // Verify persistent /api/relay/settings save + masked API key + persona update
    const saveSetRes = await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/relay/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        engine: 'relay',
        maxHandoversPerTurn: 6,
        persona: 'Custom short vibey persona\n---BUBBLE---',
        units: {
          tier2: { apiKey: 'sk-deepseek-test-9999', reasoningEffort: 'high' },
          output: { apiKey: 'sk-openai-test-8888' },
        },
      }),
    })
    assert.equal((await saveSetRes.json()).ok, true)

    const getSet = await (await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/relay/settings`)).json()
    assert.equal(getSet.ok, true)
    assert.equal(getSet.maxHandoversPerTurn, 6)
    assert.match(getSet.persona, /Custom short vibey persona/)
    assert.equal(getSet.units.tier2.hasApiKey, true)
    assert.equal(getSet.units.tier2.apiKeyPreview, 'sk-d...9999')
    assert.equal(getSet.units.tier2.reasoningEffort, 'high')
    assert.equal(getSet.units.output.apiKeyPreview, 'sk-o...8888')
    console.log('✓ 9. 3-tier relay mode, progress-gated bounce guard, external trace log, persona & persistent settings API verified')

    // 10. Local folder workspace switching + directory browse + reset
    const { mkdir, writeFile } = await import('node:fs/promises')
    const externalRepo = join(tmpRoot, 'existing-local-repo')
    await mkdir(externalRepo, { recursive: true })
    await writeFile(join(externalRepo, 'marker.txt'), 'hello from existing local folder', 'utf8')

    const browseRes = await (await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/workspace/browse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: tmpRoot }),
    })).json()
    assert.equal(browseRes.ok, true)
    assert.equal(browseRes.dirs.some((d) => d.name === 'existing-local-repo'), true)

    const swRes = await (await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/workspace/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: externalRepo }),
    })).json()
    assert.equal(swRes.ok, true)
    assert.equal(swRes.workspaceRoot, externalRepo)
    assert.equal(swRes.recentWorkspaces.includes(externalRepo), true)

    const readExt = await (await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/files/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: 'marker.txt', raw: true }),
    })).json()
    assert.equal(readExt.output, 'hello from existing local folder')

    const resetWs = await (await fetch(`http://127.0.0.1:${HARNESS_PORT}/api/workspace/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    })).json()
    assert.equal(resetWs.ok, true)
    assert.equal(resetWs.isDefault, true)
    console.log('✓ 10. Local folder workspace switching, directory browser & reset verified')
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
