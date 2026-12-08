import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { logger } from "../lib/logger.js";
import { loadKb, kbOptionsFromEnv, type KbSnapshot, type LoadKbOptions } from "./kb-source.js";
import { DEFAULT_NICHES } from "./taxonomy.js";

interface KBArticle {
  filename: string;
  title: string;
  content: string;
  terms: Map<string, number>; // term -> TF score
  /** From frontmatter (initKB only): the file name of the doc that replaces this one. */
  replacedBy?: string;
}

/**
 * The crmchat pricing page. Comparisons always carry it (see
 * withPricingForComparisons in generator.ts), so a base without it is refused.
 * Lives here, not in generator.ts, because generator.ts imports this module.
 */
export const PRICING_DOC = "pricing.md";

let articles: KBArticle[] = [];
let fullContext: string | null = null;
/** Short commit SHA of the loaded base, "local" for a folder, "none" before the first load. */
let kbVersion = "none";

// Overlapping loads (two webhook pushes in a row, or a webhook during a manual
// refresh) can resolve out of order. Only a load started after the one last
// applied may replace it, so a slow older download never rolls the base back.
let started = 0;
let applied = 0;

/** Local clone next to this repo; production sets KB_REPO instead. */
const DEFAULT_KB_PATH = resolve(process.cwd(), "../crmchat-knowledge");

/** Replace the loaded base. Version and docs are always set together, by the caller. */
function setDocs(
  version: string,
  docs: { filename: string; content: string; replacedBy?: string }[]
): void {
  articles = docs.map(({ filename, content, replacedBy }) => ({
    filename,
    title: extractTitle(content, filename),
    content,
    terms: computeTF(content),
    replacedBy,
  }));
  kbVersion = version;
  fullContext = null;
  logger.info({ count: articles.length, version: kbVersion }, "Knowledge base loaded");
}

/**
 * Plain .md files in one folder, no frontmatter handling. Used by tests with
 * small fixtures; the service loads the shared base through initKB.
 * Simple TF-IDF matching — semantic search is overkill for a few dozen docs.
 */
export function loadKB(dir: string): void {
  const docs = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({ filename: f, content: readFileSync(join(dir, f), "utf-8") }));
  // A synchronous load supersedes any download still in flight.
  applied = ++started;
  setDocs("local", docs);
}

/**
 * The seo audience of crmchat-knowledge: KB_REPO (+ KB_GITHUB_TOKEN) in
 * production, KB_PATH or ../crmchat-knowledge locally. Frontmatter is stripped.
 *
 * Throws if the base cannot be loaded and keeps whatever was loaded before: the
 * caller decides whether that is fatal (startup) or not (refresh, webhook).
 * `load` is there for tests; it defaults to the real loader.
 */
export async function initKB(
  env: Record<string, string | undefined> = process.env,
  load: (opts: LoadKbOptions) => Promise<KbSnapshot> = loadKb
): Promise<void> {
  const opts = kbOptionsFromEnv(env, { audience: "seo", path: DEFAULT_KB_PATH });
  const source = opts.repo ? `repo ${opts.repo}` : `path ${opts.path}`;
  const gen = ++started;
  let snapshot: KbSnapshot;
  try {
    snapshot = await load(opts);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Knowledge base failed to load from ${source}: ${reason}`, { cause: error });
  }
  const loaded = new Set(snapshot.docs.map((d) => d.filename));
  if (!loaded.has(PRICING_DOC)) {
    // Refused before anything is applied, so the previous base stays loaded.
    throw new Error(
      `Knowledge base from ${source} (version ${snapshot.version}) has no ${PRICING_DOC}; comparisons need it`
    );
  }
  if (gen < applied) {
    logger.info({ version: snapshot.version }, "Skipped a KB load superseded by a newer one");
    return;
  }
  applied = gen;
  warnAboutMissingFiles(loaded, snapshot.version);
  setDocs(
    snapshot.version,
    snapshot.docs.map((d) => ({
      filename: d.filename,
      content: d.body,
      replacedBy: d.meta.replaced_by ? asFilename(d.meta.replaced_by) : undefined,
    }))
  );
}

/** replaced_by names a doc without ".md" ("finding-b2b-decision-makers-telegram"). */
function asFilename(name: string): string {
  return name.endsWith(".md") ? name : `${name}.md`;
}

/**
 * Files this code names that the base lacks. Not fatal: a missing pin or hint
 * costs some grounding, not correctness. The pricing page is checked above.
 */
function warnAboutMissingFiles(loaded: Set<string>, version: string): void {
  const named = new Set([
    ...NOT_SEARCHABLE,
    ...PINS.map((p) => p.file),
    ...DEFAULT_NICHES.flatMap((n) => n.kb_hints),
  ]);
  const missing = [...named].filter((f) => !loaded.has(f)).sort();
  if (missing.length > 0) {
    logger.warn({ missing, version }, "Knowledge base is missing files the SEO engine names (pins, kb_hints, unsearchable pages)");
  }
}

export function getKBVersion(): string {
  return kbVersion;
}

/**
 * Every KB doc in one block, in filename order.
 *
 * The writer, the revision pass and the fact-checker read the whole knowledge
 * base rather than the 4 docs TF-IDF picks: a pick missed pricing.md on
 * comparisons and the articles shipped without crmchat's own price. The block
 * goes in as a cached prompt prefix, so it must be byte-identical between
 * calls; it changes only when the KB does (a deploy or a reload).
 */
export function fullKBContext(): string {
  if (fullContext === null) {
    fullContext = [...articles]
      .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
      .map((a) => `--- KB doc: ${a.filename} (${a.title}) ---\n${a.content.trim()}`)
      .join("\n\n");
  }
  return fullContext;
}

/**
 * Retrieval pins: for topics where one KB doc describes the strategically
 * preferred approach, TF-IDF alone can bury it under more numerous docs about
 * an adjacent approach. A pin force-includes its doc (at the top of the result)
 * whenever the query matches one of its trigger phrases — so the preferred
 * workflow is always in front of the generator, not crowded out.
 *
 * Matching is whole-word/phrase (see queryMatchesKeyword) so short triggers
 * like "cis" don't match substrings such as "decision".
 */
interface KBPin {
  file: string;
  keywords: string[];
}

const PINS: KBPin[] = [
  {
    // Prefer AI Lead Search (find B2B decision-makers on Telegram, then reach
    // them from CRMChat) over group parsing for decision-maker / founder / B2B
    // prospect-sourcing topics. This pin used to point at the DataNewton
    // workflow page, which is now a deprecation notice.
    file: "finding-b2b-decision-makers-telegram.md",
    keywords: [
      "decision maker",
      "decision makers",
      "decision-maker",
      "decision-makers",
      "founder",
      "founders",
      "business owner",
      "business owners",
      "prospect list",
      "prospect database",
      "lead list",
      "company database",
      "datanewton",
      "cis",
    ],
  },
];

/** Whole-word / phrase match of `keyword` against `query`. */
function queryMatchesKeyword(query: string, keyword: string): boolean {
  const norm =
    " " +
    query
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim() +
    " ";
  return norm.includes(" " + keyword + " ");
}

/**
 * Find the top-k most relevant KB articles for a given query.
 * Returns the full content of matched articles for context injection.
 *
 * Pinned docs (see PINS) whose trigger phrases appear in the query are placed
 * first and always included; remaining slots are filled by TF-IDF relevance.
 */
export function searchKB(
  query: string,
  topK = 3
): Array<{ filename: string; title: string; content: string; score: number }> {
  if (articles.length === 0) return [];

  const queryTerms = [...new Set(tokenize(query))];
  const idf = computeIDF(queryTerms);

  // A term on most pages ("telegram", "crm") says nothing about which page
  // fits, but its IDF never fell below 1, so it decided matches on its own.
  // If EVERY query term is that common ("telegram outreach"), fall back to all
  // of them — returning nothing for a core head term set low_kb_match on it.
  const uncommon = queryTerms.filter((t) => documentShare(t) < UBIQUITOUS_SHARE);
  const informative = uncommon.length > 0 ? uncommon : queryTerms;
  // And a page must share at least two such terms with the query (one, for a
  // one-term query). Any single overlap used to count: "how to bake sourdough
  // bread at home" matched the privacy policy, so the low_kb_match flag could
  // never fire for an off-topic topic.
  const minMatched = Math.min(2, informative.length);

  const scored = articles.map((article) => {
    if (NOT_SEARCHABLE.has(article.filename)) return { ...article, score: 0 };
    let score = 0;
    let matched = 0;
    for (const term of informative) {
      const tf = article.terms.get(term) || 0;
      if (tf === 0) continue;
      matched++;
      score += tf * (idf.get(term) || 0);
    }
    return { ...article, score: matched >= minMatched ? score : 0 };
  });

  const byFile = new Map(scored.map((a) => [a.filename, a]));
  const ranked = scored
    .filter((a) => a.score > 0)
    .sort((a, b) => b.score - a.score);

  const out: typeof scored = [];
  const seen = new Set<string>();

  // 1. Pinned docs first (guaranteed inclusion, even if TF-IDF score is 0).
  for (const pin of PINS) {
    if (!pin.keywords.some((k) => queryMatchesKeyword(query, k))) continue;
    const art = byFile.get(pin.file);
    if (art && !seen.has(pin.file)) {
      out.push(art);
      seen.add(pin.file);
    }
  }

  // 2. Fill remaining slots with top TF-IDF matches.
  for (const a of ranked) {
    if (out.length >= topK) break;
    if (!seen.has(a.filename)) {
      out.push(a);
      seen.add(a.filename);
    }
  }

  return out
    .slice(0, topK)
    .map(({ filename, title, content, score }) => ({
      filename,
      title,
      content,
      score,
    }));
}

export function getKBArticleCount(): number {
  return articles.length;
}

/**
 * Fetch a KB doc by filename, for callers that know exactly which grounding
 * they want rather than relying on TF-IDF to surface it.
 *
 * Used by the seeder's `kb_hints`: niches with thin keyword overlap (RU SaaS,
 * currency exchanges) retrieve noise from a relevance search, so their
 * grounding is pinned explicitly instead.
 */
export function getKBArticle(
  filename: string
): { filename: string; title: string; content: string } | undefined {
  let found = articles.find((a) => a.filename === filename);
  if (!found) return undefined;
  // A deprecated doc names its replacement; stored settings (a niche's
  // kb_hints in the production DB) can still name the old file. One hop: a
  // replacement that is itself replaced is still better than the notice.
  if (found.replacedBy && found.replacedBy !== found.filename) {
    const replacement = articles.find((a) => a.filename === found!.replacedBy);
    if (replacement) found = replacement;
  }
  return { filename: found.filename, title: found.title, content: found.content };
}

// --- Internal helpers ---

function extractTitle(content: string, filename: string): string {
  const match = content.match(/^#\s+(.+)/m);
  if (match) return match[1].trim();
  return filename.replace(/\.md$/, "").replace(/-/g, " ");
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t))
    .map(stem);
}

function computeTF(text: string): Map<string, number> {
  const tokens = tokenize(text);
  const freq = new Map<string, number>();
  for (const t of tokens) {
    freq.set(t, (freq.get(t) || 0) + 1);
  }
  // Normalize by doc length
  const len = tokens.length || 1;
  const tf = new Map<string, number>();
  for (const [term, count] of freq) {
    tf.set(term, count / len);
  }
  return tf;
}

/**
 * Pages search never returns. Legal text is long and full of generic words
 * ("data", "client", "service", "providers"), so long persona queries matched
 * it — the privacy policy grounded media-buying seeds — and it is never what an
 * article should be grounded in. Still reachable by name (getKBArticle).
 */
const NOT_SEARCHABLE = new Set(["privacy-policy.md", "data-handling-policy.md"]);

/** A term on at least this share of pages carries no signal about which fits. */
const UBIQUITOUS_SHARE = 0.8;

function documentShare(term: string): number {
  if (articles.length === 0) return 0;
  let count = 0;
  for (const a of articles) if (a.terms.has(term)) count++;
  return count / articles.length;
}

/**
 * Fold word forms onto one term: "parse", "parser" and "parsing" were three
 * different words, so "How to Parse Telegram Groups" missed the group-parser
 * pages under any scoring. Crude on purpose — it only has to be consistent
 * between query and page, which it is, since both go through tokenize.
 */
function stem(word: string): string {
  let w = word;
  for (const suffix of ["ations", "ation", "ings", "ing", "ers", "er", "ies", "es", "ed", "s"]) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 4) {
      w = suffix === "ies" ? `${w.slice(0, -3)}y` : w.slice(0, -suffix.length);
      break;
    }
  }
  // "parse" and "parsing" must meet at "pars", "message" and "messages" at
  // "messag": drop a trailing e, whether or not a suffix came off.
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function computeIDF(queryTerms: string[]): Map<string, number> {
  const n = articles.length || 1;
  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    let docCount = 0;
    for (const article of articles) {
      if (article.terms.has(term)) docCount++;
    }
    // Standard IDF with smoothing
    idf.set(term, Math.log((n + 1) / (docCount + 1)) + 1);
  }
  return idf;
}

const STOP_WORDS = new Set([
  // Listicle words: "best"/"top" match every page that praises anything, and
  // left "Best Telegram CRM" ranked by "best" alone.
  "best",
  "top",
  "the",
  "and",
  "for",
  "are",
  "but",
  "not",
  "you",
  "all",
  "can",
  "had",
  "her",
  "was",
  "one",
  "our",
  "out",
  "has",
  "have",
  "been",
  "from",
  "this",
  "that",
  "with",
  "they",
  "will",
  "each",
  "make",
  "like",
  "how",
  "what",
  "when",
  "which",
  "their",
  "there",
  "these",
  "than",
  "other",
  "into",
  "could",
  "would",
  "about",
  "your",
  "also",
  "just",
  "more",
  "some",
  "very",
  "then",
]);

/**
 * How much of one knowledge-base page reaches a prompt.
 *
 * Was 2,000, which cut 49 of 63 pages — pricing.md mid-table, the RU/CIS
 * workflow before its setup steps. Then 8,000, which cut creator-agency-
 * telegram.md (11K) before its Telegram Stars section and its "Do not claim"
 * list, so the first creator-agency articles (Nov 2026) said almost nothing
 * about getting paid. 12,000 passes every page but the privacy policy, and a
 * bound keeps four retrieved pages to ~12K tokens.
 */
export const KB_EXCERPT_CHARS = 12000;

export function kbExcerpt(content: string): string {
  if (content.length <= KB_EXCERPT_CHARS) return content;
  return `${content.slice(0, KB_EXCERPT_CHARS)}\n[…page truncated]`;
}
