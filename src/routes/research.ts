import { Hono } from "hono";
import { seedTopics, insertSeededTopics } from "../services/seeder.js";
import { runCompetitorCheckLive } from "../services/competitor-topics.js";
import { getDb } from "../db/index.js";
import { logger } from "../lib/logger.js";
import { ASSIGNABLE_SOURCES, SERPSTAT_SOURCE } from "../lib/topic-source.js";

const research = new Hono();

// NOTE: POST / used to pull keywords from Era (OhMyGEO). Era is retired — its
// queries duplicated already-published articles and its topics are excluded
// from selection (see selection.ts USABLE_SOURCES). The route is gone rather
// than merely unwired so a stale plugin build cannot re-import them: it now
// 404s instead of refilling the queue.

// Seed pending topics for a target audience, grounded in the knowledge base.
// Generates topic IDEAS from an audience persona + KB (no external source),
// inserts them as pending with source='seeded' for normal review/generation.
research.post("/seed", async (c) => {
  const body = await c.req
    .json<{ audience?: string; count?: number; topics?: string[]; source?: string }>()
    .catch(() => ({ audience: undefined, count: undefined, topics: undefined, source: undefined }));

  // Direct-import path: a known list of topic phrases (e.g. externally adapted
  // from another blog). Inserts as-is, skipping Claude generation.
  if (Array.isArray(body.topics) && body.topics.length > 0) {
    // An import may say where its topics came from (e.g. "serpstat"), so the
    // digests can tag them. Only sources selection knows how to use.
    if (body.source !== undefined && (body.source === "custom" || !ASSIGNABLE_SOURCES.has(body.source))) {
      return c.json({ error: `source must be one of: seeded, ${SERPSTAT_SOURCE}` }, 400);
    }
    try {
      // A deliberate import: exact matches of rejected topics come back.
      const result = insertSeededTopics(body.topics.slice(0, 100), undefined, {
        reviveRejected: true,
        source: body.source,
      });
      logger.info(
        { provided: body.topics.length, seeded: result.seeded.length, revived: result.revived, skipped: result.skipped },
        "Direct topic import complete"
      );
      return c.json({
        status: "complete",
        source: "import",
        seeded: result.seeded.length,
        revived: result.revived,
        skipped: result.skipped,
        // Named, not just counted: the operator supplied these titles by hand,
        // and "1 skipped" does not tell them which, or what it collided with.
        near_duplicates: result.nearDuplicates,
        topics: result.seeded,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Unknown error";
      logger.error({ error: message }, "Topic import failed");
      return c.json({ error: message }, 500);
    }
  }

  // Generation path: derive topics from an audience persona + KB.
  const audience = body.audience?.trim();
  if (!audience) {
    return c.json(
      { error: 'provide either { topics: string[] } to import, or { audience: "..." } to generate' },
      400
    );
  }

  try {
    const result = await seedTopics(audience, body.count ?? 10);
    return c.json({
      status: "complete",
      audience: result.audience,
      seeded: result.seeded.length,
      skipped: result.skipped,
      topics: result.seeded,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    logger.error({ error: message, audience }, "Topic seeding failed");
    return c.json({ error: message }, 500);
  }
});

// Run the weekly competitor check now (services/competitor-topics.ts).
//   ?dry_run=1 → returns the titles it would add and changes nothing
research.post("/competitors", async (c) => {
  const dryRun = c.req.query("dry_run") === "1";
  try {
    const result = await runCompetitorCheckLive(() => new Date().toISOString().slice(0, 10), dryRun);
    return c.json({ status: "complete", dry_run: dryRun, ...result });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    logger.error({ error: message, dryRun }, "Competitor check failed");
    return c.json({ error: message }, 500);
  }
});

// Clear stale keywords by source — e.g. legacy GSC rows after the Era pivot.
//   ?source=gsc                   → deletes pending GSC keywords (default)
//   ?source=gsc&status=approved   → deletes approved-but-not-generated GSC keywords
// Only 'pending' and 'approved' are allowed. 'generated' rows are referenced by
// articles.keyword_id; 'rejected' rows are already inert. 'approved' rows have
// no article yet (status flips to 'generated' when an article is created), so
// deleting them is safe.
research.delete("/keywords", (c) => {
  const db = getDb();
  const source = c.req.query("source");
  if (!source) {
    return c.json({ error: "source query param required, e.g. ?source=gsc" }, 400);
  }
  const status = c.req.query("status") || "pending";
  if (status !== "pending" && status !== "approved") {
    return c.json(
      { error: "status must be 'pending' or 'approved' (default 'pending')" },
      400
    );
  }
  const result = db
    .prepare("DELETE FROM keywords WHERE source = ? AND status = ?")
    .run(source, status);
  logger.info(
    { source, status, deleted: result.changes },
    "Cleared keywords by source + status"
  );
  return c.json({ status: "complete", source, statusFilter: status, deleted: result.changes });
});

export { research };
