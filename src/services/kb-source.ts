/**
 * Loader for the crmchat knowledge base (github.com/asby135/crmchat-knowledge).
 *
 * The canonical copy is crmchat-knowledge/loader/kb-source.ts. Projects copy this
 * file verbatim: change it there, run its tests, then copy it again. It uses Node
 * built-ins only, plus a system `tar` for downloads, so it drops into any project.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'

export type KbStatus = 'current' | 'deprecated'

export interface KbMeta {
  audience: string[]
  status: KbStatus
  source?: string
  source_ru?: string
  verified?: string
  replaced_by?: string
}

export interface KbDoc {
  /** File name, e.g. "pricing.md". Unique across the base: the support bot cites articles by it. */
  filename: string
  /** Path from the repo root, e.g. "help-center/pricing.md". */
  path: string
  meta: KbMeta
  /** The markdown without its frontmatter. */
  body: string
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/

// Parses the YAML subset the lint enforces (key: value and [a, b] lists), nothing more.
export function parseFrontmatter(text: string): { fields: Record<string, string | string[]>; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = normalized.match(FRONTMATTER)
  if (!match) return { fields: {}, body: normalized }
  const fields: Record<string, string | string[]> = {}
  for (const line of match[1].split('\n')) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/)
    if (!kv) continue
    const value = kv[2].trim()
    if (value === '') continue
    fields[kv[1]] = value.startsWith('[') && value.endsWith(']')
      ? value.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean)
      : value
  }
  return { fields, body: normalized.slice(match[0].length) }
}

/** Tooling folders at the repo root. */
const SKIP_DIRS = new Set(['node_modules', 'scripts', 'loader'])

/**
 * Every content file: .md inside a folder, not at the repo root, not in a root tooling folder.
 * Dot-files and dot-folders are skipped and symlinks are not followed.
 */
export function listContentFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth === 0 && SKIP_DIRS.has(entry.name)) continue
        walk(full, depth + 1)
      } else if (entry.isFile() && depth > 0 && entry.name.endsWith('.md')) {
        out.push(full)
      }
    }
  }
  walk(root, 0)
  return out
}

function toMeta(fields: Record<string, string | string[]>, path: string): KbMeta {
  const audience = fields.audience
  if (!Array.isArray(audience) || audience.length === 0) {
    throw new Error(`${path}: frontmatter needs audience: [...]`)
  }
  const status = fields.status ?? 'current'
  if (status !== 'current' && status !== 'deprecated') {
    throw new Error(`${path}: status must be current or deprecated`)
  }
  const str = (key: string) => (typeof fields[key] === 'string' ? (fields[key] as string) : undefined)
  return {
    audience,
    status,
    source: str('source'),
    source_ru: str('source_ru'),
    verified: str('verified'),
    replaced_by: str('replaced_by'),
  }
}

/** All docs under root, sorted by file name so the prompt text is byte-identical between loads. */
export function readKbDir(root: string): KbDoc[] {
  const seen = new Map<string, string>()
  const docs = listContentFiles(root).map(full => {
    const path = relative(root, full).split(sep).join('/')
    const filename = basename(full)
    const other = seen.get(filename)
    if (other) throw new Error(`${path}: same file name as ${other}`)
    seen.set(filename, path)
    const { fields, body } = parseFrontmatter(readFileSync(full, 'utf-8'))
    return { filename, path, meta: toMeta(fields, path), body }
  })
  return docs.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
}

export function forAudience(docs: KbDoc[], audience: string): KbDoc[] {
  return docs.filter(d => d.meta.audience.includes(audience))
}

export interface KbSnapshot {
  docs: KbDoc[]
  /** Short commit SHA of a downloaded base; "local" for a directory. */
  version: string
}

export interface LoadKbOptions {
  audience: string
  /** Local clone; used when repo is not set. */
  path?: string
  /** "owner/name": download the ref's tarball from GitHub. */
  repo?: string
  token?: string
  ref?: string
  attempts?: number
  retryDelayMs?: number
  /** Per-attempt download timeout. Default 60 s. */
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

function untar(archive: Buffer, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-xzf', '-', '-C', dest], { timeout: 60_000 })
    let stderr = ''
    tar.stderr.on('data', chunk => (stderr += chunk))
    tar.on('error', reject)
    tar.on('close', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`tar exited ${code ?? signal}: ${stderr.trim()}`)),
    )
    // tar quits early on a corrupt archive and the write fails with EPIPE; 'close' reports the failure.
    tar.stdin.on('error', () => {})
    tar.stdin.end(archive)
  })
}

async function downloadKb(
  repo: string,
  token: string,
  ref: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<KbSnapshot> {
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/tarball/${ref}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'crmchat-kb-loader' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`KB download failed: HTTP ${res.status}`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'crmchat-kb-'))
  try {
    await untar(Buffer.from(await res.arrayBuffer()), dir)
    const tops = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
    if (tops.length !== 1) throw new Error(`KB download failed: expected one top folder, got ${tops.length}`)
    const top = tops[0].name
    // GitHub names the top folder owner-repo-<short sha>.
    return { docs: readKbDir(join(dir, top)), version: top.slice(top.lastIndexOf('-') + 1) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withRetries<T>(attempts: number, delayMs: number, run: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run()
    } catch (error) {
      if (i >= attempts) throw error
      await new Promise(resolve => setTimeout(resolve, delayMs * i))
    }
  }
}

/**
 * The docs for one audience. With repo set it downloads the base from GitHub, retrying with
 * backoff, and throws after the last attempt: a caller that starts up without its knowledge
 * base should fail loudly rather than answer from guesses.
 */
export async function loadKb(opts: LoadKbOptions): Promise<KbSnapshot> {
  let snapshot: KbSnapshot
  if (opts.repo) {
    const { repo, token } = opts
    if (!token) throw new Error('KB_REPO is set but KB_GITHUB_TOKEN is empty')
    snapshot = await withRetries(opts.attempts ?? 3, opts.retryDelayMs ?? 2000, () =>
      downloadKb(repo, token, opts.ref ?? 'main', opts.timeoutMs ?? 60_000, opts.fetchImpl ?? fetch),
    )
  } else {
    if (!opts.path) throw new Error('Set KB_PATH (a local clone) or KB_REPO')
    snapshot = { docs: readKbDir(opts.path), version: 'local' }
  }
  const docs = forAudience(snapshot.docs, opts.audience)
  if (docs.length === 0) throw new Error(`no docs for audience "${opts.audience}" (version ${snapshot.version})`)
  return { docs, version: snapshot.version }
}

export function kbOptionsFromEnv(
  env: Record<string, string | undefined>,
  defaults: { audience: string; path: string },
): LoadKbOptions {
  return {
    audience: env.KB_AUDIENCE || defaults.audience,
    path: env.KB_PATH || defaults.path,
    repo: env.KB_REPO || undefined,
    token: env.KB_GITHUB_TOKEN || undefined,
  }
}
