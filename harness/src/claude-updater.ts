import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { chmod, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// Keeps the Claude Code CLI binary used by @anthropic-ai/claude-agent-sdk up to date on every startup.
// Resolution order (highest version wins):
//   1. Cached auto-updated binary in `HARNESS_DATA_DIR/claude-cli/<version>/` (persistent Docker volume)
//   2. System-installed Claude Code CLI (`~/.local/bin/claude(.exe)` or on PATH)
//   3. Bundled binary shipped with `@anthropic-ai/claude-agent-sdk-<platform>-<arch>`
// On every startup, checks npm for a newer SDK platform binary; if available, downloads + verifies SHA-512
// + extracts + smoke-tests `--version` and swaps `active.json`. On any failure, reuses the previous version.

const REGISTRY_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 300_000
const SMOKE_TIMEOUT_MS = 10_000

type ActiveRecord = {
  version: string
  cliVersion?: string
  path: string
  updatedAt: string
}

type RegistryLatest = {
  version?: string
  dist?: {
    tarball?: string
    integrity?: string
  }
}

export type UpdateResult = {
  path: string | undefined
  version: string | undefined
  updated: boolean
  skipped?: string
  error?: string
}

let activePathCache: string | undefined

const exeName = () => (process.platform === 'win32' ? 'claude.exe' : 'claude')

function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false
  try {
    const report = (process.report as { getReport?: () => { header?: { glibcVersionRuntime?: string } } } | undefined)?.getReport?.()
    if (report?.header && 'glibcVersionRuntime' in report.header) {
      return !report.header.glibcVersionRuntime
    }
  } catch {
    // ignore
  }
  return false
}

function platformPackageName(): string {
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`
  return isMuslLinux() ? `${base}-musl` : base
}

function bundledSdkVersion(): string | undefined {
  const candidates: string[] = []
  try {
    const req = createRequire(import.meta.url)
    candidates.push(join(dirname(req.resolve('@anthropic-ai/claude-agent-sdk')), 'package.json'))
  } catch {
    // ignore
  }
  candidates.push(new URL('../node_modules/@anthropic-ai/claude-agent-sdk/package.json', import.meta.url).pathname)
  for (const raw of candidates) {
    const p = process.platform === 'win32' ? raw.replace(/^\/([A-Za-z]:)/, '$1') : raw
    try {
      const pkg = JSON.parse(readFileSync(p, 'utf8')) as { version?: string }
      if (typeof pkg.version === 'string') return pkg.version
    } catch {
      // try next candidate
    }
  }
  return undefined
}

function resolveBundledPath(fallback?: string): string | undefined {
  if (fallback) return fallback
  try {
    return createRequire(import.meta.url).resolve(`${platformPackageName()}/${exeName()}`)
  } catch {
    return undefined
  }
}

function findSystemClaudePath(): string | undefined {
  const exe = exeName()
  const candidates = [
    join(homedir(), '.local', 'bin', exe),
    ...(process.platform === 'win32'
      ? [join(process.env.LOCALAPPDATA ?? '', 'Programs', 'claude', exe)]
      : ['/usr/local/bin/claude', '/opt/homebrew/bin/claude']),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const full = join(dir, exe)
    if (existsSync(full)) return full
  }
  return undefined
}

function probeCliVersionSync(binPath: string): string | undefined {
  try {
    const out = execFileSync(binPath, ['--version'], { timeout: 3_000, windowsHide: true, encoding: 'utf8' })
    const m = /(\d+\.\d+\.\d+)/.exec(out)
    return m?.[1]
  } catch {
    return undefined
  }
}

function parseSemver(v: string | undefined): [number, number, number] | null {
  if (!v) return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareRelease(a: string | undefined, b: string | undefined): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  const aIsSdk = pa[0] === 0
  const bIsSdk = pb[0] === 0
  if (aIsSdk !== bIsSdk) {
    return pa[2] - pb[2]
  }
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!
  }
  return 0
}

function readActiveRecord(storeDir: string): ActiveRecord | undefined {
  try {
    const raw = readFileSync(join(storeDir, 'active.json'), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ActiveRecord>
    if (typeof parsed.version === 'string' && typeof parsed.path === 'string' && existsSync(parsed.path)) {
      return {
        version: parsed.version,
        cliVersion: typeof parsed.cliVersion === 'string' ? parsed.cliVersion : undefined,
        path: parsed.path,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      }
    }
  } catch {
    // ignore missing or corrupt pointer file
  }
  return undefined
}

function runExec(cmd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr.trim() || err.message).split('\n')[0]))
      resolve(stdout.trim())
    })
  })
}

async function downloadAndVerify(url: string, dest: string, integrity: string | undefined): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`download HTTP ${res.status}`)
  if (!res.body) throw new Error('empty download body')
  const hash = integrity?.startsWith('sha512-') ? createHash('sha512') : undefined
  const fh = await open(dest, 'w')
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (hash) hash.update(chunk)
      await fh.write(chunk)
    }
  } finally {
    await fh.close()
  }
  if (hash && integrity) {
    const expected = integrity.slice('sha512-'.length)
    const actual = hash.digest('base64')
    if (actual !== expected) throw new Error('integrity mismatch (sha512)')
  }
}

async function pruneOldVersions(storeDir: string, keep: Set<string>) {
  try {
    const entries = await readdir(storeDir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      if (ent.name.startsWith('.tmp-')) continue
      if (keep.has(ent.name)) continue
      await rm(join(storeDir, ent.name), { recursive: true, force: true }).catch(() => {})
    }
  } catch {
    // best effort
  }
}

export function getActiveClaudePath(): string | undefined {
  return activePathCache && existsSync(activePathCache) ? activePathCache : undefined
}

export function resolveInitialClaudePath(dataDir: string, bundledPath?: string): { path: string | undefined; version: string | undefined } {
  const storeDir = join(dataDir, 'claude-cli')
  const candidates: Array<{ path: string; version: string | undefined }> = []

  const bundled = resolveBundledPath(bundledPath)
  const bundledVer = bundledSdkVersion()
  if (bundled) candidates.push({ path: bundled, version: bundledVer })

  const active = readActiveRecord(storeDir)
  if (active) candidates.push({ path: active.path, version: active.version })

  const systemBin = findSystemClaudePath()
  if (systemBin && systemBin !== bundled) {
    const sysVer = probeCliVersionSync(systemBin)
    if (sysVer) candidates.push({ path: systemBin, version: sysVer })
  }

  let best: { path: string | undefined; version: string | undefined } = { path: bundled, version: bundledVer }
  for (const c of candidates) {
    if (!best.path || compareRelease(c.version, best.version) > 0) {
      best = c
    }
  }
  activePathCache = best.path
  return best
}

export async function ensureClaudeUpdated(opts: {
  dataDir: string
  bundledPath?: string
  disabled?: boolean
  log?: (msg: string) => void
  onUpdate?: (next: { path: string; version: string }) => void
}): Promise<UpdateResult> {
  const log = opts.log ?? ((msg: string) => console.log(`[claude-updater] ${msg}`))
  const storeDir = join(opts.dataDir, 'claude-cli')
  const current = resolveInitialClaudePath(opts.dataDir, opts.bundledPath)

  if (opts.disabled) {
    return { path: current.path, version: current.version, updated: false, skipped: 'disabled' }
  }

  const pkg = platformPackageName()
  const exe = exeName()
  const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`

  let latest: RegistryLatest
  try {
    const res = await fetch(registryUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    latest = (await res.json()) as RegistryLatest
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    log(`update check failed (${error}); reusing ${current.version ?? 'bundled'} (${current.path ?? 'default'})`)
    return { path: current.path, version: current.version, updated: false, error }
  }

  const latestVer = typeof latest.version === 'string' ? latest.version.trim() : ''
  const tarball = latest.dist?.tarball
  const integrity = latest.dist?.integrity

  if (!latestVer || !parseSemver(latestVer) || !tarball) {
    const error = 'invalid registry metadata'
    log(`update check failed (${error}); reusing ${current.version ?? 'bundled'}`)
    return { path: current.path, version: current.version, updated: false, error }
  }

  if (current.version && compareRelease(latestVer, current.version) <= 0) {
    log(`up to date (${current.version} at ${current.path ?? 'default'})`)
    return { path: current.path, version: current.version, updated: false }
  }

  const versionDir = join(storeDir, latestVer)
  const targetBin = join(versionDir, exe)
  const tmpDir = join(storeDir, `.tmp-${latestVer}-${process.pid}-${Date.now()}`)
  const prevActive = readActiveRecord(storeDir)

  try {
    log(`updating ${current.version ?? 'unknown'} -> ${latestVer} (${pkg})`)
    await mkdir(tmpDir, { recursive: true })

    let cliVer: string | undefined
    if (existsSync(targetBin) && (await stat(targetBin)).size > 0) {
      const verOut = await runExec(targetBin, ['--version'], SMOKE_TIMEOUT_MS)
      cliVer = /(\d+\.\d+\.\d+)/.exec(verOut)?.[1]
    } else {
      const tgzPath = join(tmpDir, 'pkg.tgz')
      await downloadAndVerify(tarball, tgzPath, integrity)
      await runExec('tar', ['-xzf', tgzPath, '-C', tmpDir, `package/${exe}`], DOWNLOAD_TIMEOUT_MS)

      const extracted = join(tmpDir, 'package', exe)
      if (!existsSync(extracted)) throw new Error(`missing package/${exe} in tarball`)
      if (process.platform !== 'win32') await chmod(extracted, 0o755)

      const verOut = await runExec(extracted, ['--version'], SMOKE_TIMEOUT_MS)
      if (!verOut) throw new Error('empty --version output')
      cliVer = /(\d+\.\d+\.\d+)/.exec(verOut)?.[1]

      await mkdir(versionDir, { recursive: true })
      try {
        await rename(extracted, targetBin)
      } catch {
        rmSync(targetBin, { force: true })
        renameSync(extracted, targetBin)
      }
      if (process.platform !== 'win32') await chmod(targetBin, 0o755)
    }

    const record: ActiveRecord = {
      version: latestVer,
      ...(cliVer ? { cliVersion: cliVer } : {}),
      path: targetBin,
      updatedAt: new Date().toISOString(),
    }
    const activeTmp = join(storeDir, `.active-${process.pid}.tmp`)
    await writeFile(activeTmp, JSON.stringify(record, null, 2), 'utf8')
    await rename(activeTmp, join(storeDir, 'active.json'))

    activePathCache = targetBin

    const keep = new Set([latestVer])
    if (prevActive?.version) keep.add(prevActive.version)
    await pruneOldVersions(storeDir, keep)

    opts.onUpdate?.({ path: targetBin, version: latestVer })
    log(`updated to ${latestVer} (${targetBin})`)
    return { path: targetBin, version: latestVer, updated: true }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    log(`update to ${latestVer} failed (${error}); reusing ${current.version ?? 'bundled'} (${current.path ?? 'default'})`)
    return { path: current.path, version: current.version, updated: false, error }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}
