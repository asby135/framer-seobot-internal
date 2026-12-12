import { nanoid } from "nanoid";
import { connect } from "framer-api";
import { getDb } from "../db/index.js";
import { env } from "../lib/env.js";
import { logger } from "../lib/logger.js";
import { getSetting, setSetting } from "./settings.js";
import { DEFAULT_NICHES, type Niche } from "./taxonomy.js";
import { seedTopics, getCoveredTopics } from "./seeder.js";
import { proposeTitle } from "./title.js";
import { enqueueGeneration } from "./queue.js";
import { syncToFramer } from "./framer-sync.js";
import { createPublishDebouncer } from "./publish-debounce.js";
import { createRunner, localDateKey, type Runner } from "./scheduler.js";
import { createGateHandlers, type KeywordRow, type ArticleRow } from "./gates.js";
import { runNightly, type TitleProposal } from "./autopilot.js";
import { poolTarget } from "./selection.js";
import { runCompetitorCheckLive, weeklyLastRun } from "./competitor-topics.js";
import { buildDigest, buildKeyboard, sendMessage, sendDocument, editMessage, alert, escapeHtml } from "./notify.js";
import { sourceTag } from "../lib/topic-source.js";
import { setArticleReadyHandler, setGenerationCrashHandler, setTranslationCompleteHandler, enqueueTranslation } from "./queue.js";

/**
 * Assembles the real dependencies for the autopilot.
 *
 * Everything above this file is injected and unit-tested; this is the only
 * place the pieces meet the database, Anthropic, Telegram and Framer.
 */

const PUBLISH_DEBOUNCE_MS = 5 * 60 * 1000;

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * Cap on framer.publish().
 *
 * The API's own limit is 600s, and a hung publish therefore cost 20 minutes
 * before reporting — two attempts plus the retry delay — with nothing said in
 * between. publish() creates a deployment and returns without waiting for
 * optimization, so it has no business taking minutes; failing at three tells
 * the operator far sooner that the site needs publishing by hand.
 */
const PUBLISH_CALL_TIMEOUT_MS = 3 * 60 * 1000;

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not return within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Log why Framer's most recent deployment is unhappy. Diagnostics only. */
async function logRecentDeploymentIssues(framer: {
  listDeployments(limit?: number): AsyncIterable<{ id: string }>;
  getDeploymentIssues(id: string): AsyncIterable<{ severity: string; message: string }>;
}): Promise<void> {
  try {
    let latest: string | null = null;
    for await (const d of framer.listDeployments(1)) {
      latest = d.id;
      break;
    }
    if (!latest) return;

    const issues: Array<{ severity: string; message: string }> = [];
    for await (const issue of framer.getDeploymentIssues(latest)) {
      issues.push({ severity: issue.severity, message: issue.message });
      if (issues.length >= 20) break;
    }
    if (issues.length > 0) {
      logger.warn({ deploymentId: latest, issues }, "Framer deployment issues");
    }
  } catch (e) {
    logger.debug(
      { error: e instanceof Error ? e.message : "unknown" },
      "Could not read deployment issues"
    );
  }
}

/** Publish the Framer site and deploy to custom domains. */
async function publishFramerSite(): Promise<void> {
  const framer = await connect(env.FRAMER_PROJECT_URL, env.FRAMER_API_KEY);
  try {
    let deploymentId: string;
    try {
      const { deployment } = await withTimeout(
        framer.publish(),
        PUBLISH_CALL_TIMEOUT_MS,
        'Framer "publish"'
      );
      deploymentId = deployment.id;
    } catch (e) {
      // A failed publish reports only its own timeout, which says nothing about
      // the cause. "Assertion Error: The importMap has to exist on the module"
      // is a project BUILD problem, not a transport one, and no amount of
      // retrying fixes it — so read the last deployment's issues, which is
      // where Framer actually explains itself.
      await logRecentDeploymentIssues(framer);
      throw e;
    }

    const hostnames = await framer.deploy(deploymentId);
    logger.info({ deploymentId, hostnames: hostnames.length }, "Framer site published");
  } finally {
    await framer.disconnect();
  }
}

/**
 * The public URL of an article, or its bare slug when SITE_URL is unset.
 *
 * SITE_URL carries the path prefix (https://crmchat.ai/blog), because the slug
 * alone does not resolve — crmchat.ai/<slug> is a 404 and /articles/<slug>
 * 308s to /blog/<slug>.
 */
export function articleUrl(slug: string, siteUrl: string = env.SITE_URL): string {
  const base = siteUrl.replace(/\/+$/, "");
  return base ? `${base}/${slug}` : `/${slug}`;
}

/** How many digests' Approve-all buttons keep working. Two weeks of nights. */
const TRACKED_DIGESTS = 14;

interface TrackedDigest {
  id: string;
  keywordIds: string[];
}

/**
 * Record a digest about to be sent: stamp each topic's proposed title (Approve
 * pins it, and selection skips topics already offered), and remember which
 * topics this digest holds, under an id its Approve-all button carries.
 *
 * Approve all used to read one global "latest digest" list, so tapping it on
 * yesterday's message approved tonight's titles.
 */
export function recordDigest(proposals: TitleProposal[]): string {
  const db = getDb();
  const stmt = db.prepare("UPDATE keywords SET proposed_title = ?, updated_at = datetime('now') WHERE id = ?");
  db.transaction((rows: TitleProposal[]) => {
    for (const p of rows) stmt.run(p.title, p.keywordId);
  })(proposals);

  const id = nanoid(10);
  const digests = getSetting<TrackedDigest[]>("digests", []);
  digests.push({ id, keywordIds: proposals.map((p) => p.keywordId) });
  setSetting("digests", digests.slice(-TRACKED_DIGESTS));
  return id;
}

/** Keyword ids of one digest still pending; null if the digest is unknown. */
export function pendingInDigest(digestId: string | undefined): string[] | null {
  if (!digestId) {
    // Digests sent before per-digest tracking carry a bare button. Until the
    // first tracked digest goes out, the old single list is still the right
    // one — tonight's digest may already be in the chat when this ships.
    if (getSetting<TrackedDigest[]>("digests", []).length > 0) return null;
    const legacy = getSetting<string[]>("lastDigestKeywordIds", []);
    if (legacy.length === 0) return null;
    const placeholders = legacy.map(() => "?").join(",");
    const pending = new Set(
      (getDb().prepare(`SELECT id FROM keywords WHERE id IN (${placeholders}) AND status = 'pending'`).all(...legacy) as { id: string }[]).map((r) => r.id)
    );
    return legacy.filter((k) => pending.has(k));
  }
  const digest = getSetting<TrackedDigest[]>("digests", []).find((d) => d.id === digestId);
  if (!digest || digest.keywordIds.length === 0) return digest ? [] : null;
  const placeholders = digest.keywordIds.map(() => "?").join(",");
  const pending = new Set(
    (
      getDb()
        .prepare(`SELECT id FROM keywords WHERE id IN (${placeholders}) AND status = 'pending'`)
        .all(...digest.keywordIds) as { id: string }[]
    ).map((r) => r.id)
  );
  // In digest order, so Approve all generates them in the order shown.
  return digest.keywordIds.filter((k) => pending.has(k));
}

/** Undo recordDigest for a digest that could not be sent. */
export function forgetDigest(digestId: string, keywordIds: string[]): void {
  if (keywordIds.length > 0) {
    const placeholders = keywordIds.map(() => "?").join(",");
    getDb()
      .prepare(`UPDATE keywords SET proposed_title = NULL WHERE id IN (${placeholders}) AND status = 'pending'`)
      .run(...keywordIds);
  }
  setSetting(
    "digests",
    getSetting<TrackedDigest[]>("digests", []).filter((d) => d.id !== digestId)
  );
}

/**
 * Digest lines. The topic is shown under the title only when it differs:
 * since titles became the seeded topics themselves, every digest printed each
 * title twice, in bold and again in italics.
 */
export function digestItems(proposals: TitleProposal[]): Array<{ label: string; sub?: string }> {
  return proposals.map((p) => {
    const label = `${p.title}${sourceTag(p.source)}`;
    return p.title.trim().toLowerCase() === p.query.trim().toLowerCase() ? { label } : { label, sub: p.query };
  });
}

/**
 * The gate-2 message for a failed generation, with Retry and Delete. It was a
 * bare alert, so the failure could be neither retried nor cleared from
 * Telegram, and the topic was simply used up.
 */
export function failureNotice(article: { id: string; title: string; slug: string; error?: string }): {
  text: string;
  buttons: Array<Array<{ text: string; data: string }>>;
} {
  const topic = article.title.replace(/^Failed: /, "");
  const reason = article.error ? `\n\n<i>${escapeHtml(article.error.slice(0, 300))}</i>` : "";
  return {
    text: `⚠️ <b>Generation failed</b>\n\n${escapeHtml(topic)}${reason}`,
    buttons: [
      [
        { text: "🔄 Retry", data: `rgn:${article.id}` },
        { text: "🗑 Delete", data: `del:${article.id}` },
      ],
    ],
  };
}

/**
 * Articles Publish all may publish: in review AND already handed to the
 * operator at gate 2.
 *
 * `draft`/`review` alone is not enough: the generator inserts its row as
 * 'draft' before thumbnails, screenshots and translation are done, and the
 * gate-2 message only goes out afterwards. Publish all used to sweep those up,
 * publishing articles nobody had seen — some without an image or RU.
 */
export function articlesReadyForReview(): string[] {
  return (
    getDb()
      .prepare(
        "SELECT id FROM articles WHERE status IN ('draft','review') AND ready_at IS NOT NULL ORDER BY created_at"
      )
      .all() as { id: string }[]
  ).map((r) => r.id);
}

/**
 * Roll a publish back to review.
 *
 * Clears announced_at too: a deploy that fires mid-sync can announce an
 * article whose sync then fails, and left stamped, its eventual real publish
 * would never be announced.
 */
export function unpublishArticleRow(id: string): void {
  getDb()
    .prepare(
      "UPDATE articles SET status = 'review', published_at = NULL, announced_at = NULL, updated_at = datetime('now') WHERE id = ?"
    )
    .run(id);
}

/**
 * Of `ids`, the articles written to Framer at or after `since` — i.e. those a
 * failed sync had already delivered. Item ids are article ids, and the sync
 * records each batch in framer_sync_state as it lands.
 */
export function articlesSyncedSince(ids: string[], since: string): string[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const landed = new Set(
    (
      getDb()
        .prepare(`SELECT item_id FROM framer_sync_state WHERE item_id IN (${placeholders}) AND synced_at >= ?`)
        .all(...ids, since) as { item_id: string }[]
    ).map((r) => r.item_id)
  );
  return ids.filter((id) => landed.has(id));
}

/**
 * Re-queue every generation a restart interrupted. Returns the keyword ids.
 *
 * The queue lives in memory; the job record on the keyword (generation_job)
 * does not. Called at boot, when the queue is empty, so every recorded job was
 * cut off. A job killed mid-generation may have left its half-written draft
 * (the row is inserted before thumbnails and screenshots); it is discarded so
 * the rerun does not give the topic two articles. Run BEFORE
 * recoverOrphanedReviews, which would otherwise send that draft to review.
 */
export function recoverInterruptedGenerations(
  enqueue: (job: { keywordId: string; query: string; titleOverride?: string; instructions?: string }) => boolean = enqueueGeneration
): string[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, query, generation_job FROM keywords WHERE generation_job IS NOT NULL")
    .all() as Array<{ id: string; query: string; generation_job: string }>;

  const requeued: string[] = [];
  for (const row of rows) {
    // Per row: one bad record must not crash-loop the deploy.
    try {
      const halfWritten = db
        .prepare(
          "SELECT id FROM articles WHERE keyword_id = ? AND status IN ('draft','review') AND ready_at IS NULL"
        )
        .all(row.id) as { id: string }[];
      for (const a of halfWritten) deleteArticleRow(a.id);

      // Release the claim whatever happens next, so the queue can take it.
      db.prepare("UPDATE keywords SET generation_job = NULL WHERE id = ?").run(row.id);

      // Replay only what is still wanted and still unwritten: a topic rejected
      // while it was queued, or one that already has an article (e.g. a failed
      // generation that was being reported), must not be generated again.
      const current = db.prepare("SELECT status FROM keywords WHERE id = ?").get(row.id) as { status: string };
      const hasArticle = db.prepare("SELECT 1 FROM articles WHERE keyword_id = ?").get(row.id);
      if (current.status === "rejected" || hasArticle) continue;

      let recorded: { query?: unknown; titleOverride?: unknown; instructions?: unknown } = {};
      try {
        const parsed: unknown = JSON.parse(row.generation_job);
        if (parsed && typeof parsed === "object") recorded = parsed as typeof recorded;
      } catch {
        // A corrupt record still names the topic; fall back to its query.
      }
      enqueue({
        keywordId: row.id,
        query: typeof recorded.query === "string" ? recorded.query : row.query,
        ...(typeof recorded.titleOverride === "string" ? { titleOverride: recorded.titleOverride } : {}),
        ...(typeof recorded.instructions === "string" ? { instructions: recorded.instructions } : {}),
      });
      requeued.push(row.id);
    } catch (e) {
      logger.error({ keywordId: row.id, error: e instanceof Error ? e.message : "unknown" }, "Could not recover an interrupted generation");
    }
  }

  if (requeued.length > 0) logger.warn({ keywordIds: requeued }, "Re-queued generations a restart interrupted");
  return requeued;
}

/**
 * Send every article a restart cut off before gate 2 back through translation,
 * which hands it to the operator. Returns the ids re-enqueued.
 *
 * The queues live in memory, so a redeploy between "generated" and
 * "translated" leaves a draft/review row that never gets ready_at and never
 * reaches the operator — and Publish all rightly ignores it. Called at boot,
 * when the queues are empty, so every such row is an orphan. Translation skips
 * locales that already exist, so a row that only missed its notification costs
 * nothing.
 */
export function recoverOrphanedReviews(
  enqueue: (job: { articleId: string; force: boolean; notifyWhenReady: boolean }) => void = enqueueTranslation
): string[] {
  const ids = (
    getDb()
      .prepare("SELECT id FROM articles WHERE status IN ('draft','review') AND ready_at IS NULL ORDER BY created_at")
      .all() as { id: string }[]
  ).map((r) => r.id);
  for (const articleId of ids) enqueue({ articleId, force: false, notifyWhenReady: true });
  if (ids.length > 0) logger.warn({ ids }, "Re-enqueued articles a restart cut off before review");
  return ids;
}

/**
 * Published articles the operator has not been told about yet.
 *
 * Derived from a per-article flag rather than "published since the deploy was
 * armed". The timestamp version under-reported: a deploy that fires between
 * two publishes resets the window, and anything on the wrong side of it was
 * never mentioned again. A flag is self-healing — an article missed by one
 * deploy is announced by the next instead of being lost.
 */
export function articlesAwaitingAnnouncement(): Array<{
  id: string;
  title: string;
  slug: string;
}> {
  return getDb()
    .prepare(
      `SELECT id, title, slug FROM articles
       WHERE status = 'published' AND announced_at IS NULL
       ORDER BY published_at`
    )
    .all() as Array<{ id: string; title: string; slug: string }>;
}

/** Stamp articles as announced, once the message has actually been sent. */
export function markAnnounced(ids: string[]): void {
  if (ids.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    "UPDATE articles SET announced_at = datetime('now') WHERE id = ?"
  );
  db.transaction((rows: string[]) => {
    for (const id of rows) stmt.run(id);
  })(ids);
}

/** Tell the operator the site is live, and with what. */
async function announceSitePublished(): Promise<void> {
  const shipped = articlesAwaitingAnnouncement();

  if (shipped.length === 0) {
    await sendMessage("🚀 <b>Site published</b>");
    return;
  }

  const shown = shipped.slice(0, 10);
  const lines = shown.map(
    (a) => `• ${escapeHtml(a.title)}\n  ${escapeHtml(articleUrl(a.slug))}`
  );
  if (shipped.length > shown.length) {
    lines.push(`…and ${shipped.length - shown.length} more`);
  }

  const delivered = await sendMessage(
    `🚀 <b>Site published</b> — ${shipped.length} article${shipped.length === 1 ? "" : "s"} live\n\n${lines.join("\n")}`
  );
  // Stamped only after the send succeeds: a failed message must not silence
  // these articles forever. sendMessage reports a rejection by returning false
  // rather than throwing, which the stamp used to ignore.
  if (delivered) markAnnounced(shipped.map((a) => a.id));
}

const debouncer = createPublishDebouncer({
  delayMs: PUBLISH_DEBOUNCE_MS,
  publish: async () => {
    await publishFramerSite();
    setSetting("publishPendingSince", null);
    await announceSitePublished();
  },
  onError: async (message) => {
    // Leave publishPendingSince set so the next boot retries rather than
    // losing the deploy entirely.
    //
    // Say what still works. A bare "publish failed" reads as "the articles are
    // lost"; they are in the collection and one click from live, and the
    // operator needs to know that is the remaining step.
    await alert(
      `${message}\n\nThe articles ARE synced into the Framer collection — only the site deploy failed. Open the project and hit Publish to ship them.`
    );
  },
});

/**
 * Arm the debounced deploy AND record that one is owed.
 *
 * The timer lives in memory, so a Railway redeploy inside the debounce window
 * would otherwise drop it silently: articles published in the database and
 * pushed to Framer, but the site never deployed and nobody told.
 */
function schedulePublishPersisted(): void {
  if (getSetting<string | null>("publishPendingSince", null) === null) {
    setSetting("publishPendingSince", new Date().toISOString());
  }
  debouncer.schedule();
}

/**
 * Push a changed LIVE article to the site: sync, then the debounced deploy.
 * No-op for an article that is not published. Never rejects — a failure is
 * alerted, since nobody awaits this.
 *
 * Edits and re-translations of published articles used to stop at the
 * database: the site kept the old text until some unrelated publish carried
 * the change out, unannounced.
 */
export async function resyncPublishedArticle(articleId: string): Promise<void> {
  const row = getDb().prepare("SELECT status, title FROM articles WHERE id = ?").get(articleId) as
    | { status: string; title: string }
    | undefined;
  if (!row || row.status !== "published") return;
  try {
    const result = await syncToFramer();
    // Nothing written means nothing to deploy — and a deploy announces itself.
    if (result.written > 0 || result.removed > 0) schedulePublishPersisted();
  } catch (e) {
    await alert(
      `Saved a change to “${row.title}”, but the Framer sync failed: ${e instanceof Error ? e.message : "unknown"}. The live site still has the old version.`
    ).catch(() => undefined);
  }
}

/**
 * Arm the debounced site deploy from outside the Telegram gate.
 *
 * Writing items into the collection is only half of publishing: until Framer
 * deploys, the articles sit in the project as pending changes and the live site
 * does not have them. POST /api/sync/framer pushed items and armed nothing, so
 * a manual sync left the site silently stale.
 */
export function schedulePublishSite(): void {
  schedulePublishPersisted();
}

/** Deploy now instead of waiting out the debounce window. */
export async function publishSiteNow(): Promise<void> {
  schedulePublishPersisted();
  await debouncer.flushNow();
}

/**
 * Has an owed publish already waited out its debounce window?
 *
 * Re-arming on boot RESTARTS the countdown. A process redeploying more often
 * than the window would therefore never deploy at all: every boot pushes the
 * deadline out again, silently, while changes pile up in Framer as pending. A
 * publish owed for longer than the window has already served its debounce.
 */
export function publishIsOverdue(pendingSince: string, now: number, windowMs: number): boolean {
  const owedMs = now - new Date(pendingSince).getTime();
  // A corrupt timestamp yields NaN; re-arm rather than deploy on garbage.
  return Number.isFinite(owedMs) && owedMs >= windowMs;
}

/** On boot, re-arm a deploy that was owed when the process last stopped. */
export function recoverPendingPublish(): void {
  const pending = getSetting<string | null>("publishPendingSince", null);
  if (pending === null) return;

  if (publishIsOverdue(pending, Date.now(), PUBLISH_DEBOUNCE_MS)) {
    logger.warn(
      { pendingSince: pending },
      "Publish owed longer than the debounce window — deploying now instead of re-arming"
    );
    // Failure is already alerted by the debouncer; nothing awaits this.
    publishSiteNow().catch(() => undefined);
    return;
  }

  logger.warn({ pendingSince: pending }, "Publish was owed at shutdown — re-arming");
  debouncer.schedule();
}

/** Flush a pending deploy on shutdown rather than losing it. Never rejects. */
export async function flushPendingPublish(): Promise<void> {
  if (debouncer.isPending()) await debouncer.flushNow().catch(() => undefined);
}

function recentPublishedTitles(limit = 100): string[] {
  // 100 rather than 30: at 5-10 articles a night, 30 titles is only four days
  // of history, far too short a window for the shape-variety rule to work.
  return (
    getDb()
      .prepare(
        "SELECT title FROM articles WHERE status = 'published' ORDER BY published_at DESC LIMIT ?"
      )
      .all(limit) as { title: string }[]
  ).map((r) => r.title);
}

/**
 * Delete an article and its children.
 *
 * Order matters: `foreign_keys = ON` and neither `assets` nor
 * `article_translations` declares ON DELETE CASCADE, so deleting the parent
 * first throws SQLITE_CONSTRAINT_FOREIGNKEY. Every generated article has a
 * thumbnail asset and — now that translation is chained — a translation row,
 * so a parent-first delete fails 100% of the time.
 *
 * Wrapped in a transaction so a partial delete cannot orphan children.
 */
function deleteArticleRow(id: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare("DELETE FROM assets WHERE article_id = ?").run(id);
    db.prepare("DELETE FROM article_translations WHERE article_id = ?").run(id);
    db.prepare("DELETE FROM articles WHERE id = ?").run(id);
  })();
}

export function buildGateHandlers(): ReturnType<typeof createGateHandlers> {
  const db = () => getDb();

  return createGateHandlers({
    getKeyword: (id) =>
      db()
        .prepare("SELECT id, query, status, proposed_title FROM keywords WHERE id = ?")
        .get(id) as KeywordRow | undefined,

    approveKeyword: (id) => {
      db()
        .prepare("UPDATE keywords SET status = 'approved', updated_at = datetime('now') WHERE id = ?")
        .run(id);
    },

    rejectKeyword: (id) => {
      db()
        .prepare("UPDATE keywords SET status = 'rejected', updated_at = datetime('now') WHERE id = ?")
        .run(id);
    },

    enqueueGeneration,

    getArticle: (id) =>
      db()
        .prepare("SELECT id, title, slug, status, content FROM articles WHERE id = ?")
        .get(id) as ArticleRow | undefined,

    publishArticle: (id) => {
      const res = db()
        .prepare(
          `UPDATE articles
           SET status = 'published', published_at = datetime('now'), updated_at = datetime('now')
           WHERE id = ? AND status IN ('draft', 'review')`
        )
        .run(id);
      return res.changes > 0;
    },

    deleteArticle: (id) => {
      deleteArticleRow(id);
    },

    regenerateArticle: (id) => {
      const row = db().prepare("SELECT keyword_id FROM articles WHERE id = ?").get(id) as
        | { keyword_id: string }
        | undefined;
      if (!row) return;
      const kw = db()
        .prepare("SELECT id, query, proposed_title FROM keywords WHERE id = ?")
        .get(row.keyword_id) as KeywordRow | undefined;
      if (!kw) return;

      deleteArticleRow(id);
      // Reset the keyword so the pipeline treats it as awaiting generation
      // again, matching what POST /api/articles/:id/regenerate does.
      db().prepare("UPDATE keywords SET status = 'approved' WHERE id = ?").run(kw.id);

      enqueueGeneration({
        keywordId: kw.id,
        query: kw.query,
        titleOverride: kw.proposed_title ?? undefined,
      });
    },

    syncToFramer,
    schedulePublish: () => schedulePublishPersisted(),

    unpublishArticle: unpublishArticleRow,
    syncClock: () => (db().prepare("SELECT datetime('now') AS t").get() as { t: string }).t,
    syncedSince: articlesSyncedSince,

    /**
     * The topics of the digest a tapped Approve-all belongs to that are still
     * awaiting a decision. Approving, rejecting or generating one drops it out,
     * so Approve all stays idempotent under a double tap.
     */
    pendingProposedKeywordIds: (digestId) => pendingInDigest(digestId),

    reviewArticleIds: () => articlesReadyForReview(),

    recentTitles: () => recentPublishedTitles(),
    proposeTitle,
    saveProposedTitle: (keywordId, title) => {
      db()
        .prepare("UPDATE keywords SET proposed_title = ?, updated_at = datetime('now') WHERE id = ?")
        .run(title, keywordId);
    },

    editMessage,
    alert,

    // Plain, not alert(): an acknowledgement should not arrive wearing a
    // warning triangle.
    progress: async (message) => {
      await sendMessage(escapeHtml(message));
    },
  });
}

/** Send the gate-1 digest and return its Telegram message id. */
async function sendTitleDigest(proposals: TitleProposal[], digestId?: string): Promise<number> {
  const text = buildDigest(
    `${proposals.length} title${proposals.length === 1 ? "" : "s"} proposed`,
    digestItems(proposals)
  );

  const rows = proposals.map((p, i) => [
    { text: `✅ ${i + 1}`, data: `gen:${p.keywordId}` },
    { text: `🔄 ${i + 1}`, data: `rrl:${p.keywordId}` },
    { text: `❌ ${i + 1}`, data: `rej:${p.keywordId}` },
  ]);
  // The digest's own id, so the button approves THIS digest's titles however
  // many digests have been sent since.
  rows.push([{ text: "✅ Approve all", data: `genall:${digestId ?? ""}` }]);

  const delivered = await sendMessage(text, buildKeyboard(rows));
  if (!delivered) {
    // A run that proposed titles nobody saw has not succeeded. Failing here
    // makes the manual trigger report the problem instead of logging "digest
    // sent" over a Telegram rejection.
    throw new Error(
      "Telegram rejected the gate-1 digest — check the logs for its description (usually a wrong chat_id or malformed HTML)"
    );
  }
  return 0; // sendMessage does not surface the id; digest edits are by content
}

/**
 * The article's flags as lines for the gate-2 message, already HTML-escaped.
 *
 * It used to print only the flag names ("⚠️ quality_issues"), so a broken
 * internal link or an unsupported pricing claim looked exactly like routine
 * noise and shipped with one tap. Now the operator sees what is wrong.
 */
export function describeFlags(flags: Record<string, unknown>): string[] {
  const MAX_ITEMS = 3;
  const clip = (s: string) => escapeHtml(s.length > 160 ? `${s.slice(0, 157)}…` : s);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const lines: string[] = [];
  const more = (items: string[]) => (items.length > MAX_ITEMS ? ` (+${items.length - MAX_ITEMS} more)` : "");

  const issues = list(flags.quality_issues);
  for (const i of issues.slice(0, MAX_ITEMS)) lines.push(`⚠️ ${clip(i)}`);
  if (issues.length > MAX_ITEMS) lines[lines.length - 1] += more(issues);

  const claims = list(flags.ungrounded_claims);
  for (const c of claims.slice(0, MAX_ITEMS)) lines.push(`⚠️ Not backed by the knowledge base: ${clip(c)}`);
  if (claims.length > MAX_ITEMS) lines[lines.length - 1] += more(claims);

  if (flags.low_kb_match) lines.push("⚠️ No knowledge-base page matched this topic — check any product claims");
  if (flags.thumbnail_missing) lines.push("⚠️ No thumbnail");
  const shots = list(flags.screenshots_failed);
  if (shots.length > 0) lines.push(`⚠️ ${shots.length} screenshot${shots.length === 1 ? "" : "s"} failed`);

  const known = new Set(["quality_issues", "ungrounded_claims", "low_kb_match", "thumbnail_missing", "screenshots_failed"]);
  for (const key of Object.keys(flags)) if (!known.has(key)) lines.push(`⚠️ ${escapeHtml(key)}`);
  return lines;
}

/**
 * Gate 2: tell the operator an article is ready, and give them the buttons to
 * publish, regenerate or delete it.
 *
 * One message per article rather than a batch digest: the article body goes out
 * as an .html attachment (a 1,500-word body is several times Telegram's
 * 4,096-character message limit), and an attachment belongs with the item it
 * describes. The Publish-all button on each message acts on everything in
 * review, so approving a whole batch is still one tap.
 */
export async function sendArticleReadyDigest(articleId: string): Promise<void> {
  const db = getDb();
  const article = db
    .prepare(
      `SELECT a.id, a.title, a.slug, a.summary, a.content, a.status, a.flags, k.source
         FROM articles a LEFT JOIN keywords k ON k.id = a.keyword_id
        WHERE a.id = ?`
    )
    .get(articleId) as
    | {
        id: string;
        title: string;
        slug: string;
        summary: string | null;
        content: string | null;
        status: string;
        flags: string | null;
        source: string | null;
      }
    | undefined;

  if (!article) {
    logger.warn({ articleId }, "Article-ready: article not found");
    return;
  }

  if (article.status === "generation_failed") {
    let error: string | undefined;
    try {
      error = (JSON.parse(article.flags ?? "{}") as { error?: string }).error;
    } catch {
      /* best-effort */
    }
    const notice = failureNotice({ ...article, error });
    await sendMessage(notice.text, buildKeyboard(notice.buttons));
    return;
  }

  const ru = db
    .prepare("SELECT title FROM article_translations WHERE article_id = ? AND locale = 'ru'")
    .get(articleId) as { title: string } | undefined;

  const words = (article.content ?? "").replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length;

  const flags: string[] = [];
  if (!ru) flags.push("⚠️ RU translation missing");
  try {
    flags.push(...describeFlags(JSON.parse(article.flags ?? "{}") as Record<string, unknown>));
  } catch {
    /* flags column is best-effort metadata */
  }

  const text = [
    `<b>Ready for review</b>`,
    "",
    `<b>${escapeHtml(article.title)}</b>${escapeHtml(sourceTag(article.source))}`,
    ru ? `🇷🇺 ${escapeHtml(ru.title)}` : "",
    "",
    escapeHtml(article.summary ?? ""),
    "",
    `<i>${words} words · ${escapeHtml(articleUrl(article.slug))}</i>`,
    flags.length > 0 ? `\n${flags.join("\n")}` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const keyboard = buildKeyboard([
    [
      { text: "🚀 Publish", data: `pub:${article.id}` },
      { text: "🔄 Regenerate", data: `rgn:${article.id}` },
      { text: "🗑 Delete", data: `del:${article.id}` },
    ],
    [{ text: "🚀 Publish all in review", data: "puball:" }],
  ]);

  await sendMessage(text, keyboard);

  // The body as an attachment: Telegram previews .html inline on mobile, and
  // this keeps the operator off a public URL entirely.
  if (article.content) {
    const doc = renderArticleHtml(article.title, article.content, ru?.title ?? null, articleId);
    await sendDocument(`${article.slug}.html`, doc, escapeHtml(article.title));
  }
}

/** Wrap the stored body fragment in a minimal readable document. */
function renderArticleHtml(
  title: string,
  content: string,
  ruTitle: string | null,
  articleId: string
): string {
  const ruContent =
    (
      getDb()
        .prepare("SELECT content FROM article_translations WHERE article_id = ? AND locale = 'ru'")
        .get(articleId) as { content: string | null } | undefined
    )?.content ?? null;

  return `<!doctype html>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 16px/1.6 -apple-system, system-ui, sans-serif; max-width: 40em; margin: 2em auto; padding: 0 1em; }
  h1 { font-size: 1.6em; line-height: 1.2; }
  hr { margin: 3em 0; border: 0; border-top: 1px solid #ccc; }
  .locale { color: #888; font-size: .8em; text-transform: uppercase; letter-spacing: .08em; }
</style>
<p class="locale">English</p>
<h1>${escapeHtml(title)}</h1>
${content}
${ruContent ? `<hr><p class="locale">Russian</p><h1>${escapeHtml(ruTitle ?? "")}</h1>\n${ruContent}` : ""}`;
}

/** Register the queue hook so finished articles reach gate 2. */
export function registerArticleReadyHandler(): void {
  // A live article's new translation goes to the site; drafts are unaffected.
  setTranslationCompleteHandler((articleId) => resyncPublishedArticle(articleId));
  // A job that throws past the generator's own failure handling leaves its
  // topic 'approved' with no article; say so rather than let it vanish.
  setGenerationCrashHandler(async (query, message) => {
    await alert(`Generation crashed for “${query}”: ${message}. The topic is still approved — regenerate it from the plugin's Generate tab.`);
  });
  setArticleReadyHandler(async (articleId) => {
    await sendArticleReadyDigest(articleId);
  });
}

/**
 * The nightly job, callable on demand.
 *
 * Shared by the scheduler and by POST /api/autopilot/run so the manual trigger
 * exercises exactly the code the clock will run — a trigger that took a
 * different path would prove nothing.
 *
 * `dryRun` skips the digest and returns the titles to the caller instead. It is
 * NOT read-only: topping up still writes seeded topics and advances the
 * rotation cursor, because a rehearsal that skipped seeding would not exercise
 * the prompt that decides what the titles say.
 */
export async function runNightlyJob(dryRun: boolean): Promise<TitleProposal[]> {
      return await runNightly({
        getNiches: () => getSetting<Niche[]>("niches", DEFAULT_NICHES),
        getCursor: () => getSetting("rotationCursor", 0),
        setCursor: (c) => setSetting("rotationCursor", c),

        // proposed_title comes along because selection needs to know which of
        // these have already been through a digest — gate 1 leaves them
        // 'pending', so the column is the only record that they were offered.
        getPending: () =>
          (
            getDb()
              .prepare(
                "SELECT id, query, source, niche, proposed_title FROM keywords WHERE status = 'pending'"
              )
              .all() as Array<{
              id: string;
              query: string;
              source: string;
              niche: string | null;
              proposed_title: string | null;
            }>
          ).map((r) => ({ ...r, proposedTitle: r.proposed_title })),
        poolThreshold: poolTarget(getSetting("poolThreshold", 10), getSetting("maxPerNight", 10)),
        articlesPerNight: () =>
          randomInt(getSetting("minPerNight", 5), getSetting("maxPerNight", 10)),

        seed: async (req) => {
          await seedTopics(`${req.persona}`, req.count, {
            niche: req.niche,
            subniche: req.subniche,
            angle: req.angle,
            kbHints: req.kbHints,
            covered: req.covered,
          });
        },
        getCovered: () => getCoveredTopics(),

        recordProposals: (proposals) => recordDigest(proposals),
        forgetProposals: (proposals, digestId) => {
          if (digestId) forgetDigest(digestId, proposals.map((p) => p.keywordId));
        },

        sendTitleDigest,
        notify: alert,
        saveDigestMessageId: (id) => setSetting("lastDigestMessageId", id),

        dryRun,
      });
}

/** Guards against a manual trigger colliding with the scheduled run. */
let nightlyInFlight: Promise<TitleProposal[]> | null = null;

export async function runNightlyOnce(
  dryRun: boolean
): Promise<{ started: boolean; proposals?: TitleProposal[] }> {
  if (nightlyInFlight) return { started: false };
  nightlyInFlight = runNightlyJob(dryRun).finally(() => {
    nightlyInFlight = null;
  });
  const proposals = await nightlyInFlight;
  // A real run IS today's digest, manual or scheduled. Without this, a manual
  // run shortly before the hour was followed by a second digest at the hour.
  if (!dryRun) {
    setSetting(
      "lastRunDate",
      localDateKey(new Date(), getSetting<string | null>("timezone", null) ?? undefined)
    );
  }
  return { started: true, proposals };
}

/**
 * The scheduled run, never alongside a manual one: it waits for any manual run
 * in flight to finish, then runs its own. It used to call runNightlyJob
 * directly, past the guard the manual trigger respects, so a manual run during
 * the scheduled one could send two overlapping digests.
 */
async function runNightlyScheduled(dryRun: boolean): Promise<void> {
  while (nightlyInFlight) await nightlyInFlight.catch(() => undefined);
  await runNightlyOnce(dryRun);
}

export function createNightlyRunner(): Runner {
  return createRunner({
    // Re-read on every tick, so a change in the plugin applies without a redeploy.
    hour: () => getSetting("scheduleHour", 20),
    timeZone: () => getSetting<string | null>("timezone", null) ?? undefined,
    getLastRun: () => getSetting<string | null>("lastRunDate", null),
    setLastRun: (date) => setSetting("lastRunDate", date),
    maxAttemptsPerDay: getSetting("maxAttemptsPerDay", 3),
    onExhausted: alert,
    job: async () => {
      await runNightlyScheduled(process.env.SCHEDULER_DRY_RUN === "1");
    },
  });
}

/** Hours before the evening digest, so this week's topics are in the same night's queue. */
const COMPETITOR_CHECK_LEAD_HOURS = 2;

/** The weekly competitor check (competitor-topics.ts), on the digest's clock. */
export function createCompetitorRunner(): Runner {
  const timeZone = () => getSetting<string | null>("timezone", null) ?? undefined;
  const today = () => localDateKey(new Date(), timeZone());
  return createRunner({
    name: "Weekly competitor check",
    hour: () => Math.max(0, getSetting("scheduleHour", 20) - COMPETITOR_CHECK_LEAD_HOURS),
    timeZone,
    getLastRun: () => weeklyLastRun(getSetting<string | null>("competitorCheckDate", null), today()),
    setLastRun: (date) => setSetting("competitorCheckDate", date),
    onExhausted: alert,
    job: async () => {
      await runCompetitorCheckLive(today);
    },
  });
}

/** Seed default settings on first boot so the plugin has something to edit. */
export function ensureDefaultSettings(): void {
  if (getSetting<Niche[] | null>("niches", null) === null) {
    setSetting("niches", DEFAULT_NICHES);
    logger.info({ count: DEFAULT_NICHES.length }, "Seeded default niche taxonomy");
  }
  if (getSetting<string | null>("framerCollectionId", null) === null && env.FRAMER_COLLECTION_ID) {
    setSetting("framerCollectionId", env.FRAMER_COLLECTION_ID);
  }
}

export { nanoid };
