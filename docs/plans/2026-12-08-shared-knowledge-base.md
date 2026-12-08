# Shared Knowledge Base Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Move the crmchat knowledge base out of two drifting copies into one private repository,
`asby135/crmchat-knowledge`. The support bot and SEOBot load it from there: from a local clone in
development, and from a GitHub tarball in production. A push to `main` reloads both.

**Architecture:** The repo holds markdown files with YAML frontmatter (`audience`, `status`, `source`,
`verified`, `replaced_by`), a loader of about 120 lines (`loader/kb-source.ts`, Node built-ins only) and a
lint. Each project copies the loader file verbatim, filters by its audience and keeps its existing prompt
assembly. A GitHub Action lints every PR and calls each project's reload webhook after a merge.

**Tech Stack:** TypeScript on Node 22 and `tsx`.

- Tests: `node:test` in the knowledge repo and the support bot, vitest in SEOBot.
- Bot server: Express. SEOBot server: Hono.
- CI: GitHub Actions.

**Design:** `docs/plans/2026-12-08-shared-knowledge-base-design.md` (read it first).

**Paths used below:**
- `KB` = `/Users/asby/Desktop/Dev/crmchat-knowledge` (new)
- `BOT` = `/Users/asby/Desktop/Dev/crmchat-support-bot`
- `SEO` = `/Users/asby/Desktop/Dev/Framer Plugin (SEOBot)`

**Checkpoints that need the user.** Stop and ask before each of these: creating the GitHub repo, setting
secrets or env vars, deploying, deleting either `knowledge/` folder. Everything else is local and reversible.

---

## Phase A: the knowledge repository

### Task 1: Scaffold the repo

**Files:**
- Create: `KB/package.json`, `KB/tsconfig.json`, `KB/.gitignore`

**Step 1: Create the folder and git repo**

```bash
mkdir -p /Users/asby/Desktop/Dev/crmchat-knowledge/{help-center,site,case-studies,internal,loader,scripts}
cd /Users/asby/Desktop/Dev/crmchat-knowledge && git init -b main
```

**Step 2: Write `package.json`**

```json
{
  "name": "crmchat-knowledge",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "tsx --test loader/*.test.ts scripts/*.test.ts",
    "lint": "tsx scripts/run-lint.ts ."
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "tsx": "^4.19.0",
    "typescript": "^5.7.0"
  }
}
```

**Step 3: Write `tsconfig.json`** (used only for editor checks; `tsx` runs the files)

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "skipLibCheck": true
  },
  "include": ["loader", "scripts"]
}
```

**Step 4: Write `.gitignore`**

```
node_modules/
.DS_Store
```

**Step 5: Install and commit**

```bash
npm install
git add -A && git commit -m "chore: scaffold crmchat-knowledge"
```

---

### Task 2: Frontmatter parser

**Files:**
- Create: `KB/loader/kb-source.ts`
- Test: `KB/loader/kb-source.test.ts`

**Step 1: Write the failing tests**

```ts
// loader/kb-source.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseFrontmatter } from './kb-source.ts'

test('parses strings and [a, b] lists, strips the block from the body', () => {
  const r = parseFrontmatter('---\naudience: [support, seo]\nstatus: current\nsource: https://crmchat.ai/help-center/x\n---\n# Title\n')
  assert.deepEqual(r.fields, { audience: ['support', 'seo'], status: 'current', source: 'https://crmchat.ai/help-center/x' })
  assert.equal(r.body, '# Title\n')
})

test('a file without frontmatter keeps its whole text as body', () => {
  assert.deepEqual(parseFrontmatter('# Title\n'), { fields: {}, body: '# Title\n' })
})

test('CRLF line endings and empty values', () => {
  const r = parseFrontmatter('---\r\naudience: [seo]\r\nreplaced_by:\r\n---\r\nBody\r\n')
  assert.deepEqual(r.fields, { audience: ['seo'] })
  assert.equal(r.body, 'Body\n')
})
```

**Step 2: Run them and watch them fail**

Run: `npx tsx --test loader/kb-source.test.ts`
Expected: FAIL, `parseFrontmatter` is not exported (the module does not exist).

**Step 3: Write the parser**

```ts
// loader/kb-source.ts
/**
 * Loader for the crmchat knowledge base (github.com/asby135/crmchat-knowledge).
 *
 * The canonical copy is crmchat-knowledge/loader/kb-source.ts. Projects copy this
 * file verbatim: change it there, run its tests, then copy it again. It uses Node
 * built-ins only, so it drops into any project.
 */

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n?/

export function parseFrontmatter(text: string): { fields: Record<string, string | string[]>; body: string } {
  const normalized = text.replace(/\r\n/g, '\n')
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
```

**Step 4: Run the tests and see them pass**

Run: `npx tsx --test loader/kb-source.test.ts`
Expected: PASS (3 tests)

**Step 5: Commit**

```bash
git add loader && git commit -m "feat(loader): frontmatter parser"
```

---

### Task 3: Read a local directory

**Files:**
- Modify: `KB/loader/kb-source.ts`
- Test: `KB/loader/kb-source.test.ts`

**Step 1: Add a fixture helper and the failing tests**

```ts
// loader/test-helpers.ts (shared by the loader and lint tests; not copied into projects)
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export function makeKb(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'kb-fixture-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

export const doc = (audience: string, body = '# T\n', extra = '') =>
  `---\naudience: [${audience}]\nstatus: current\nverified: 2026-12-08\n${extra}---\n${body}`
```

Add to `loader/kb-source.test.ts`:

```ts
import { readKbDir, forAudience } from './kb-source.ts'
import { makeKb, doc } from './test-helpers.ts'

test('reads .md in subfolders, skips root files and tooling folders, sorts by file name', () => {
  const root = makeKb({
    'README.md': '# readme',
    'site/b.md': doc('seo'),
    'help-center/c.md': doc('support, seo'),
    'internal/a.md': doc('support'),
    'scripts/notes.md': doc('seo'),
  })
  const docs = readKbDir(root)
  assert.deepEqual(docs.map(d => d.path), ['internal/a.md', 'site/b.md', 'help-center/c.md'])
  assert.equal(docs[0].filename, 'a.md')
  assert.equal(docs[0].body, '# T\n')
  assert.deepEqual(docs[2].meta.audience, ['support', 'seo'])
})

test('two files with one name in different folders is an error', () => {
  const root = makeKb({ 'site/x.md': doc('seo'), 'internal/x.md': doc('seo') })
  assert.throws(() => readKbDir(root), /same file name/)
})

test('a file without audience is an error that names the file', () => {
  const root = makeKb({ 'site/x.md': '---\nstatus: current\n---\n# T\n' })
  assert.throws(() => readKbDir(root), /site\/x\.md.*audience/)
})

test('forAudience keeps deprecated notices', () => {
  const root = makeKb({
    'help-center/old.md': doc('support', '# Old\n', 'replaced_by: new\n').replace('status: current', 'status: deprecated'),
    'help-center/new.md': doc('support, seo'),
    'site/page.md': doc('seo'),
  })
  assert.deepEqual(forAudience(readKbDir(root), 'support').map(d => d.filename), ['new.md', 'old.md'])
})
```

**Step 2: Run them and watch them fail**

Run: `npx tsx --test loader/kb-source.test.ts`
Expected: FAIL, `readKbDir` is not exported.

**Step 3: Implement**

Add these to the top of `loader/kb-source.ts`, below the header comment:

```ts
import { readFileSync, readdirSync, statSync } from 'node:fs'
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
```

Add these below `parseFrontmatter`:

```ts
const SKIP_DIRS = new Set(['node_modules', 'scripts', 'loader'])

/** Every content file: .md inside a folder, not at the repo root, not in tooling folders. */
export function listContentFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) {
        if (name.startsWith('.') || SKIP_DIRS.has(name)) continue
        walk(full, depth + 1)
      } else if (depth > 0 && name.endsWith('.md')) {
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
```

**Step 4: Run the tests and see them pass**

Run: `npx tsx --test loader/kb-source.test.ts`
Expected: PASS (7 tests)

**Step 5: Commit**

```bash
git add loader && git commit -m "feat(loader): read a local knowledge base and filter by audience"
```

---

### Task 4: Download from GitHub, with retries

**Files:**
- Modify: `KB/loader/kb-source.ts`
- Test: `KB/loader/kb-source.test.ts`

**Step 1: Add the failing tests**

```ts
import { execFileSync } from 'node:child_process'
import { loadKb, kbOptionsFromEnv } from './kb-source.ts'

/** A gzipped tarball shaped like GitHub's: one top folder named owner-repo-<sha>. */
function fakeTarball(files: Record<string, string>): Buffer {
  const top = 'asby135-crmchat-knowledge-abc1234'
  const root = makeKb(Object.fromEntries(Object.entries(files).map(([p, t]) => [`${top}/${p}`, t])))
  return execFileSync('tar', ['-czf', '-', '-C', root, top])
}

test('downloads the tarball, reads the version from the folder name, filters by audience', async () => {
  const tarball = fakeTarball({ 'help-center/a.md': doc('support'), 'site/b.md': doc('seo') })
  let url = ''
  let auth = ''
  const fetchImpl = (async (u: string, init: RequestInit) => {
    url = u
    auth = (init.headers as Record<string, string>).Authorization
    return new Response(tarball)
  }) as typeof fetch
  const snap = await loadKb({ audience: 'support', repo: 'asby135/crmchat-knowledge', token: 't0k', fetchImpl })
  assert.equal(url, 'https://api.github.com/repos/asby135/crmchat-knowledge/tarball/main')
  assert.equal(auth, 'Bearer t0k')
  assert.equal(snap.version, 'abc1234')
  assert.deepEqual(snap.docs.map(d => d.filename), ['a.md'])
})

test('retries a failed download, then succeeds', async () => {
  const tarball = fakeTarball({ 'help-center/a.md': doc('support') })
  let calls = 0
  const fetchImpl = (async () => (++calls < 3 ? new Response('down', { status: 502 }) : new Response(tarball))) as typeof fetch
  const snap = await loadKb({ audience: 'support', repo: 'o/r', token: 't', fetchImpl, retryDelayMs: 1 })
  assert.equal(calls, 3)
  assert.equal(snap.docs.length, 1)
})

test('gives up after the last attempt with the HTTP status', async () => {
  const fetchImpl = (async () => new Response('nope', { status: 404 })) as typeof fetch
  await assert.rejects(
    loadKb({ audience: 'support', repo: 'o/r', token: 't', fetchImpl, retryDelayMs: 1 }),
    /HTTP 404/,
  )
})

test('a local path loads with version "local"; a repo without a token is refused', async () => {
  const root = makeKb({ 'site/b.md': doc('seo') })
  assert.equal((await loadKb({ audience: 'seo', path: root })).version, 'local')
  await assert.rejects(loadKb({ audience: 'seo', repo: 'o/r' }), /KB_GITHUB_TOKEN/)
})

test('kbOptionsFromEnv: env wins over defaults, empty strings count as unset', () => {
  const o = kbOptionsFromEnv({ KB_REPO: '', KB_PATH: '/kb', KB_AUDIENCE: 'seo' }, { audience: 'support', path: '../x' })
  assert.deepEqual(o, { audience: 'seo', path: '/kb', repo: undefined, token: undefined })
})
```

**Step 2: Run them and watch them fail**

Run: `npx tsx --test loader/kb-source.test.ts`
Expected: FAIL, `loadKb` is not exported.

**Step 3: Implement**

Extend the imports at the top of `loader/kb-source.ts`:

```ts
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
```

Append:

```ts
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
  fetchImpl?: typeof fetch
}

function untar(archive: Buffer, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-xzf', '-', '-C', dest])
    let stderr = ''
    tar.stderr.on('data', chunk => (stderr += chunk))
    tar.on('error', reject)
    tar.on('close', code => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${stderr.trim()}`))))
    tar.stdin.end(archive)
  })
}

async function downloadKb(repo: string, token: string, ref: string, fetchImpl: typeof fetch): Promise<KbSnapshot> {
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/tarball/${ref}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'crmchat-kb-loader' },
  })
  if (!res.ok) throw new Error(`KB download failed: HTTP ${res.status}`)
  const dir = mkdtempSync(join(tmpdir(), 'crmchat-kb-'))
  try {
    await untar(Buffer.from(await res.arrayBuffer()), dir)
    const [top] = readdirSync(dir)
    if (!top) throw new Error('KB download failed: empty archive')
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
      downloadKb(repo, token, opts.ref ?? 'main', opts.fetchImpl ?? fetch),
    )
  } else {
    if (!opts.path) throw new Error('Set KB_PATH (a local clone) or KB_REPO')
    snapshot = { docs: readKbDir(opts.path), version: 'local' }
  }
  return { docs: forAudience(snapshot.docs, opts.audience), version: snapshot.version }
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
```

**Step 4: Run the tests and see them pass**

Run: `npx tsx --test loader/kb-source.test.ts`
Expected: PASS (12 tests)

**Step 5: Commit**

```bash
git add loader && git commit -m "feat(loader): download the base from GitHub with retries"
```

---

### Task 5: Lint

**Files:**
- Create: `KB/scripts/lint.ts`, `KB/scripts/run-lint.ts`
- Test: `KB/scripts/lint.test.ts`

**Step 1: Write the failing tests**

```ts
// scripts/lint.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lintKb } from './lint.ts'
import { makeKb, doc } from '../loader/test-helpers.ts'

const hc = (slug: string, body = '# T\n') =>
  doc('support, seo', body, `source: https://crmchat.ai/help-center/${slug}\n`)

test('a clean base has no errors', () => {
  const root = makeKb({ 'help-center/intro.md': hc('intro'), 'site/home.md': doc('seo') })
  assert.deepEqual(lintKb(root), { errors: [], warnings: [] })
})

test('help-center source must end with the file name', () => {
  const root = makeKb({ 'help-center/osint-bots.md': hc('osint-tools') })
  assert.match(lintKb(root).errors[0], /help-center\/osint-bots\.md: help-center source must end with \/osint-bots/)
})

test('unknown audience, missing verified, bad status', () => {
  const root = makeKb({ 'site/x.md': '---\naudience: [sales]\nstatus: old\n---\n# T\n' })
  const { errors } = lintKb(root)
  assert.ok(errors.some(e => /unknown audience "sales"/.test(e)))
  assert.ok(errors.some(e => /verified: YYYY-MM-DD/.test(e)))
  assert.ok(errors.some(e => /status must be/.test(e)))
})

test('deprecated needs a replaced_by that exists', () => {
  const dep = (target: string) => doc('seo', '# Old\n', `replaced_by: ${target}\n`).replace('status: current', 'status: deprecated')
  assert.match(lintKb(makeKb({ 'site/old.md': dep('nope') })).errors[0], /replaced_by "nope" is not a file/)
  assert.deepEqual(lintKb(makeKb({ 'site/old.md': dep('new'), 'site/new.md': doc('seo') })).errors, [])
})

test('brand: "CRMChat" is an error, "crmchat.ai" and "@crmchat_crm_bot" are fine', () => {
  assert.match(lintKb(makeKb({ 'site/x.md': doc('seo', 'CRMChat is great\n') })).errors[0], /write "crmchat", not "CRMChat"/)
  assert.deepEqual(lintKb(makeKb({ 'site/x.md': doc('seo', 'Go to crmchat.ai or @crmchat_crm_bot\n') })).errors, [])
})

test('duplicate file names', () => {
  assert.match(lintKb(makeKb({ 'site/x.md': doc('seo'), 'internal/x.md': doc('seo') })).errors[0], /same file name/)
})

test('warns when an audience goes over its token budget', () => {
  const root = makeKb({ 'internal/big.md': doc('support', 'x'.repeat(4 * 40_001)) })
  assert.match(lintKb(root).warnings[0], /audience support: about 40001 tokens, budget 40000/)
})
```

**Step 2: Run them and watch them fail**

Run: `npx tsx --test scripts/lint.test.ts`
Expected: FAIL, `./lint.ts` is missing.

**Step 3: Implement `scripts/lint.ts`**

```ts
import { readFileSync } from 'node:fs'
import { basename, relative, sep } from 'node:path'
import { listContentFiles, parseFrontmatter } from '../loader/kb-source.ts'

/** Projects that load the base. Add a name here when a new project starts reading it. */
export const AUDIENCES = ['support', 'seo']

/** The support bot puts its whole base into the system prompt; warn before it balloons. */
export const TOKEN_BUDGET: Record<string, number> = { support: 40_000 }

const BRAND = /\bcrm ?chat\b/gi

export function lintKb(root: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const byName = new Map<string, string>()
  const parsed: { path: string; fields: Record<string, string | string[]>; body: string }[] = []

  for (const full of listContentFiles(root)) {
    const path = relative(root, full).split(sep).join('/')
    const filename = basename(full)
    const slug = filename.replace(/\.md$/, '')
    const other = byName.get(filename)
    if (other) errors.push(`${path}: same file name as ${other}`)
    else byName.set(filename, path)

    const { fields, body } = parseFrontmatter(readFileSync(full, 'utf-8'))
    const { audience, status, verified, replaced_by, source } = fields

    if (!Array.isArray(audience) || audience.length === 0) errors.push(`${path}: needs audience: [${AUDIENCES.join(', ')}]`)
    else for (const a of audience) if (!AUDIENCES.includes(a)) errors.push(`${path}: unknown audience "${a}"`)
    if (status !== 'current' && status !== 'deprecated') errors.push(`${path}: status must be current or deprecated`)
    if (status === 'deprecated' && typeof replaced_by !== 'string') errors.push(`${path}: a deprecated article needs replaced_by`)
    if (typeof verified !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(verified)) errors.push(`${path}: needs verified: YYYY-MM-DD`)
    if (path.startsWith('help-center/') && (typeof source !== 'string' || !source.replace(/\/$/, '').endsWith(`/${slug}`))) {
      errors.push(`${path}: help-center source must end with /${slug} (the support bot cites articles by file name)`)
    }
    const offBrand = [...body.matchAll(BRAND)].find(m => m[0] !== 'crmchat')
    if (offBrand) errors.push(`${path}: write "crmchat", not "${offBrand[0]}"`)

    parsed.push({ path, fields, body })
  }

  for (const { path, fields } of parsed) {
    const target = fields.replaced_by
    if (typeof target === 'string' && !byName.has(`${target}.md`)) errors.push(`${path}: replaced_by "${target}" is not a file in the base`)
  }

  for (const [audience, budget] of Object.entries(TOKEN_BUDGET)) {
    const chars = parsed
      .filter(p => Array.isArray(p.fields.audience) && p.fields.audience.includes(audience))
      .reduce((n, p) => n + p.body.length, 0)
    const tokens = Math.round(chars / 4)
    if (tokens > budget) warnings.push(`audience ${audience}: about ${tokens} tokens, budget ${budget}`)
  }

  return { errors, warnings }
}
```

**Step 4: Implement `scripts/run-lint.ts`**

```ts
import { lintKb } from './lint.ts'

const { errors, warnings } = lintKb(process.argv[2] ?? '.')
for (const w of warnings) console.warn(`warning: ${w}`)
for (const e of errors) console.error(`error: ${e}`)
console.log(`${errors.length} errors, ${warnings.length} warnings`)
process.exit(errors.length ? 1 : 0)
```

**Step 5: Run the tests and see them pass**

Run: `npm test`
Expected: PASS (all loader and lint tests).

**Step 6: Commit**

```bash
git add scripts && git commit -m "feat: lint for frontmatter, file names, brand and token budget"
```

---

### Task 6: Merge the two copies into the repo

This task is content work. It has no unit tests: the lint and the snapshot diff in Task 11 and Task 14 are
the checks.

**Files:**
- Create: everything under `KB/help-center/`, `KB/site/`, `KB/case-studies/`, `KB/internal/`
- Create: `KB/MIGRATION-NOTES.md` (deleted in Task 9; its content goes into the PR and the final report)

**Step 1: Copy the files to their folders**

The SEOBot working tree includes the user's 9 uncommitted AI Lead Search edits; copy them as they are.

```bash
cd /Users/asby/Desktop/Dev/crmchat-knowledge
SEO="/Users/asby/Desktop/Dev/Framer Plugin (SEOBot)/knowledge"
BOT=/Users/asby/Desktop/Dev/crmchat-support-bot/knowledge/help-center

place() { # place <file> <folder> [new-name]
  local f=$1 dir=$2 name=${3:-$1}
  if [ -f "$SEO/$f" ]; then cp "$SEO/$f" "$dir/$name"; else cp "$BOT/$f" "$dir/$name"; fi
}
for f in adding-crm-leads bulk-messages-telegram-groups custom-pipeline-views-telegram-crm customizing-pipeline-filters \
  dynamic-campaigns faq-common-technical-issues faq-importing-contacts faq-outreach-issues faq-payment-billing \
  faq-telegram-accounts faq-workspace-management finding-decision-makers-ru-cis how-to-warm-up-telegram-accounts \
  intro-to-crmchat launching-telegram-outreach-sequence managing-workspaces phone-number-to-tg-username-converter \
  preparing-telegram-prospect-database quick-reference-faq reminders-notes-collaboration telegram-ai-sales-agent \
  telegram-channel-crm-sync telegram-group-parser telegram-outreach-best-practices pricing; do place $f.md help-center; done
place osint-bots-telegram-outreach.md help-center osint-tools-for-telegram-outreach.md
place sell-ppv-content-telegram.md help-center how-to-sell-ppv-on-telegram.md
for f in about homepage pricing-page privacy-policy data-handling-policy crmchat-api-developer-platform creator-agency-telegram \
  industry-igaming industry-leadgen-agencies industry-media-buying industry-trading-courses industry-web3-crypto \
  comparison-crmchat-vs-enreach comparison-nreach-vs-crmchat product-account-warmup product-channel-crm product-group-finder \
  product-group-parser product-lead-research product-ppv-bot product-telegram-crm product-telegram-outreach \
  product-vip-outreach product-web3-database; do place $f.md site; done
for f in case-studies-index case-study-atm-day case-study-crmchat-api case-study-finpr-token2049 case-study-lead-sniper \
  case-study-leadbridge case-study-menace case-study-meta-growth case-study-orchestra case-study-uforce; do place $f.md case-studies; done
for f in creator-agency-economics onlyfans-terms-2026 look-alike-audience-finder monthly-updates campaign-not-sending \
  connecting-telegram-accounts creator-agencies-promotion creator-mode-payouts-verification credits-and-paid-research-tools \
  how-campaigns-send-messages review-rewards subscription-and-payment-states telegram-account-statuses telegram-folder-sync \
  telegram-spam-block workspace-roles-and-permissions; do place $f.md internal; done
find help-center site case-studies internal -name '*.md' | wc -l
```

Expected: `77`.

**Step 2: Merge the drifted files**

`place` copied the SEOBot version of every file that is in both copies. List the ones whose bot copy
differs:

```bash
dest_for() {
  case $1 in
    osint-bots-telegram-outreach.md) echo help-center/osint-tools-for-telegram-outreach.md ;;
    sell-ppv-content-telegram.md)    echo help-center/how-to-sell-ppv-on-telegram.md ;;
    *) find help-center site case-studies internal -name "$1" | head -1 ;;
  esac
}
for f in $(ls "$BOT"); do
  dest=$(dest_for "$f")
  ! cmp -s "$BOT/$f" "$dest" && echo "$f -> $dest"
done
```

Expected: about 21 files. For each one:

1. Find which copy is newer. Use `git -C <repo> log -1 --format=%cs -- <path>`. A file in the 9 uncommitted
   SEOBot edits counts as dated today.
2. Use the newer copy as the base. Read `diff -u <older> <newer>` and carry over every fact that only the
   older copy has.
3. Where the two copies disagree on substance (a price, a limit, a name, a URL), do not pick one. Keep the
   newer value and add a line to `MIGRATION-NOTES.md`:
   `- <file>: bot says "<…>", SEOBot says "<…>"; kept "<…>" (newer, <date>)`.

Known starting points:
- In the bot copy the newer files are `reminders-notes-collaboration`, `customizing-pipeline-filters`,
  `how-to-warm-up-telegram-accounts`, `faq-telegram-accounts` and `monthly-updates` (29 Oct).
- In the SEOBot copy the newer files are `pricing.md` (checked against the site on 24 Nov) and the 9
  AI Lead Search edits.

**Step 3: Normalize the brand**

```bash
perl -pi -e 's/\b(?!crmchat\b)[Cc][Rr][Mm] ?[Cc]hat\b/crmchat/g' $(find help-center site case-studies internal -name '*.md')
git diff --stat | tail -1
```

Then skim `git diff` (after Step 5's first commit, or with `grep -rn`) for replacements inside quoted
third-party text. Revert those by hand.

**Step 4: Commit the raw merge** (no frontmatter yet, so `npm run lint` fails until Task 7)

```bash
git add -A && git commit -m "docs: merge the SEOBot and support-bot knowledge bases"
```

---

### Task 7: Add frontmatter

**Files:**
- Modify: every content file
- Create (scratch, not committed): `/private/tmp/claude-501/s/483809354283/scratchpad/add-frontmatter.ts`

**Step 1: Write the one-off script**

```ts
// add-frontmatter.ts <kb-root>
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listContentFiles } from '/Users/asby/Desktop/Dev/crmchat-knowledge/loader/kb-source.ts'

const root = process.argv[2]
const SEO = '/Users/asby/Desktop/Dev/Framer Plugin (SEOBot)'
const BOT = '/Users/asby/Desktop/Dev/crmchat-support-bot'
const RENAMED: Record<string, string> = {
  'osint-tools-for-telegram-outreach.md': 'osint-bots-telegram-outreach.md',
  'how-to-sell-ppv-on-telegram.md': 'sell-ppv-content-telegram.md',
}
const today = new Date().toISOString().slice(0, 10)

/** Last commit date of the file in its old repo; today if it has uncommitted edits. */
function lastTouched(repo: string, rel: string): string | null {
  if (!existsSync(join(repo, rel))) return null
  const dirty = execFileSync('git', ['-C', repo, 'status', '--porcelain', '--', rel]).toString().trim()
  if (dirty) return today
  return execFileSync('git', ['-C', repo, 'log', '-1', '--format=%cs', '--', rel]).toString().trim() || today
}

for (const full of listContentFiles(root)) {
  const text = readFileSync(full, 'utf-8')
  if (text.startsWith('---\n')) continue
  const filename = full.split('/').pop()!
  const old = RENAMED[filename] ?? filename
  const inSeo = lastTouched(SEO, `knowledge/${old}`)
  const inBot = lastTouched(BOT, `knowledge/help-center/${old}`)
  const audience = [inBot && 'support', inSeo && 'seo'].filter(Boolean).join(', ')
  const verified = [inSeo, inBot].filter(Boolean).sort().pop()
  const slug = filename.replace(/\.md$/, '')
  const source = full.includes('/help-center/')
    ? (slug === 'pricing' ? 'https://crmchat.ai/pricing' : `https://crmchat.ai/help-center/${slug}`)
    : text.match(/https:\/\/crmchat\.ai\/[a-z0-9/_-]*/)?.[0]
  const fm = ['---', `audience: [${audience}]`, 'status: current', source && `source: ${source}`, `verified: ${verified}`, '---']
    .filter(Boolean).join('\n')
  writeFileSync(full, `${fm}\n${text}`)
}
```

**Step 2: Run it, then lint**

```bash
cd /Users/asby/Desktop/Dev/crmchat-knowledge
npx tsx /private/tmp/claude-501/s/483809354283/scratchpad/add-frontmatter.ts .
npm run lint
```

Expected: errors only where a file needs a human decision (for example a brand mention inside a quote).
Fix each one in the file and run `npm run lint` again until it reports `0 errors`.

**Step 3: Check the audiences against today's loaders**

```bash
grep -l 'audience: \[support' -r help-center site case-studies internal | wc -l   # expect 42 (the bot's count)
grep -l 'seo\]' -r help-center site case-studies internal | wc -l                # expect 65 (SEOBot's count)
```

**Step 4: Commit**

```bash
git add -A && git commit -m "docs: frontmatter for every article"
```

---

### Task 8: AI Lead Search article and the DataNewton notice

**Files:**
- Create: `KB/help-center/finding-b2b-decision-makers-telegram.md`
- Modify: `KB/help-center/finding-decision-makers-ru-cis.md`
- Check: `KB/internal/credits-and-paid-research-tools.md`, `KB/site/product-lead-research.md`, `KB/internal/look-alike-audience-finder.md`

**Step 1: Write the new article.** Sources:
- the EN and RU Help Center pages (as imported into Tobira on 2026-12-08);
- the two video transcripts:
  - `/Users/asby/.claude/uploads/6c959414-c3e1-4513-b53d-c41b6d79cf19/0dfb7e5a-EN_AI_Lead_Search.srt`
  - `/Users/asby/.claude/uploads/6c959414-c3e1-4513-b53d-c41b6d79cf19/be6c40b6-RU_AI_Lead_Search.srt`

```markdown
---
audience: [support, seo]
status: current
source: https://crmchat.ai/help-center/finding-b2b-decision-makers-telegram
source_ru: https://crmchat.ai/ru/help-center/finding-b2b-decision-makers-telegram
verified: 2026-12-08
---
# How to Find B2B Decision-Makers on Telegram (AI Lead Search)

> 📖 Full article: https://crmchat.ai/help-center/finding-b2b-decision-makers-telegram (Russian: https://crmchat.ai/ru/help-center/finding-b2b-decision-makers-telegram). Facts below also come from the founder's walkthrough videos (December 2026).

AI Lead Search is an AI agent in crmchat that finds Telegram contacts of B2B decision-makers. You describe the companies and people you want in plain words; the agent builds the segment, shows how many Telegram contacts to expect and what it will cost, and after the run gives you a CSV that is ready to upload to an outreach campaign. Open it in **Tools → AI Lead Search**.

It has two modes, switched with the **Worldwide / Russia** toggle.

## Pricing and credits (both modes)

- You pay only for contacts found. If the agent finds fewer contacts than estimated, the unused credits go back to your balance automatically.
- Worldwide: **20 credits per contact found**, about $1. Bigger credit packs make each contact cheaper.
- Russia: **5 credits per contact found** (15–25 rubles, depending on the pack). A custom filter that checks company websites raises it to **20 credits**.
- The price is the same in every country, whether Telegram is popular there or not.
- New customers get **100 bonus credits** (about $5): enough for 5 worldwide contacts or 20 contacts in Russia.

## Worldwide mode

**Data.** About 30,000 decision-makers, mostly Web3 and iGaming, are already in crmchat's database, growing by about 10,000 a month. For any other niche, the agent runs live LinkedIn-to-Telegram enrichment: it finds the matching people on LinkedIn, then finds their Telegram contacts. All of LinkedIn is searchable, and you can target any role, not only founders and executives.

**How a search goes.**
1. Switch to **Worldwide** and describe the audience, for example "marketing agencies in Web3".
2. Answer the agent's follow-up questions (country, roles, company size).
3. In 20–40 seconds you get an estimate card: search parameters (Industry, Countries, Contact roles, Company size, Company keywords), **Matching profiles** on LinkedIn and **Expected Telegram contacts**. Example from the walkthrough: about 4,000 matching LinkedIn profiles in the United States gave an estimate of about 820 Telegram contacts.
4. Ask the agent to add or remove people until the segment matches your persona.
5. Choose **Contacts to find** (5 to 500 per run) and press **Launch**. No credits are charged before launch.
6. Most searches finish in 10–20 minutes, and none takes longer than an hour. crmchat notifies you in Telegram when the CSV is ready.

**CSV columns:** first name and last name (separate columns, ready for personalization), full name, title, company name, LinkedIn URL, country, mobile phone, Telegram username, Telegram ID, last seen online, Telegram Premium, and Telegram status (active in about 99% of rows).

**Find more like these** runs the same setup again for another batch from the same pool. **My Searches** keeps drafts and finished searches.

## Russia mode

**Data.** The whole Russian company registry (ЕГРЮЛ). The agent maps your description to OKVED codes and a region, and you can filter by revenue, headcount and whether the company has a website. In crmchat's searches, 70–80% of Russian decision-makers are found on Telegram: from a pool of 100 companies, expect a founder's or CEO's Telegram in about 80.

**Who it finds.** Only CEOs (генеральный директор) and founders: Russia has no LinkedIn equivalent, so other roles (marketing director, commercial director) cannot be found. That is why it works best for small and medium businesses: up to about 2 billion rubles of revenue and 100–200 employees. There the CEO either answers your outreach or forwards it to the person in charge.

**Custom filters.** On top of OKVED you can ask the agent to keep only companies that match a business model, for example "only companies that build a SaaS product", "only turnkey development agencies" or "CRM integrators". The agent checks each company's website, and the price rises from 5 to 20 credits per contact. Ask it to remove the filter to go back to a plain OKVED search at 5 credits.

**Your own list.** Upload your own list of company INNs and the agent finds the decision-makers' Telegram contacts in those companies.

**How a search goes.** Describe the audience (for example "software developers in Moscow"), refine revenue, headcount and region in the chat, set the number of contacts with the slider and press **Запустить**. A search takes from a few minutes to an hour, depending on the number of contacts.

**CSV columns:** company INN, company name, founder's or CEO's full name, first name, first name and patronymic (for formal address), title, personal INN, phone number (the Telegram contact is resolved from it), company revenue, headcount, main OKVED, region, Telegram username, Telegram ID, last seen online, Telegram Premium and Telegram status.

## Upload the result to an outreach campaign

1. Go to **Campaigns** (**Рассылки**), create a new campaign and choose **Upload CSV**.
2. Set the username column to **Telegram**.
3. Set the phone column to **Mobile** (**Мобильный**). crmchat uses the phone number when a contact has no username but has Telegram linked to that number.
4. Click **Continue**, choose the sending accounts and write the sequence. Use the first-name column (or first name and patronymic in Russia) to personalize the first message.

## Related

- Phone numbers you already have can be converted to Telegram usernames: https://crmchat.ai/help-center/phone-number-to-tg-username-converter
- AI Lead Search replaced the Look-alike Audience Finder and the manual DataNewton workflow for Russia/CIS.
```

**Step 2: Turn the DataNewton article into a notice.** Replace the whole file with:

```markdown
---
audience: [support, seo]
status: deprecated
replaced_by: finding-b2b-decision-makers-telegram
source: https://crmchat.ai/help-center/finding-decision-makers-ru-cis
verified: 2026-12-08
---
# Finding Decision-Makers in Russia/CIS (replaced by AI Lead Search)

This guide described a manual workflow: DataNewton for company data, an AI assistant connected to crmchat's API, and phone-to-Telegram conversion. It is no longer recommended, and the page now redirects to https://crmchat.ai/ru/help-center/finding-b2b-decision-makers-telegram.

For finding founders and CEOs of Russian companies on Telegram, use AI Lead Search in Russia mode (Tools → AI Lead Search): it searches the ЕГРЮЛ registry by OKVED, region, revenue and headcount, costs 5 credits per contact found, and returns a CSV ready for a campaign. See finding-b2b-decision-makers-telegram.md. Do not describe the DataNewton workflow as the current way to do this.
```

The `audience` keeps `support`, so the bot can answer a customer who arrives from an old link.

**Step 3: Check the credit facts in neighbouring files.** Read
`internal/credits-and-paid-research-tools.md`, `site/product-lead-research.md` and
`internal/look-alike-audience-finder.md`. Any number that contradicts Step 1 goes into
`MIGRATION-NOTES.md` for the user: price per contact, refunds, the welcome bonus, the 500-credit Team
bonus, run time. Do not change these files on a guess.

**Step 4: Lint and commit**

```bash
npm run lint
git add -A && git commit -m "docs: AI Lead Search article; the DataNewton guide becomes a notice"
```

---

### Task 9: README, CLAUDE.md and CI

**Files:**
- Create: `KB/README.md`, `KB/CLAUDE.md`, `KB/.github/workflows/kb.yml`
- Delete: `KB/MIGRATION-NOTES.md` (after copying its content into the report for the user)

**Step 1: `README.md`**

````markdown
# crmchat knowledge base

The facts about crmchat that our bots and tools answer from. The support bot and SEOBot load it, and
other projects can read it the same way. Edit it here, and only here.

## Get started

1. Ask Sergei to add you as a collaborator on `asby135/crmchat-knowledge`.
2. Clone it next to the projects:
   `git clone git@github.com:asby135/crmchat-knowledge.git ~/Desktop/Dev/crmchat-knowledge`
3. In each project's `.env`, set `KB_PATH=../crmchat-knowledge`. The projects use that path by default, so
   a clone in that place needs nothing else.
4. Change articles on a branch and open a PR. CI runs `npm test` and `npm run lint`. After the merge, the
   support bot and SEOBot reload within about a minute.

## Layout

| Folder | What goes there |
|---|---|
| `help-center/` | One file per Help Center article. **The file name is the article's slug**: the support bot cites articles by it. |
| `site/` | Site pages: home, pricing page, products, industries, comparisons, policies. |
| `case-studies/` | Customer stories. |
| `internal/` | Verified facts that are not on the site. |

## Frontmatter

```yaml
---
audience: [support, seo]   # who loads it: support = support bot, seo = SEOBot
status: current            # or deprecated
replaced_by:               # for deprecated: the slug of the replacement
source: https://crmchat.ai/help-center/<slug>
source_ru: https://crmchat.ai/ru/help-center/<slug>
verified: 2026-12-08       # when the facts were last checked against the product or site
---
```

A deprecated article stays loaded. Replace its text with a short notice that names the replacement, so
the bots stop recommending the old way.

## Using it from a project

Copy `loader/kb-source.ts` into the project unchanged. Change it here, run `npm test`, and copy it again.
Then:

```ts
import { loadKb, kbOptionsFromEnv } from './kb-source.js'
const { docs, version } = await loadKb(kbOptionsFromEnv(process.env, { audience: 'support', path: '../crmchat-knowledge' }))
```

| Env var | Purpose |
|---|---|
| `KB_PATH` | Local clone (development). |
| `KB_REPO` | `asby135/crmchat-knowledge`: download from GitHub instead (production). |
| `KB_GITHUB_TOKEN` | Fine-grained token: Contents read-only on this repo only. One per service, not per person. |
| `KB_AUDIENCE` | Overrides the project's default audience. |
| `KB_RELOAD_SECRET` | Shared with CI: the reload webhook checks it. |
````

**Step 2: `CLAUDE.md`**

```markdown
# Rules for editing the crmchat knowledge base

- Facts only, each with a source. Set `source` to the page the fact comes from, and bump `verified` when
  you check a fact against the product or the site. Never add a number you cannot point to.
- Write "crmchat" in lowercase, including at the start of a sentence. The lint fails on any other spelling.
- Help Center files are named exactly as their slug on crmchat.ai. Renaming one breaks the support bot's
  citations: change the file name only when the site's slug changes.
- In public-facing copy, never name crmchat's creator payment provider or its verification and payout
  services. Write "crmchat's payment partner". Files in `internal/` may name them for support, but the
  facts must not leak into `site/` or `help-center/` wording.
- In Russian copy for the creator (OFM) market, write «модель», not «креатор». UI labels are quoted as
  they appear in the app.
- Never present Telegram as a way around adult-content laws or platform rules.
- When a feature is removed or replaced, do not delete its article: mark it `status: deprecated`, set
  `replaced_by`, and replace the text with a short notice.
- Run `npm run lint` before you push.
```

**Step 3: `.github/workflows/kb.yml`**

```yaml
name: kb
on:
  pull_request:
  push:
    branches: [main]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm test
      - run: npm run lint

  reload:
    if: github.event_name == 'push'
    needs: check
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        target: [SUPPORT_BOT, SEOBOT]
    steps:
      - name: Reload ${{ matrix.target }}
        env:
          URL: ${{ secrets[format('{0}_KB_WEBHOOK_URL', matrix.target)] }}
          SECRET: ${{ secrets.KB_RELOAD_SECRET }}
        run: |
          if [ -z "$URL" ]; then echo "No webhook URL for ${{ matrix.target }} yet, skipping"; exit 0; fi
          curl --fail-with-body -sS -X POST "$URL" -H "X-KB-Secret: $SECRET"
```

**Step 4: Commit** (keep `MIGRATION-NOTES.md` content in the session for the final report, then delete the file)

```bash
npm test && npm run lint
git rm -q --cached MIGRATION-NOTES.md 2>/dev/null; rm -f MIGRATION-NOTES.md
git add -A && git commit -m "docs: README, editing rules and CI"
```

**Step 5: CHECKPOINT. Ask the user** before creating the GitHub repo:

```bash
gh repo create asby135/crmchat-knowledge --private --source . --push
```

---

## Phase B: the support bot

Work on a branch: `git -C /Users/asby/Desktop/Dev/crmchat-support-bot switch -c shared-kb`.

### Task 10: Capture the old prompt text

**Step 1: Dump what the bot loads today**

```bash
cd /Users/asby/Desktop/Dev/crmchat-support-bot
npx tsx -e "import('./src/knowledge/index.ts').then(m => process.stdout.write(m.knowledgeBaseText()))" \
  > /private/tmp/claude-501/s/483809354283/scratchpad/bot-kb-before.txt
wc -c /private/tmp/claude-501/s/483809354283/scratchpad/bot-kb-before.txt
```

Expected: a non-empty file of about 120 KB (42 articles).

---

### Task 11: Load from the shared base

**Files:**
- Create: `BOT/src/knowledge/kb-source.ts` (a verbatim copy)
- Modify: `BOT/src/knowledge/index.ts`
- Modify: `BOT/src/index.ts` (startup)
- Modify: `BOT/src/api/index.ts:577-581` (the reload route)
- Test: `BOT/src/knowledge/index.test.ts`

**Step 1: Copy the loader**

```bash
cp /Users/asby/Desktop/Dev/crmchat-knowledge/loader/kb-source.ts src/knowledge/kb-source.ts
```

**Step 2: Write the failing tests**

```ts
// src/knowledge/index.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { initKnowledge, reloadKnowledge, knowledgeBaseText, knowledgeVersion, articlesCitedIn } from './index.js'

function kb(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'bot-kb-'))
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), t)
  }
  return root
}
const doc = (audience: string, body: string) => `---\naudience: [${audience}]\nstatus: current\nverified: 2026-12-08\n---\n${body}`

test('loads only support articles, without frontmatter, and cites them by file name', async () => {
  const root = kb({
    'help-center/how-to-sell-ppv-on-telegram.md': doc('support, seo', '# How to Sell PPV\nBody\n'),
    'site/homepage.md': doc('seo', '# Home\n'),
  })
  const n = await initKnowledge({ KB_PATH: root })
  assert.equal(n, 1)
  assert.equal(knowledgeVersion(), 'local')
  assert.equal(knowledgeBaseText(), '<article file="how-to-sell-ppv-on-telegram.md">\n# How to Sell PPV\nBody\n</article>')
  assert.deepEqual(articlesCitedIn('see https://crmchat.ai/ru/help-center/how-to-sell-ppv-on-telegram'), ['How to Sell PPV'])
})

test('a failed reload keeps the articles already loaded', async () => {
  const root = kb({ 'help-center/a.md': doc('support', '# A\n') })
  await initKnowledge({ KB_PATH: root })
  process.env.KB_PATH = join(root, 'missing')
  await assert.rejects(reloadKnowledge())
  delete process.env.KB_PATH
  assert.match(knowledgeBaseText(), /file="a\.md"/)
})
```

**Step 3: Run them and watch them fail**

Run: `npx tsx --test src/knowledge/index.test.ts`
Expected: FAIL, `initKnowledge` is not exported.

**Step 4: Rewrite the loading part of `src/knowledge/index.ts`.** Replace everything from the top of the
file through `loadArticles()` (the import lines, `KNOWLEDGE_DIR`, the interface, `loadArticles`, and the
`// Initialize on module load` call) with:

```ts
import { join } from 'path'
import { loadKb, kbOptionsFromEnv } from './kb-source.js'

/** Local clone next to this repo; production sets KB_REPO instead (see crmchat-knowledge/README.md). */
const DEFAULT_KB_PATH = join(process.cwd(), '../crmchat-knowledge')

interface KnowledgeArticle {
  title: string
  content: string
  filename: string
}

let articles: KnowledgeArticle[] = []
let version = 'none'

/**
 * Load the support audience of the shared knowledge base. Throws if it cannot, and keeps
 * whatever was loaded before: the caller decides whether that is fatal (startup) or not (reload).
 */
export async function initKnowledge(env: Record<string, string | undefined> = process.env): Promise<number> {
  const snapshot = await loadKb(kbOptionsFromEnv(env, { audience: 'support', path: DEFAULT_KB_PATH }))
  articles = snapshot.docs.map(d => ({
    filename: d.filename,
    content: d.body,
    title: d.body.match(/^#\s+(.+)$/m)?.[1] ?? d.filename.replace(/\.md$/, '').replace(/-/g, ' '),
  }))
  version = snapshot.version
  console.log(`Loaded ${articles.length} knowledge articles (version ${version})`)
  return articles.length
}

export function knowledgeVersion(): string {
  return version
}
```

Replace `reloadKnowledge` at the bottom with:

```ts
// Reload articles (after a push to crmchat-knowledge, or by hand from the dashboard)
export function reloadKnowledge(): Promise<number> {
  return initKnowledge()
}
```

Leave `knowledgeBaseText` and `articlesCitedIn` unchanged.

**Step 5: Run the tests and see them pass**

Run: `npx tsx --test src/knowledge/index.test.ts`
Expected: PASS (2 tests)

**Step 6: Load at startup and fail loudly.** In `src/index.ts`:

- add `import { initKnowledge } from './knowledge/index.js'`;
- make `await initKnowledge()` the first line inside `async function main() {`;
- change the last line from `main().catch(console.error)` to:

```ts
main().catch(error => {
  console.error(error)
  process.exit(1) // Railway restarts on a non-zero exit only
})
```

**Step 7: Make the reload route async.** In `src/api/index.ts`, replace the `/knowledge/reload` route with:

```ts
  // Reload knowledge base (after updating crmchat-knowledge)
  router.post('/knowledge/reload', async (_, res) => {
    try {
      const count = await reloadKnowledge()
      res.json({ success: true, articlesLoaded: count, version: knowledgeVersion() })
    } catch (error) {
      console.error('Knowledge reload failed:', error)
      res.status(500).json({ error: 'Knowledge reload failed; the previous articles stay loaded' })
    }
  })

  router.get('/knowledge/status', (_, res) => {
    res.json({ articles: knowledgeArticleCount(), version: knowledgeVersion() })
  })
```

Add to `src/knowledge/index.ts`:

```ts
export function knowledgeArticleCount(): number {
  return articles.length
}
```

Update the import in `src/api/index.ts` to
`import { reloadKnowledge, knowledgeVersion, knowledgeArticleCount } from '../knowledge/index.js'`.

**Step 8: Run the whole suite and the type check**

Run: `npm test && npx tsc --noEmit`
Expected: PASS. A test that used to rely on articles being loaded at import time now fails. Make it call
`initKnowledge({ KB_PATH: <fixture> })` first, as in Step 2.

**Step 9: Compare with the old prompt text**

```bash
KB_PATH=/Users/asby/Desktop/Dev/crmchat-knowledge npx tsx -e \
  "import('./src/knowledge/index.ts').then(async m => { await m.initKnowledge(); process.stdout.write(m.knowledgeBaseText()) })" \
  > /private/tmp/claude-501/s/483809354283/scratchpad/bot-kb-after.txt
diff /private/tmp/claude-501/s/483809354283/scratchpad/bot-kb-before.txt /private/tmp/claude-501/s/483809354283/scratchpad/bot-kb-after.txt | grep '^[<>] <article' 
```

Expected: the article list differs only by:
- the two renames (`osint-tools-for-telegram-outreach.md`, `how-to-sell-ppv-on-telegram.md`);
- the new `finding-b2b-decision-makers-telegram.md`.

The body diff (without `grep`) should show only the merges from Task 6, the brand normalization and the
new article. Anything else is a bug: stop and find it.

**Step 10: Commit**

```bash
git add -A && git commit -m "feat(knowledge): load the shared crmchat-knowledge base"
```

---

### Task 12: Reload webhook

**Files:**
- Create: `BOT/src/knowledge/webhook.ts`
- Modify: `BOT/src/index.ts` (mount before the `/api` auth middleware)
- Test: `BOT/src/knowledge/webhook.test.ts`

**Step 1: Write the failing test**

```ts
// src/knowledge/webhook.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kbSecretMatches } from './webhook.js'

test('kbSecretMatches', () => {
  assert.equal(kbSecretMatches('s3cret', 's3cret'), true)
  assert.equal(kbSecretMatches('wrong!', 's3cret'), false)
  assert.equal(kbSecretMatches('short', 's3cret'), false)
  assert.equal(kbSecretMatches(undefined, 's3cret'), false)
  assert.equal(kbSecretMatches('anything', undefined), false) // no secret configured: the webhook is closed
  assert.equal(kbSecretMatches('', ''), false)
})
```

**Step 2: Run it and watch it fail**

Run: `npx tsx --test src/knowledge/webhook.test.ts`
Expected: FAIL, the module is missing.

**Step 3: Implement**

```ts
// src/knowledge/webhook.ts
import { timingSafeEqual } from 'node:crypto'
import type { Request, Response } from 'express'
import { reloadKnowledge, knowledgeVersion } from './index.js'

export function kbSecretMatches(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Called by crmchat-knowledge's GitHub Action after a push to main. */
export async function kbWebhook(req: Request, res: Response) {
  if (!kbSecretMatches(req.get('x-kb-secret'), process.env.KB_RELOAD_SECRET)) {
    res.status(401).json({ error: 'unauthorized' })
    return
  }
  try {
    const articles = await reloadKnowledge()
    res.json({ ok: true, articles, version: knowledgeVersion() })
  } catch (error) {
    console.error('Knowledge reload from webhook failed:', error)
    res.status(500).json({ error: 'reload failed; the previous articles stay loaded' })
  }
}
```

**Step 4: Mount it.** In `src/index.ts`, add `import { kbWebhook } from './knowledge/webhook.js'`. Add the
line below right after `app.use('/api/auth', createAuthRouter())`, so that it comes before any
`authMiddleware`:

```ts
  app.post('/kb/webhook', kbWebhook)
```

**Step 5: Run the tests and the type check**

Run: `npm test && npx tsc --noEmit`
Expected: PASS

**Step 6: Smoke test locally**

```bash
KB_PATH=/Users/asby/Desktop/Dev/crmchat-knowledge KB_RELOAD_SECRET=dev npm run dev
# second terminal:
curl -s -X POST localhost:${PORT:-3000}/kb/webhook -H 'X-KB-Secret: dev'   # {"ok":true,"articles":43,"version":"local"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:${PORT:-3000}/kb/webhook   # 401
```

**Step 7: Commit, and document the env vars in `.env.example`**

Add to `.env.example`:

```
# Shared knowledge base (see crmchat-knowledge/README.md)
KB_PATH=../crmchat-knowledge
# Production:
# KB_REPO=asby135/crmchat-knowledge
# KB_GITHUB_TOKEN=
# KB_RELOAD_SECRET=
```

```bash
git add -A && git commit -m "feat(knowledge): reload webhook for crmchat-knowledge pushes"
```

---

### Task 13: Deploy the bot (CHECKPOINT)

Ask the user, then:

1. **The user creates a fine-grained GitHub token** in GitHub settings: repository `crmchat-knowledge`
   only, permission Contents read-only. It cannot be made from the CLI.
2. **Set the Railway variables** on the bot service:
   - `KB_REPO=asby135/crmchat-knowledge`
   - `KB_GITHUB_TOKEN=<token>`
   - `KB_RELOAD_SECRET=$(openssl rand -hex 24)`
3. **Merge `shared-kb` and let Railway deploy.** Check the deploy log for
   `Loaded 43 knowledge articles (version <sha>)`.
4. **Set the GitHub secrets** on `crmchat-knowledge`:
   - `SUPPORT_BOT_KB_WEBHOOK_URL=https://<bot host>/kb/webhook`
   - `KB_RELOAD_SECRET=<same value>`
5. **Test the full path.** Push a trivial edit to `crmchat-knowledge` main, then check that the Action's
   reload step succeeds and that `GET /api/knowledge/status` shows the new SHA.
6. **Only then delete the old folder.** Run `git rm -r knowledge` in the bot repo, commit
   `chore: drop the local knowledge copy; it lives in crmchat-knowledge`, and push.

---

## Phase C: SEOBot

Work on a branch: `git switch -c shared-kb` in `SEO`. The 9 uncommitted `knowledge/` edits are already in
`crmchat-knowledge`. Leave them uncommitted until Task 16 deletes the folder.

### Task 14: Capture, then load from the shared base

**Files:**
- Create: `SEO/src/services/kb-source.ts` (a verbatim copy)
- Modify: `SEO/src/services/kb.ts`
- Modify: `SEO/src/index.ts:35-41`
- Modify: `SEO/src/routes/kb.ts`
- Modify: `SEO/src/lib/env.ts:29` (remove `KB_PATH`)
- Test: `SEO/src/services/kb.init.test.ts`

**Step 1: Capture the old context**

```bash
cd "/Users/asby/Desktop/Dev/Framer Plugin (SEOBot)"
npx tsx -e "import('./src/services/kb.ts').then(m => { m.loadKB('./knowledge'); process.stdout.write(m.fullKBContext()) })" \
  > /private/tmp/claude-501/s/483809354283/scratchpad/seo-kb-before.txt
```

**Step 2: Copy the loader**

```bash
cp /Users/asby/Desktop/Dev/crmchat-knowledge/loader/kb-source.ts src/services/kb-source.ts
```

**Step 3: Write the failing test**

```ts
// src/services/kb.init.test.ts
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initKB, getKBArticleCount, getKBArticle, getKBVersion } from "./kb.js";

function kb(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "seo-kb-"));
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  return root;
}
const doc = (audience: string, body: string) =>
  `---\naudience: [${audience}]\nstatus: current\nverified: 2026-12-08\n---\n${body}`;

describe("initKB", () => {
  it("loads the seo audience without frontmatter", async () => {
    const root = kb({
      "site/pricing-page.md": doc("seo", "# Pricing page\n"),
      "internal/telegram-spam-block.md": doc("support", "# Spam block\n"),
    });
    await initKB({ KB_PATH: root });
    expect(getKBArticleCount()).toBe(1);
    expect(getKBArticle("pricing-page.md")?.content).toBe("# Pricing page\n");
    expect(getKBVersion()).toBe("local");
  });
});
```

Check `getKBArticle`'s signature at `src/services/kb.ts:144` and adjust the call if it takes more than a
file name.

**Step 4: Run it and watch it fail**

Run: `npx vitest run src/services/kb.init.test.ts`
Expected: FAIL, `initKB` is not exported.

**Step 5: Implement in `src/services/kb.ts`.**

Refactor `loadKB(dir)` so that it reads the files and hands them to a new `setDocs`. Keep its signature,
because the existing tests call it with frontmatter-free fixtures:

```ts
import { loadKb, kbOptionsFromEnv } from "./kb-source.js";

let kbVersion = "none";

function setDocs(docs: { filename: string; content: string }[]): void {
  articles = docs.map(({ filename, content }) => ({
    filename,
    title: extractTitle(content, filename),
    content,
    terms: computeTF(content),
  }));
  fullContext = null;
  logger.info({ count: articles.length, version: kbVersion }, "Knowledge base loaded");
}

/** Plain .md files in one folder. Used by tests with small fixtures. */
export function loadKB(dir: string): void {
  kbVersion = "local";
  setDocs(
    readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => ({ filename: f, content: readFileSync(join(dir, f), "utf-8") })),
  );
}

/** The seo audience of crmchat-knowledge: KB_REPO in production, KB_PATH or ../crmchat-knowledge locally. */
export async function initKB(env: Record<string, string | undefined> = process.env): Promise<void> {
  const snapshot = await loadKb(kbOptionsFromEnv(env, { audience: "seo", path: "../crmchat-knowledge" }));
  kbVersion = snapshot.version;
  setDocs(snapshot.docs.map((d) => ({ filename: d.filename, content: d.body })));
}

export function getKBVersion(): string {
  return kbVersion;
}
```

**Step 6: Run the new and existing KB tests**

Run: `npx vitest run src/services/kb`
Expected: PASS

**Step 7: Startup, routes, env**

- `src/index.ts`: replace the `try { loadKB(env.KB_PATH) … } catch { logger.warn(…) }` block with:

  ```ts
  // Fatal on purpose: generating without the knowledge base produces unsourced claims.
  await initKB();
  logger.info({ count: getKBArticleCount(), version: getKBVersion() }, "KB ready");
  ```

  Fix the import line to match.
- `src/routes/kb.ts`:
  - `/refresh` becomes `async`, calls `await initKB()`, and returns
    `{ status: "refreshed", articles, version: getKBVersion() }`. On error it returns 500 and the old KB
    stays.
  - `GET /` returns `{ articles, version }`.
  - Add the webhook:

    ```ts
    import { timingSafeEqual } from "node:crypto";

    export function kbSecretMatches(given: string | undefined, expected: string | undefined): boolean {
      if (!given || !expected) return false;
      const a = Buffer.from(given);
      const b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    }

    const kbWebhook = new Hono();
    kbWebhook.post("/", async (c) => {
      if (!kbSecretMatches(c.req.header("x-kb-secret"), process.env.KB_RELOAD_SECRET)) {
        return c.json({ error: "unauthorized" }, 401);
      }
      try {
        await initKB();
        return c.json({ ok: true, articles: getKBArticleCount(), version: getKBVersion() });
      } catch (e) {
        logger.error({ error: e instanceof Error ? e.message : String(e) }, "KB reload from webhook failed");
        return c.json({ error: "reload failed; the previous KB stays loaded" }, 500);
      }
    });

    export { kb, kbWebhook };
    ```

  - In `src/index.ts`, mount `app.route("/api/kb-webhook", kbWebhook);` next to the other public route
    (`/api/status`), before auth is applied.
- `src/lib/env.ts`: delete the `KB_PATH` line. Then
  `grep -rn "env.KB_PATH" src` must return nothing.

**Step 8: Point the old DataNewton references at the new article**

- `src/services/kb.ts` (the `PINS` entry near line 69): change `file` to
  `"finding-b2b-decision-makers-telegram.md"`. Update the comment, because the pin now prefers AI Lead
  Search for decision-maker and founder topics.
- `src/services/taxonomy.ts` (around lines 309 and 324): in both `kb_hints`, replace
  `"finding-decision-makers-ru-cis.md"` with `"finding-b2b-decision-makers-telegram.md"`.
- `src/services/kb.pin.test.ts` and `src/services/generator.pricing.test.ts`: they load the repo's
  `knowledge/` folder, which will be deleted. Point them at the shared base with
  `await initKB({ KB_PATH: "../crmchat-knowledge" })`, and skip them when that folder is missing:
  `describe.skipIf(!existsSync("../crmchat-knowledge"))`. Update any expectation that names the old file.

**Step 9: Full suite, type check, and the context diff**

```bash
npm test -- --run && npx tsc --noEmit
KB_PATH=/Users/asby/Desktop/Dev/crmchat-knowledge npx tsx -e \
  "import('./src/services/kb.ts').then(async m => { await m.initKB(); process.stdout.write(m.fullKBContext()) })" \
  > /private/tmp/claude-501/s/483809354283/scratchpad/seo-kb-after.txt
diff <(grep '^--- KB doc' /private/tmp/claude-501/s/483809354283/scratchpad/seo-kb-before.txt) \
     <(grep '^--- KB doc' /private/tmp/claude-501/s/483809354283/scratchpad/seo-kb-after.txt)
```

Expected doc-list changes, and nothing else:
- the two renames;
- the new `finding-b2b-decision-makers-telegram.md`;
- a changed title for `finding-decision-makers-ru-cis.md` (now a notice).

**Step 10: Commit**

```bash
git add src && git commit -m "feat(kb): load the shared crmchat-knowledge base; reload webhook"
```

---

### Task 15: Dockerfile

**Files:**
- Modify: `SEO/Dockerfile`

**Step 1:** Delete these lines:

```
COPY knowledge/ ./knowledge/
ENV KB_PATH=./knowledge
```

Rename the comment above `COPY src/db/schema.sql` to `# Copy schema`.

**Step 2:** Build the image and start it without the KB env vars, to see the loud failure:

```bash
docker build -t seobot-kb-test . && docker run --rm seobot-kb-test 2>&1 | tail -3
```

Expected: the process exits with `Set KB_PATH (a local clone) or KB_REPO` or an ENOENT on
`../crmchat-knowledge`. It must not serve requests without a KB.

**Step 3: Commit**

```bash
git add Dockerfile && git commit -m "build: the knowledge base is downloaded at startup, not baked in"
```

---

### Task 16: Deploy SEOBot (CHECKPOINT)

Ask the user, then do the same as Task 13 on SEOBot's production host:

1. Create one more fine-grained token for this service (or reuse the bot's, if the user prefers).
2. Set `KB_REPO`, `KB_GITHUB_TOKEN` and `KB_RELOAD_SECRET` on the host.
3. Deploy, and check for `KB ready` with the SHA.
4. Add `SEOBOT_KB_WEBHOOK_URL=https://<seobot host>/api/kb-webhook` to the `crmchat-knowledge` secrets.
5. Push a trivial KB edit and confirm both reload steps succeed.
6. Delete the old folder: `git rm -r knowledge` (this also discards the 9 uncommitted edits, which already
   live in `crmchat-knowledge`). Commit and push.

---

## Phase D: wrap-up

### Task 17: Memory and handover

1. Update the assistant memory (`MEMORY.md` index plus one file): the knowledge base lives in
   `asby135/crmchat-knowledge`, cloned at `~/Desktop/Dev/crmchat-knowledge`. Edit it there; both projects
   load it.
2. Report to the user:
   - the `MIGRATION-NOTES.md` conflicts (facts that differed between copies) and the credit discrepancies
     from Task 8 Step 3, for a decision;
   - the onboarding steps for a colleague (README "Get started");
   - that the Tobira site agent still has its own copy of Help Center pages. Reading Tobira from this repo
     is a possible next step, out of scope here.
