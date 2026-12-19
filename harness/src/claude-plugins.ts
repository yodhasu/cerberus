import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export type PluginCapability = 'skills' | 'commands' | 'hooks' | 'mcp' | 'lsp'

export type InstalledClaudePlugin = {
  id: string
  name: string
  version?: string
  description?: string
  scope: string
  enabled: boolean
  installPath: string
  source: 'installed' | 'plugin-dir'
  capabilities: PluginCapability[]
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function detectCapabilities(installPath: string, manifest?: Record<string, unknown>, id = ''): PluginCapability[] {
  const caps = new Set<PluginCapability>()
  if (existsSync(join(installPath, 'skills'))) caps.add('skills')
  if (existsSync(join(installPath, 'commands'))) caps.add('commands')
  if (existsSync(join(installPath, 'hooks')) || manifest?.hooks) caps.add('hooks')
  if (existsSync(join(installPath, '.mcp.json')) || manifest?.mcpServers) caps.add('mcp')
  if (manifest?.lspServers || /lsp/i.test(id) || /lsp/i.test(basename(installPath))) caps.add('lsp')
  return [...caps]
}

function readPluginManifest(installPath: string): Record<string, unknown> | undefined {
  return (
    readJsonSafe<Record<string, unknown>>(join(installPath, '.claude-plugin', 'plugin.json')) ??
    readJsonSafe<Record<string, unknown>>(join(installPath, 'plugin.json')) ??
    undefined
  )
}

export function getClaudeConfigDirs(): string[] {
  const dirs: string[] = []
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim()
  if (envDir) dirs.push(resolve(envDir))
  const homeDir = resolve(join(homedir(), '.claude'))
  if (!dirs.some((d) => d.toLowerCase() === homeDir.toLowerCase())) {
    dirs.push(homeDir)
  }
  return dirs
}

/**
 * Discovers installed & enabled Claude Code plugins from:
 * 1. `$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json` (and `~/.claude` fallback) + `settings.json` (`enabledPlugins`)
 * 2. `CLAUDE_CODE_PLUGIN_DIRS` (from process env or `settings.json` `env.CLAUDE_CODE_PLUGIN_DIRS`)
 */
export function discoverClaudePlugins(): InstalledClaudePlugin[] {
  const claudeDirs = getClaudeConfigDirs()
  const results: InstalledClaudePlugin[] = []
  const seenPaths = new Set<string>()
  const seenIds = new Set<string>()
  const envPluginDirValues: string[] = [process.env.CLAUDE_CODE_PLUGIN_DIRS || '']

  for (const claudeDir of claudeDirs) {
    const settings = readJsonSafe<{
      enabledPlugins?: Record<string, boolean>
      env?: Record<string, string>
    }>(join(claudeDir, 'settings.json'))
    if (settings?.env?.CLAUDE_CODE_PLUGIN_DIRS) {
      envPluginDirValues.push(settings.env.CLAUDE_CODE_PLUGIN_DIRS)
    }
    const installed = readJsonSafe<{
      plugins?: Record<
        string,
        Array<{
          scope?: string
          installPath?: string
          version?: string
        }>
      >
    }>(join(claudeDir, 'plugins', 'installed_plugins.json'))

    const enabledMap = settings?.enabledPlugins ?? {}

    for (const [id, entries] of Object.entries(installed?.plugins ?? {})) {
      if (seenIds.has(id) || !Array.isArray(entries) || entries.length === 0) continue
      // Prefer user-scoped install, fallback to last entry
      const chosen = entries.find((e) => e.scope === 'user' && e.installPath && existsSync(e.installPath))
        ?? [...entries].reverse().find((e) => e.installPath && existsSync(e.installPath))
      if (!chosen?.installPath) continue
      const absPath = resolve(chosen.installPath)
      if (seenPaths.has(absPath.toLowerCase())) continue
      seenPaths.add(absPath.toLowerCase())
      seenIds.add(id)

      const manifest = readPluginManifest(absPath)
      const enabled = id in enabledMap ? enabledMap[id] === true : true
      const name =
        (typeof manifest?.name === 'string' && manifest.name.trim()) ||
        id.split('@')[0] ||
        basename(absPath)
      const description =
        typeof manifest?.description === 'string' && manifest.description.trim()
          ? manifest.description.trim()
          : undefined
      const version =
        chosen.version || (typeof manifest?.version === 'string' ? manifest.version : undefined)

      results.push({
        id,
        name,
        version,
        description,
        scope: chosen.scope || 'user',
        enabled,
        installPath: absPath,
        source: 'installed',
        capabilities: detectCapabilities(absPath, manifest, id),
      })
    }
  }

  // Also discover local plugin directories declared via CLAUDE_CODE_PLUGIN_DIRS
  const rawDirs = envPluginDirValues
    .filter(Boolean)
    .join(process.platform === 'win32' ? ';' : ':')

  const sep = process.platform === 'win32' ? /[;,]/ : /[:,]/
  for (const raw of rawDirs.split(sep)) {
    const trimmed = raw.trim()
    if (!trimmed || !existsSync(trimmed)) continue
    const absPath = resolve(trimmed)
    if (seenPaths.has(absPath.toLowerCase())) continue
    seenPaths.add(absPath.toLowerCase())

    const manifest = readPluginManifest(absPath)
    const name =
      (typeof manifest?.name === 'string' && manifest.name.trim()) || basename(absPath)
    const description =
      typeof manifest?.description === 'string' && manifest.description.trim()
        ? manifest.description.trim()
        : undefined
    const version = typeof manifest?.version === 'string' ? manifest.version : undefined

    results.push({
      id: `${name}@local-dir`,
      name,
      version,
      description,
      scope: 'local-dir',
      enabled: true,
      installPath: absPath,
      source: 'plugin-dir',
      capabilities: detectCapabilities(absPath, manifest, name),
    })
  }

  return results.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
}

/**
 * Returns local plugin configs for `CLAUDE_CODE_PLUGIN_DIRS` entries so Claude SDK
 * loads them explicitly even when env vars weren't inherited by the harness process.
 */
export function getLocalDirPluginsForSdk(): Array<{ type: 'local'; path: string }> {
  return discoverClaudePlugins()
    .filter((p) => p.enabled && p.source === 'plugin-dir' && existsSync(p.installPath))
    .map((p) => ({ type: 'local' as const, path: p.installPath }))
}

function expandPluginRoot(val: string, pluginRoot: string): string {
  return val.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot)
}

/**
 * Reads `.mcp.json` servers declared by enabled Claude Code plugins so non-Claude tiers
 * (e.g. DeepSeek Flash via McpHub) can also invoke plugin MCP servers.
 */
export function discoverClaudePluginMcpServers(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  for (const plugin of discoverClaudePlugins()) {
    if (!plugin.enabled) continue
    const mcpFile = join(plugin.installPath, '.mcp.json')
    const parsed = readJsonSafe<{ mcpServers?: Record<string, Record<string, unknown>> }>(mcpFile)
    if (!parsed?.mcpServers || typeof parsed.mcpServers !== 'object') continue
    for (const [serverName, raw] of Object.entries(parsed.mcpServers)) {
      if (!raw || typeof raw !== 'object') continue
      const clone: Record<string, unknown> = { ...raw }
      if (typeof clone.command === 'string') {
        clone.command = expandPluginRoot(clone.command, plugin.installPath)
      }
      if (Array.isArray(clone.args)) {
        clone.args = clone.args.map((a) => (typeof a === 'string' ? expandPluginRoot(a, plugin.installPath) : a))
      }
      if (typeof clone.cwd === 'string') {
        clone.cwd = expandPluginRoot(clone.cwd, plugin.installPath)
      }
      if (typeof clone.url === 'string') {
        clone.url = expandPluginRoot(clone.url, plugin.installPath)
      }
      if (clone.env && typeof clone.env === 'object') {
        const nextEnv: Record<string, string> = {}
        for (const [k, v] of Object.entries(clone.env as Record<string, unknown>)) {
          nextEnv[k] = typeof v === 'string' ? expandPluginRoot(v, plugin.installPath) : String(v)
        }
        clone.env = nextEnv
      }
      out[serverName] = clone
    }
  }
  return out
}
