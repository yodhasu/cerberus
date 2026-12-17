import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultBaseUrlFor, streamProvider } from './providers/index.ts'
import type { ProviderKind } from './providers/types.ts'
import { resolveUnitApiKey, type RelayConfig } from './relay-config.ts'

export type ProtocolInputField = {
  key: string
  label: string
  type: 'text' | 'textarea' | 'file' | 'select'
  placeholder?: string
  required?: boolean
  options?: string[]
  defaultValue?: string
}

export type ProtocolDef = {
  id: string
  name: string
  description: string
  sourceSkill?: string
  inputs: ProtocolInputField[]
  promptTemplate: string
  createdAt: number
  updatedAt: number
}

function slugify(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || `proto-${randomUUID().slice(0, 6)}`
  )
}

export class ProtocolStore {
  readonly dir: string

  constructor(harnessDataDir: string) {
    this.dir = join(harnessDataDir, 'protocols')
  }

  private fileFor(id: string): string {
    const clean = id.replace(/[^a-zA-Z0-9_-]/g, '')
    if (!clean) throw new Error('Invalid protocol id')
    return join(this.dir, `${clean}.json`)
  }

  async list(): Promise<ProtocolDef[]> {
    if (!existsSync(this.dir)) return []
    const entries = await readdir(this.dir, { withFileTypes: true }).catch(() => [])
    const out: ProtocolDef[] = []
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue
      try {
        const raw = JSON.parse(await readFile(join(this.dir, e.name), 'utf8')) as ProtocolDef
        if (raw && raw.id && raw.name) out.push(raw)
      } catch {
        // skip malformed
      }
    }
    return out.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
  }

  async save(input: Partial<ProtocolDef> & { name: string; promptTemplate: string }): Promise<ProtocolDef> {
    await mkdir(this.dir, { recursive: true })
    const now = Date.now()
    const id = input.id?.trim() ? input.id.trim().replace(/[^a-zA-Z0-9_-]/g, '') : slugify(input.name)
    const file = this.fileFor(id)
    let createdAt = now
    if (existsSync(file)) {
      try {
        const prev = JSON.parse(await readFile(file, 'utf8')) as Partial<ProtocolDef>
        if (typeof prev.createdAt === 'number') createdAt = prev.createdAt
      } catch {
        // ignore
      }
    }
    const def: ProtocolDef = {
      id,
      name: input.name.trim(),
      description: (input.description || '').trim(),
      ...(input.sourceSkill?.trim() ? { sourceSkill: input.sourceSkill.trim() } : {}),
      inputs: Array.isArray(input.inputs) ? input.inputs : [],
      promptTemplate: input.promptTemplate.trim(),
      createdAt,
      updatedAt: now,
    }
    await writeFile(file, JSON.stringify(def, null, 2), 'utf8')
    return def
  }

  async remove(id: string): Promise<void> {
    const file = this.fileFor(id)
    if (existsSync(file)) await unlink(file)
  }
}

export async function generateProtocolWithModel(opts: {
  relayConfig: RelayConfig
  description?: string
  sessionTrace?: string
  availableSkills: Array<{ name: string; description: string; content?: string }>
  signal?: AbortSignal
}): Promise<Omit<ProtocolDef, 'id' | 'createdAt' | 'updatedAt'>> {
  // Try configured provider-api units in order (Output Unit first, then Tier 2, etc.)
  const candidates = [
    opts.relayConfig.units.output,
    opts.relayConfig.units.tier2,
    opts.relayConfig.units.tier1,
    opts.relayConfig.units.tier3,
  ].filter((u) => u.backend === 'provider-api' && Boolean(resolveUnitApiKey(u)))

  if (candidates.length === 0) {
    throw new Error('Configure a valid API key on Output Unit (OPENAI_API_KEY) or Tier 2 (DEEPSEEK_API_KEY) in Settings/.env to auto-generate protocols.')
  }

  const systemPrompt = [
    'You design reusable Cerberus System Protocols (automated skill/workflow runners with structured UI inputs).',
    'Return ONLY valid JSON (no markdown fences) matching this exact schema:',
    '{',
    '  "name": "Short Protocol Name",',
    '  "description": "One-sentence summary of what this automation does",',
    '  "sourceSkill": "optional skill name if relevant",',
    '  "inputs": [',
    '    { "key": "snake_case_key", "label": "Human Label", "type": "text|textarea|file|select", "placeholder": "...", "required": true, "options": ["only for select"] }',
    '  ],',
    '  "promptTemplate": "Detailed step-by-step directive for Cerberus using {{key}} placeholders for every input."',
    '}',
  ].join('\n')

  const skillsList = opts.availableSkills.length
    ? `Available installed skills:\n${opts.availableSkills.slice(0, 60).map((s) => `- ${s.name}: ${s.description}`).join('\n')}`
    : 'Available installed skills: (none)'

  const descLower = (opts.description || '').toLowerCase()
  const referencedSkill = descLower
    ? opts.availableSkills.find((s) => s.content && descLower.includes(s.name.toLowerCase()))
    : undefined

  const userMsg = [
    skillsList,
    referencedSkill?.content
      ? `\nFull contents of referenced skill "${referencedSkill.name}":\n${referencedSkill.content.slice(0, 8000)}`
      : '',
    opts.description ? `\nUser description of desired protocol:\n${opts.description}` : '',
    opts.sessionTrace ? `\nCompleted session trace to turn into a repeatable protocol:\n${opts.sessionTrace.slice(0, 6000)}` : '',
    '\nProduce the JSON protocol definition now.',
  ]
    .filter(Boolean)
    .join('\n')

  let text = ''
  let lastErr: unknown
  for (const chosen of candidates) {
    const provider: ProviderKind = chosen.provider ?? 'openai-responses'
    const apiKey = resolveUnitApiKey(chosen)!
    const baseUrl = chosen.baseUrl || defaultBaseUrlFor(provider)
    text = ''
    try {
      for await (const ev of streamProvider(
        provider,
        {
          model: chosen.model,
          baseUrl,
          apiKey,
          system: { staticPrefix: systemPrompt, dynamicSuffix: '', full: systemPrompt },
          messages: [{ role: 'user', content: [{ type: 'text', text: userMsg }] }],
          maxOutputTokens: 2048,
          reasoningEffort: 'low',
        },
        opts.signal ?? new AbortController().signal,
      )) {
        if (ev.t === 'text_delta') text += ev.text
      }
      if (text.trim()) break
    } catch (e) {
      lastErr = e
    }
  }
  if (!text.trim() && lastErr) {
    throw lastErr
  }

  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  const parsed = JSON.parse(cleaned) as Partial<ProtocolDef>
  if (!parsed.name || !parsed.promptTemplate) {
    throw new Error('Model returned incomplete protocol JSON (missing name or promptTemplate).')
  }
  return {
    name: String(parsed.name).trim(),
    description: String(parsed.description || '').trim(),
    ...(parsed.sourceSkill ? { sourceSkill: String(parsed.sourceSkill).trim() } : {}),
    inputs: Array.isArray(parsed.inputs) ? parsed.inputs : [],
    promptTemplate: String(parsed.promptTemplate).trim(),
  }
}
