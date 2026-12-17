import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { resolveConfinedPath } from './fs-ops.ts'

const MAX_UPLOAD_FILES = Math.max(10_000, Number(process.env.MAX_UPLOAD_FILES || 100_000))
const MAX_EXPORT_BYTES = 500 * 1024 * 1024 // 500 MB safety cap

/**
 * Safely extracts a ZIP buffer into workspaceRoot (or an optional target subdir).
 * Blocks zip-slip path traversal and strips __MACOSX metadata.
 */
export async function extractZipToWorkspace(
  workspaceRoot: string,
  zipBuf: Buffer,
  targetSubdir = '.',
): Promise<{ extractedFiles: number; totalBytes: number }> {
  const baseDir = resolveConfinedPath(targetSubdir, workspaceRoot)
  await mkdir(baseDir, { recursive: true })

  const entries = unzipSync(new Uint8Array(zipBuf))
  const names = Object.keys(entries)
  if (names.length > MAX_UPLOAD_FILES) {
    throw new Error(`Archive contains too many entries (${names.length}, max ${MAX_UPLOAD_FILES}).`)
  }

  let extractedFiles = 0
  let totalBytes = 0
  const createdDirs = new Set<string>()

  for (const rawName of names) {
    const clean = rawName.replaceAll('\\', '/').replace(/^\/+/, '')
    if (!clean || clean.endsWith('/') || clean.startsWith('__MACOSX/') || clean.includes('/__MACOSX/')) {
      continue
    }
    const dest = resolveConfinedPath(join(targetSubdir, clean), workspaceRoot)
    const data = entries[rawName]!
    const dir = dirname(dest)
    if (!createdDirs.has(dir)) {
      await mkdir(dir, { recursive: true })
      createdDirs.add(dir)
    }
    await writeFile(dest, data)
    extractedFiles++
    totalBytes += data.byteLength
  }

  return { extractedFiles, totalBytes }
}

/**
 * Writes a single uploaded file into workspaceRoot.
 */
export async function saveFileToWorkspace(
  workspaceRoot: string,
  relPath: string,
  buf: Buffer,
): Promise<{ path: string; bytes: number }> {
  const dest = resolveConfinedPath(relPath, workspaceRoot)
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, buf)
  return { path: relative(resolve(workspaceRoot), dest).replaceAll('\\', '/'), bytes: buf.byteLength }
}

/**
 * Packs the entire workspace into a ZIP buffer for download/export.
 */
export async function exportWorkspaceZip(workspaceRoot: string): Promise<Buffer> {
  const root = resolve(workspaceRoot)
  const files: Record<string, Uint8Array> = {}
  let totalBytes = 0

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.name === '.DS_Store') continue
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        await walk(full)
      } else if (e.isFile()) {
        const st = await stat(full).catch(() => null)
        if (!st) continue
        totalBytes += st.size
        if (totalBytes > MAX_EXPORT_BYTES) {
          throw new Error(`Workspace exceeds ${Math.round(MAX_EXPORT_BYTES / 1024 / 1024)} MB export limit.`)
        }
        const rel = relative(root, full).replaceAll('\\', '/')
        const buf = await readFile(full)
        files[rel] = new Uint8Array(buf)
      }
    }
  }

  await walk(root)
  const zipped = zipSync(files, { level: 6 })
  return Buffer.from(zipped)
}
