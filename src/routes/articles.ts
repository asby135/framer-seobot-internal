import { Hono } from "hono";
import { nanoid } from "nanoid";
import { getDb } from "../db/index.js";
import { faqText, faqVerdict, sanitizeJsonLd } from "../lib/jsonld.js";
import { buildGateHandlers, resyncPublishedArticle } from "../services/bootstrap.js";
import { sanitizeHTML } from "../services/generator.js";
import {
  enqueueGeneration,
  enqueueTranslation,
  getQueueStatus,
  getTranslationQueueStatus,
} from "../services/queue.js";
import { LOCALES, translateArticle } from "../services/translator.js";
import { logger } from "../lib/logger.js";
import { findResearchNotes, plainText } from "../lib/research-notes.js";
import { findRetiredFacts } from "../lib/retired-facts.js";
import { unwrapDisallowedLinks, disallowedLinkHosts } from "../lib/outbound-links.js";

const articles = new Hono();

// List articles by status
articles.get("/", (c) => {
  const db = getDb();
  const status = c.req.query("status");

  let rows;
  if (status) {
    rows = db
      .prepare(
        `SELECT id, keyword_id, title, slug, category, summary, status, flags,
                created_at, updated_at, published_at
         FROM articles WHERE status = ? ORDER BY updated_at DESC`
      )
      .all(status) as Array<Record<string, unknown> & { id: string }>;
  } else {
    rows = db
      .prepare(
        `SELECT id, keyword_id, title, slug, category, summary, status, flags,
                created_at, updated_at, published_at
         FROM articles ORDER BY updated_at DESC`
      )
      .all() as Array<Record<string, unknown> & { id: string }>;
  }

  // Attach translatedLocales per article — one IN-query covers the whole list
  // so we don't issue N queries for N articles.
  const ids = rows.map((r) => r.id);
  const localesByArticle = new Map<string, string[]>();
  if (ids.length > 0) {
    const placeholders = ids.map(() => "?").join(",");
    const localeRows = db
      .prepare(
        `SELECT article_id, locale FROM article_translations WHERE article_id IN (${placeholders})`
      )
      .all(...ids) as Array<{ article_id: string; locale: string }>;
    for (const r of localeRows) {
      const existing = localesByArticle.get(r.article_id) ?? [];
      existing.push(r.locale);
      localesByArticle.set(r.article_id, existing);
    }
  }
  const enriched = rows.map((r) => ({
    ...r,
    translatedLocales: localesByArticle.get(r.id) ?? [],
  }));

  return c.json({ articles: enriched });
});

// Translation queue status.
//
// MUST stay above `GET /:id`: Hono matches routes in registration order, so a
// literal path registered after a parameterised one is shadowed — this
// endpoint previously returned {"error":"Article not found"} for every call,
// silently breaking the plugin's translation polling.
articles.get("/translate-status", (c) => {
  return c.json({ queue: getTranslationQueueStatus() });
});

// Get full article with assets
/**
 * Schema + FAQ coverage across published articles.
 *
 * Registered BEFORE /:id — Hono matches in registration order, so a literal
 * route declared after a parameterized one is never reached.
 *
 * A generation whose schema retry fails still publishes: an article without
 * rich data beats no article. That makes missing schema silent by design, so
 * it has to be audited rather than waited for.
 */
articles.get("/schema-audit", (c) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, title, slug, schema_jsonld FROM articles
       WHERE status = 'published' ORDER BY published_at DESC`
    )
    .all() as Array<{ id: string; title: string; slug: string; schema_jsonld: string | null }>;

  const ru = new Map(
    (
      db
        .prepare(
          `SELECT t.article_id, t.schema_jsonld FROM article_translations t
           JOIN articles a ON a.id = t.article_id
           WHERE a.status = 'published' AND t.locale = 'ru'`
        )
        .all() as Array<{ article_id: string; schema_jsonld: string | null }>
    ).map((r) => [r.article_id, r.schema_jsonld])
  );

  const buckets: Record<string, Array<{ id: string; title: string; slug: string }>> = {
    missing: [],
    invalid: [],
    "not-faq": [],
    thin: [],
    "ru-missing": [],
  };

  let ok = 0;
  for (const r of rows) {
    const verdict = faqVerdict(r.schema_jsonld);
    if (verdict === "ok") ok++;
    else buckets[verdict].push({ id: r.id, title: r.title, slug: r.slug });

    // RU pages carry their own schema; an untranslated one is not a gap, an
    // empty one on a translated article is.
    if (ru.has(r.id) && faqVerdict(ru.get(r.id)) !== "ok") {
      buckets["ru-missing"].push({ id: r.id, title: r.title, slug: r.slug });
    }
  }

  return c.json({
    published: rows.length,
    ok,
    counts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])),
    // Capped: this is a worklist to act on, not a data dump.
    articles: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.slice(0, 50)])),
  });
});

/**
 * Every live or waiting article that tells the reader how it was researched, or
 * states a fact about crmchat that is no longer true, in English or Russian.
 *
 * New drafts are checked as they are written. This is for the ones already out:
 * an article is never re-read when the knowledge base changes, so the old
 * 15-a-day cold limit stayed on about 25 live pages after it became 10. After
 * adding a fact to RETIRED_FACTS, this is the worklist.
 */
articles.get("/content-audit", (c) => {
  const db = getDb();
  type Row = { id: string; slug: string; status: string; summary: string | null; content: string | null; schema_jsonld: string | null };
  const where = "a.status IN ('published', 'draft', 'review')";
  const en = db
    .prepare(`SELECT a.id, a.slug, a.status, a.summary, a.content, a.schema_jsonld FROM articles a WHERE ${where}`)
    .all() as Row[];
  const ru = db
    .prepare(
      `SELECT a.id, a.slug, a.status, t.summary, t.content, t.schema_jsonld
       FROM article_translations t JOIN articles a ON a.id = t.article_id
       WHERE ${where} AND t.locale = 'ru'`
    )
    .all() as Row[];

  const findings = (rows: Row[], locale: "en" | "ru") =>
    rows.flatMap((r) => {
      const plain = [r.summary ?? "", plainText(r.content ?? ""), faqText(r.schema_jsonld)].join("\n");
      const notes = [...new Set(findResearchNotes(plain, locale))];
      const facts = findRetiredFacts(plain).map(({ id, sentence }) => ({ id, sentence }));
      return notes.length || facts.length
        ? [{ id: r.id, slug: r.slug, status: r.status, locale, notes, retired_facts: facts }]
        : [];
    });

  const articles = [...findings(en, "en"), ...findings(ru, "ru")];
  return c.json({ checked: en.length, with_findings: new Set(articles.map((a) => a.id)).size, articles });
});

articles.get("/:id", (c) => {
  const db = getDb();
  const { id } = c.req.param();

  const article = db
    .prepare("SELECT * FROM articles WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;

  if (!article) {
    return c.json({ error: "Article not found" }, 404);
  }

  const assets = db
    .prepare("SELECT * FROM assets WHERE article_id = ?")
    .all(id);

  const translatedLocales = (
    db.prepare("SELECT locale FROM article_translations WHERE article_id = ?").all(id) as { locale: string }[]
  ).map((r) => r.locale);

  return c.json({ ...article, assets, translatedLocales });
});

// Publish a selection together: mark all, sync once. Registered before the
// /:id routes. The plugin published a selection one article at a time, each
// paying its own Framer sync and warm-up.
articles.post("/publish-batch", async (c) => {
  const body = await c.req.json<{ article_ids?: unknown }>().catch(() => ({}) as { article_ids?: unknown });
  if (!Array.isArray(body.article_ids) || body.article_ids.length === 0) {
    return c.json({ error: "article_ids array required" }, 400);
  }
  const ids = [...new Set(body.article_ids.filter((x): x is string => typeof x === "string"))].slice(0, 50);
  const result = await buildGateHandlers().publishMany(ids);
  // Reverted means the Framer sync failed for them; the caller must know.
  if (result.reverted.length > 0) {
    return c.json(
      {
        ...result,
        error: `Framer sync failed — ${result.published.length} published, ${result.reverted.length} still in review. Retry once the sync issue clears.`,
      },
      502
    );
  }
  return c.json(result);
});

// Mark article as published
articles.post("/:id/publish", async (c) => {
  const db = getDb();
  const { id } = c.req.param();

  const before = db.prepare("SELECT status FROM articles WHERE id = ?").get(id) as
    | { status: string }
    | undefined;
  if (!before || !["draft", "review"].includes(before.status)) {
    return c.json({ error: "Article not found or not in draft/review status" }, 404);
  }

  // Publishing means REACHING THE SITE, not flipping a column.
  //
  // This route used to only mark the row published. Articles then read as
  // "Published" in the plugin while Framer had never received them, and the
  // divergence was invisible from either side. Delegating to the Telegram
  // gate's handler — mark published, sync to Framer, roll back if the sync
  // fails — means both entry points publish the same way by construction
  // rather than by two implementations agreeing.
  await buildGateHandlers().onPublish(id, 0);

  // onPublish reverts to 'review' when the sync fails, so the row is the
  // verdict. It reports failure over Telegram; the HTTP caller needs it too.
  const after = db.prepare("SELECT status FROM articles WHERE id = ?").get(id) as {
    status: string;
  };
  if (after.status !== "published") {
    return c.json(
      { error: "Framer sync failed — publish reverted, retry once the sync issue clears" },
      502
    );
  }

  return c.json({ success: true });
});

// Delete an article
articles.post("/:id/delete", async (c) => {
  const db = getDb();
  const { id } = c.req.param();
  const body = await c.req.json<{ removeLive?: boolean }>().catch(() => ({}) as { removeLive?: boolean });

  const article = db.prepare("SELECT keyword_id, status FROM articles WHERE id = ?").get(id) as
    | { keyword_id: string; status: string }
    | undefined;
  if (!article) {
    return c.json({ error: "Article not found" }, 404);
  }

  // A live article only goes on an explicit confirmation. The next sync drops
  // whatever is no longer in the database, so deleting it takes it off the
  // site — that used to happen on one unconfirmed click.
  if (article.status === "published" && body.removeLive !== true) {
    return c.json(
      {
        error:
          "This article is live. Deleting it removes it from the site at the next sync, and its URL will 404. Confirm to delete it anyway.",
        live: true,
      },
      409
    );
  }

  // Delete related data first (FK constraints)
  db.prepare("DELETE FROM article_translations WHERE article_id = ?").run(id);
  db.prepare("DELETE FROM assets WHERE article_id = ?").run(id);
  db.prepare("DELETE FROM articles WHERE id = ?").run(id);

  // Reset keyword status so it can be re-generated
  db.prepare("UPDATE keywords SET status = 'approved' WHERE id = ?").run(article.keyword_id);

  logger.info({ articleId: id }, "Article deleted");
  return c.json({ success: true });
});

// Update article fields (title, summary, content) without regenerating
articles.post("/:id/update", async (c) => {
  const db = getDb();
  const { id } = c.req.param();
  // retranslate: false when the caller fixes the RU version by hand right
  // after (POST /:id/translations/ru): the forced re-translation is a paid
  // API call for text that is about to be overwritten anyway.
  type EditBody = { title?: string; summary?: string; content?: string; schema_jsonld?: string; retranslate?: boolean };
  const body = await c.req.json<EditBody>().catch(() => ({} as EditBody));

  const article = db.prepare("SELECT id, status FROM articles WHERE id = ?").get(id) as { id: string; status: string } | undefined;
  if (!article) {
    return c.json({ error: "Article not found" }, 404);
  }

  if (article.status === "generation_failed") {
    return c.json({ error: "Cannot edit a failed article" }, 400);
  }

  const updates: string[] = [];
  const values: unknown[] = [];

  if (body.title !== undefined && body.title.trim()) {
    updates.push("title = ?");
    values.push(body.title.trim());
  }
  if (body.summary !== undefined) {
    updates.push("summary = ?");
    values.push(body.summary.trim());
  }
  if (body.content !== undefined) {
    updates.push("content = ?");
    // The same sanitizer generated content goes through; edits skipped it.
    values.push(sanitizeHTML(body.content));
  }
  // The FAQ markup is what search engines and AI assistants quote, and an edit
  // to the body left it stating what the body no longer says (an article kept
  // "up to five workspaces" in its FAQPage answer after the body was fixed).
  // Same validation as generation; "" clears it. The forced re-translation
  // below redoes the RU markup from this one.
  if (body.schema_jsonld !== undefined) {
    const raw = body.schema_jsonld.trim();
    const safe = raw === "" ? "" : sanitizeJsonLd(raw);
    if (safe === null) {
      return c.json({ error: "schema_jsonld is not valid JSON-LD" }, 400);
    }
    updates.push("schema_jsonld = ?");
    values.push(safe);
  }

  if (updates.length === 0) {
    return c.json({ error: "No fields to update" }, 400);
  }

  updates.push("updated_at = datetime('now')");
  values.push(id);

  db.prepare(`UPDATE articles SET ${updates.join(", ")} WHERE id = ?`).run(...values);

  const updated = db.prepare("SELECT * FROM articles WHERE id = ?").get(id);
  logger.info({ articleId: id, fields: updates.length - 1 }, "Article updated manually");

  // The RU version was a translation of the old text; redo it. Its completion
  // pushes the new RU to the site too, if the article is live.
  if (body.retranslate !== false) enqueueTranslation({ articleId: id, force: true });
  // And the edit itself goes live now rather than with some unrelated publish.
  if (article.status === "published") void resyncPublishedArticle(id);

  return c.json(updated);
});

// Regenerate an article with optional editing instructions
articles.post("/:id/regenerate", async (c) => {
  const db = getDb();
  const { id } = c.req.param();
  const body = await c.req.json<{ instructions?: string }>().catch(() => ({ instructions: undefined }));

  const article = db.prepare("SELECT keyword_id, status FROM articles WHERE id = ?").get(id) as
    | { keyword_id: string; status: string }
    | undefined;
  if (!article) {
    return c.json({ error: "Article not found" }, 404);
  }

  // Same rule as the Telegram gate. Regenerating deletes the row and lets the
  // model pick a new slug, so a live article would come back at a different
  // URL — the indexed one, and every internal link to it, would 404.
  if (article.status === "published") {
    return c.json(
      {
        error:
          "Published articles can't be regenerated — it would change their URL and break links to it. Edit the article instead.",
      },
      409
    );
  }

  const keyword = db.prepare("SELECT id, query, proposed_title FROM keywords WHERE id = ?").get(article.keyword_id) as
    | { id: string; query: string; proposed_title: string | null }
    | undefined;
  if (!keyword) {
    return c.json({ error: "Associated keyword not found" }, 404);
  }

  const queueStatus = getQueueStatus();
  if (queueStatus.active > 0 || queueStatus.pending > 0) {
    return c.json({ error: "Generation already in progress" }, 409);
  }

  // Delete old article, translations, and assets
  db.prepare("DELETE FROM article_translations WHERE article_id = ?").run(id);
  db.prepare("DELETE FROM assets WHERE article_id = ?").run(id);
  db.prepare("DELETE FROM articles WHERE id = ?").run(id);

  // Reset keyword to approved so generator picks it up
  db.prepare("UPDATE keywords SET status = 'approved' WHERE id = ?").run(keyword.id);

  // Instructions travel as their own field to the prompt. They used to be
  // pasted into the query ("<topic> [EDITING INSTRUCTIONS: …]"), which then
  // drove knowledge-base search, the keyword checks, the thumbnail and slug.
  const instructions = body.instructions?.trim();
  const queued = enqueueGeneration(
    instructions
      ? // No pinned title: the instructions may well be about the title.
        { keywordId: keyword.id, query: keyword.query, instructions }
      : // Keep the headline approved at gate 1, as the Telegram regenerate does.
        { keywordId: keyword.id, query: keyword.query, titleOverride: keyword.proposed_title ?? undefined }
  );

  logger.info({ articleId: id, keywordId: keyword.id, hasInstructions: !!body.instructions, queued }, "Article regeneration enqueued");
  // False only when a job for this topic is already recorded — that job will
  // write the article, so say so rather than claim a new one was queued.
  return c.json({ status: queued ? "queued" : "already-queued", keyword_id: keyword.id, query: keyword.query });
});

// Bulk import articles (for migrating from external CMS)
// Remove links to other companies' sites from every stored article, English and
// translations, keeping the anchor text. A one-off clean-up for articles written
// before the link rule; new text is cleaned on every write by sanitizeHTML and
// the translator. Deterministic, so no re-translation is spent. ?dry_run=1
// reports without writing. Does not sync: run /api/sync/framer and
// /api/sync/publish-site afterwards so the live site follows.
articles.post("/strip-external-links", (c) => {
  const db = getDb();
  const dryRun = c.req.query("dry_run") === "1";
  const hosts: Record<string, number> = {};
  const count = (html: string) => {
    for (const h of disallowedLinkHosts(html)) hosts[h] = (hosts[h] ?? 0) + 1;
  };

  const articlesRows = db
    .prepare("SELECT id, slug, content FROM articles WHERE content IS NOT NULL AND status != 'generation_failed'")
    .all() as Array<{ id: string; slug: string; content: string }>;
  const translationRows = db
    .prepare("SELECT id, article_id, content FROM article_translations WHERE content IS NOT NULL")
    .all() as Array<{ id: string; article_id: string; content: string }>;

  const changedArticles: string[] = [];
  const changedTranslations: string[] = [];
  const updateArticle = db.prepare("UPDATE articles SET content = ?, updated_at = datetime('now') WHERE id = ?");
  const updateTranslation = db.prepare("UPDATE article_translations SET content = ? WHERE id = ?");

  db.transaction(() => {
    for (const a of articlesRows) {
      const cleaned = unwrapDisallowedLinks(a.content);
      if (cleaned === a.content) continue;
      count(a.content);
      changedArticles.push(a.slug);
      if (!dryRun) updateArticle.run(cleaned, a.id);
    }
    for (const t of translationRows) {
      const cleaned = unwrapDisallowedLinks(t.content);
      if (cleaned === t.content) continue;
      changedTranslations.push(t.article_id);
      if (!dryRun) updateTranslation.run(cleaned, t.id);
    }
  })();

  logger.info(
    { dryRun, articles: changedArticles.length, translations: changedTranslations.length },
    "Stripped links to other companies' sites"
  );
  return c.json({
    dry_run: dryRun,
    articles_changed: changedArticles.length,
    translations_changed: changedTranslations.length,
    links_by_host: Object.fromEntries(Object.entries(hosts).sort((x, y) => y[1] - x[1])),
    articles: changedArticles,
  });
});

articles.post("/import", async (c) => {
  const db = getDb();
  const body = await c.req.json<{
    articles: Array<{
      title: string;
      slug: string;
      summary: string;
      category: string;
      content: string;
      image_url?: string;
      date?: string;
    }>;
  }>();

  if (!body.articles?.length) {
    return c.json({ error: "No articles provided" }, 400);
  }

  const insertArticle = db.prepare(
    `INSERT OR IGNORE INTO articles (id, keyword_id, title, slug, category, summary, content, status, flags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'published', '{}', ?, ?)`
  );

  const insertAsset = db.prepare(
    `INSERT INTO assets (id, article_id, type, url, alt_text)
     VALUES (?, ?, 'thumbnail', ?, ?)`
  );

  let imported = 0;
  const importAll = db.transaction(() => {
    for (const a of body.articles) {
      const articleId = nanoid();
      const keywordId = nanoid();

      // Create a placeholder keyword
      db.prepare(
        `INSERT OR IGNORE INTO keywords (id, query, source, status, opportunity_score)
         VALUES (?, ?, 'import', 'generated', 0)`
      ).run(keywordId, a.title);

      const dateStr = a.date ? new Date(a.date).toISOString().replace("T", " ").slice(0, 19) : new Date().toISOString().replace("T", " ").slice(0, 19);
      insertArticle.run(articleId, keywordId, a.title, a.slug, a.category || "guides", a.summary || "", a.content, dateStr, dateStr);

      if (a.image_url) {
        insertAsset.run(nanoid(), articleId, a.image_url, a.title);
      }

      imported++;
    }
  });

  importAll();
  logger.info({ imported }, "Articles imported");
  return c.json({ status: "complete", imported });
});

// Translate an article into all configured locales.
// Enqueues onto the translation queue (concurrency=1) so stacking multiple
// translations stays bounded on Anthropic in-flight calls.
articles.post("/:id/translate", async (c) => {
  const { id } = c.req.param();
  const body = await c.req.json<{ force?: boolean }>().catch(() => ({ force: false }));

  const db = getDb();
  const article = db.prepare("SELECT id FROM articles WHERE id = ?").get(id);
  if (!article) {
    return c.json({ error: "Article not found" }, 404);
  }

  enqueueTranslation({ articleId: id, force: body.force ?? false });
  logger.info({ articleId: id }, "Translation enqueued");

  return c.json(
    {
      status: "queued",
      article_id: id,
      queue: getTranslationQueueStatus(),
    },
    202
  );
});

// Store a hand-written translation. The translator leaves it alone from then
// on, even when an edit to the English text forces a re-translation, so a
// locale can carry text a translation would not produce (the exact wording of
// a Russian UI, say). `{ auto: true }` hands the locale back to the translator.
// The stored translation, so a hand fix (POST below) can start from the
// current text; a review-stage article is not in the Framer collection yet.
articles.get("/:id/translations/:locale", (c) => {
  const { id, locale } = c.req.param();
  const row = getDb()
    .prepare("SELECT title, slug, summary, content, schema_jsonld, manual FROM article_translations WHERE article_id = ? AND locale = ?")
    .get(id, locale);
  if (!row) return c.json({ error: "Translation not found" }, 404);
  return c.json({ article_id: id, locale, ...(row as object) });
});

articles.post("/:id/translations/:locale", async (c) => {
  const db = getDb();
  const { id, locale } = c.req.param();
  // manual: false stores a hand fix (say, a corrected price) while leaving the
  // locale to the translator for later edits; by default a hand-written
  // version is kept through every re-translation.
  type Body = {
    title?: string;
    slug?: string;
    summary?: string;
    content?: string;
    schema_jsonld?: string;
    manual?: boolean;
    auto?: boolean;
  };
  const body = await c.req.json<Body>().catch(() => ({} as Body));

  if (!(LOCALES as readonly string[]).includes(locale)) {
    return c.json({ error: `Unknown locale; use one of ${LOCALES.join(", ")}` }, 400);
  }
  const article = db.prepare("SELECT id, status FROM articles WHERE id = ?").get(id) as { id: string; status: string } | undefined;
  if (!article) {
    return c.json({ error: "Article not found" }, 404);
  }

  if (body.auto) {
    db.prepare("UPDATE article_translations SET manual = 0 WHERE article_id = ? AND locale = ?").run(id, locale);
    enqueueTranslation({ articleId: id, force: true });
    return c.json({ status: "queued", article_id: id, locale });
  }

  const existing = db
    .prepare("SELECT title, slug, summary, content, schema_jsonld FROM article_translations WHERE article_id = ? AND locale = ?")
    .get(id, locale) as
    | { title: string; slug: string | null; summary: string | null; content: string | null; schema_jsonld: string | null }
    | undefined;
  const title = body.title?.trim() || existing?.title;
  const content = body.content !== undefined ? sanitizeHTML(body.content) : existing?.content;
  if (!title || !content) {
    return c.json({ error: "A new translation needs a title and content" }, 400);
  }
  // The RU FAQ markup is what search engines quote from the RU page; a hand
  // fix to the body left it stating the old text. Same validation as /update.
  let schema = existing?.schema_jsonld ?? null;
  if (body.schema_jsonld !== undefined) {
    const raw = body.schema_jsonld.trim();
    const safe = raw === "" ? "" : sanitizeJsonLd(raw);
    if (safe === null) {
      return c.json({ error: "schema_jsonld is not valid JSON-LD" }, 400);
    }
    schema = safe;
  }
  const manual = body.manual === false ? 0 : 1;

  db.prepare(
    `INSERT INTO article_translations (id, article_id, locale, title, slug, summary, content, schema_jsonld, manual)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(article_id, locale) DO UPDATE SET
       title = excluded.title,
       slug = excluded.slug,
       summary = excluded.summary,
       content = excluded.content,
       schema_jsonld = excluded.schema_jsonld,
       manual = excluded.manual`
  ).run(
    nanoid(),
    id,
    locale,
    title,
    body.slug?.trim() || existing?.slug || null,
    body.summary !== undefined ? body.summary.trim() : existing?.summary ?? null,
    content,
    schema,
    manual
  );
  logger.info({ articleId: id, locale, manual: !!manual }, "Hand-written translation stored");

  if (article.status === "published") void resyncPublishedArticle(id);

  return c.json({ article_id: id, locale, title, content_length: content.length, manual: !!manual });
});

// Bulk-enqueue multiple article translations. Atomic single-request enqueue.
articles.post("/translate-batch", async (c) => {
  const body = await c.req
    .json<{ article_ids?: string[]; force?: boolean }>()
    .catch(() => ({ article_ids: undefined, force: false }));

  if (!body.article_ids || !Array.isArray(body.article_ids) || body.article_ids.length === 0) {
    return c.json({ error: "article_ids array required" }, 400);
  }

  // Dedup + cap to 20
  const uniqueIds = [...new Set(body.article_ids)].slice(0, 20);

  const db = getDb();
  const placeholders = uniqueIds.map(() => "?").join(",");
  const found = db
    .prepare(`SELECT id, title FROM articles WHERE id IN (${placeholders})`)
    .all(...uniqueIds) as Array<{ id: string; title: string }>;

  if (found.length === 0) {
    return c.json({ error: "No matching articles found" }, 404);
  }

  const force = body.force ?? false;
  for (const a of found) {
    enqueueTranslation({ articleId: a.id, force });
  }

  logger.info({ enqueued: found.length, force }, "Batch translation enqueued");

  return c.json(
    {
      status: "queued",
      enqueued: found.map((a) => ({ article_id: a.id, title: a.title })),
      queue: getTranslationQueueStatus(),
    },
    202
  );
});

// Translation queue status — parallel to /api/generate/status
// Translate all published articles (runs in background)
articles.post("/translate-all", async (c) => {
  const db = getDb();
  const body = await c.req.json<{ force?: boolean }>().catch(() => ({ force: false }));

  const publishedArticles = db
    .prepare("SELECT id, title FROM articles WHERE status = 'published'")
    .all() as Array<{ id: string; title: string }>;

  // Fire and forget — translations run in background
  (async () => {
    for (const article of publishedArticles) {
      try {
        const result = await translateArticle(article.id, body.force ?? false);
        logger.info({ articleId: article.id, ...result }, "Article translation completed");
      } catch (e) {
        logger.error({ articleId: article.id, error: e instanceof Error ? e.message : "unknown" }, "Translation failed");
      }
    }
    logger.info({ count: publishedArticles.length }, "Translate-all completed");
  })();

  return c.json({ status: "translating", count: publishedArticles.length, message: "Translations started in background" });
});

export { articles };
