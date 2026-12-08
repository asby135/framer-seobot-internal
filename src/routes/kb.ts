import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { initKB, getKBArticleCount, getKBVersion } from "../services/kb.js";
import { logger } from "../lib/logger.js";

const kb = new Hono();

// Reload the shared knowledge base without a restart. A failed reload keeps the
// base that is already loaded.
kb.post("/refresh", async (c) => {
  try {
    await initKB();
    const count = getKBArticleCount();
    const version = getKBVersion();
    logger.info({ count, version }, "KB refreshed");
    return c.json({ status: "refreshed", articles: count, version });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    logger.error({ error: message }, "KB refresh failed");
    return c.json({ error: message }, 500);
  }
});

// Get KB status
kb.get("/", (c) => {
  return c.json({ articles: getKBArticleCount(), version: getKBVersion() });
});

/** Constant-time comparison; an empty or missing secret on either side never matches. */
export function kbSecretMatches(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Called by crmchat-knowledge's CI after a push, so the new base is live without
 * a deploy. Public (no bearer key, see lib/auth.ts): it authenticates on the
 * X-KB-Secret header, which must equal KB_RELOAD_SECRET. Unset, it rejects
 * every request.
 */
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
