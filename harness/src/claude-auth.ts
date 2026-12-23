import { execFile, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { getActiveClaudePath } from './claude-updater.ts'

export type ClaudeAuthStatus = {
  loggedIn: boolean
  email?: string
  subscription?: string
  method?: string
  error?: string
}

/**
 * Resolves the bundled Claude executable shipped inside @anthropic-ai/claude-agent-sdk
 * (exact pattern from waifufy-code/link/src/auth.ts) — no separate global CLI install required.
 */
export function resolveClaudeExecutable(claudePath?: string): string {
  if (claudePath) return claudePath
  const updated = getActiveClaudePath()
  if (updated) return updated
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude'
  try {
    return createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${exe}`)
  } catch {
    return exe
  }
}

export function getClaudeAuthStatus(claudePath?: string): Promise<ClaudeAuthStatus> {
  const exe = resolveClaudeExecutable(claudePath)
  return new Promise((done) => {
    execFile(exe, ['auth', 'status', '--json'], { timeout: 10_000, windowsHide: true }, (err, stdout, stderr) => {
      try {
        const s = JSON.parse(stdout) as { loggedIn?: boolean; email?: string; subscriptionType?: string; authMethod?: string }
        return done({
          loggedIn: s.loggedIn === true,
          email: s.email,
          subscription: s.subscriptionType,
          method: s.authMethod,
        })
      } catch {
        const code = (err as NodeJS.ErrnoException | null)?.code
        const error =
          code === 'ENOENT'
            ? `Claude binary not found at ${exe}`
            : (stderr.trim() || err?.message || 'Claude returned no login status.').split('\n')[0]
        done({ loggedIn: false, error })
      }
    })
  })
}

export function startClaudeLogin(claudePath?: string): { ok: boolean; message: string } {
  const exe = resolveClaudeExecutable(claudePath)
  try {
    const child =
      process.platform === 'win32'
        ? spawn('cmd.exe', ['/c', 'start', '"Claude Code login"', 'cmd.exe', '/c', `""${exe}" auth login || pause"`], {
            detached: true,
            stdio: 'ignore',
            windowsVerbatimArguments: true,
          })
        : spawn(exe, ['auth', 'login'], { detached: true, stdio: 'ignore' })
    child.unref()
    return { ok: true, message: 'Started `claude auth login`. Complete login in the browser and click Refresh.' }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}
