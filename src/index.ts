import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { cors } from "hono/cors";
import { env } from "./lib/env.js";
import { logger } from "./lib/logger.js";
import { initDb, closeDb } from "./db/index.js";
import { initKB, getKBArticleCount, getKBVersion } from "./services/kb.js";
import { applyAuth } from "./lib/auth.js";
import { status } from "./routes/status.js";
import { setup } from "./routes/setup.js";
import { topics } from "./routes/topics.js";
import { articles } from "./routes/articles.js";
import { generate } from "./routes/generate.js";
import { sync } from "./routes/sync.js";
import { schema } from "./routes/schema.js";
import { research } from "./routes/research.js";
import { kb, kbWebhook } from "./routes/kb.js";
import { telegramRoute } from "./routes/telegram.js";
import { settings as settingsRoute } from "./routes/settings.js";
import { autopilot as autopilotRoute } from "./routes/autopilot.js";
import {
  buildGateHandlers,
  createCompetitorRunner,
  createNightlyRunner,
  ensureDefaultSettings,
  registerArticleReadyHandler,
  recoverPendingPublish,
  recoverOrphanedReviews,
  recoverInterruptedGenerations,
  flushPendingPublish,
} from "./services/bootstrap.js";

// Initialize database
initDb();

// Load the shared knowledge base (crmchat-knowledge, seo audience): KB_REPO +
// KB_GITHUB_TOKEN in production, KB_PATH or ../crmchat-knowledge locally.
// Fatal on purpose: generating without the knowledge base produces unsourced
// claims, so the process must not serve, or start the scheduler, without it.
try {
  await initKB();
} catch (e) {
  logger.fatal({ error: e instanceof Error ? e.message : String(e) }, "Knowledge base failed to load; exiting");
  process.exit(1);
}
logger.info({ count: getKBArticleCount(), version: getKBVersion() }, "KB ready");

const app = new Hono();

// CORS for Framer plugin iframe
app.use(
  "/api/*",
  cors({
    origin: env.CORS_ORIGIN,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  })
);

// Public routes (no auth required)
app.route("/api/status", status);

// Knowledge-base reload, called by crmchat-knowledge's CI after a push. Not
// behind authMiddleware: it authenticates on the X-KB-Secret header
// (KB_RELOAD_SECRET), and "/api/kb/*" in applyAuth does not match this path.
app.route("/api/kb-webhook", kbWebhook);

// Telegram webhook. Deliberately NOT behind authMiddleware — Telegram cannot
// send a bearer token. It authenticates on the secret token header plus a
// chat-id allowlist, both of which fail closed. See routes/telegram.ts.
app.route("/api/telegram", telegramRoute(buildGateHandlers()));

// Every protected path, in one list — see applyAuth for what is public and why.
applyAuth(app);

app.route("/api/setup", setup);

app.route("/api/topics", topics);
app.route("/api/articles", articles);
app.route("/api/generate", generate);
app.route("/api/sync", sync);
app.route("/api/schema", schema);
app.route("/api/research", research);
app.route("/api/kb", kb);
app.route("/api/settings", settingsRoute);
app.route("/api/autopilot", autopilotRoute);

// Graceful shutdown
process.on("SIGTERM", () => {
  logger.info("SIGTERM received, shutting down");
  runner?.stop();
  // Flush rather than drop a pending deploy; publishPendingSince covers us if
  // the flush itself does not finish in time.
  void flushPendingPublish().finally(() => {
    closeDb();
    process.exit(0);
  });
});

process.on("SIGINT", () => {
  logger.info("SIGINT received, shutting down");
  runner?.stop();
  void flushPendingPublish().finally(() => {
    closeDb();
    process.exit(0);
  });
});

// Autopilot — opt-in.
//
// Deploying this code must not start generating articles on its own. The
// scheduler runs only when AUTOPILOT_ENABLED=1, so the pipeline ships dormant
// and is switched on deliberately, after a dry run.
ensureDefaultSettings();

// Gate 2: finished articles must reach the operator. Registered regardless of
// AUTOPILOT_ENABLED, because generation can also be triggered by hand and a
// finished article with nobody told is the failure this closes.
registerArticleReadyHandler();

// After the ready handler, so recovered articles are announced at gate 2.
// Interrupted generations first: that discards their half-written drafts,
// which recoverOrphanedReviews would otherwise send to review.
// Guarded: a recovery bug must cost a log line, not a crash-looping deploy.
for (const [name, recover] of [
  ["interrupted generations", recoverInterruptedGenerations],
  ["orphaned reviews", recoverOrphanedReviews],
] as const) {
  try {
    recover();
  } catch (e) {
    logger.error({ error: e instanceof Error ? e.message : "unknown" }, `Boot recovery of ${name} failed`);
  }
}

// Re-arm a site deploy that was owed when the process last stopped.
recoverPendingPublish();

const autopilotEnabled = process.env.AUTOPILOT_ENABLED === "1";
const runner = autopilotEnabled ? createNightlyRunner() : null;

if (runner) {
  runner.start();
  // Not in a rehearsal: it writes topics and messages the group.
  if (process.env.SCHEDULER_DRY_RUN !== "1") createCompetitorRunner().start();
  logger.info(
    { dryRun: process.env.SCHEDULER_DRY_RUN === "1" },
    "Autopilot enabled"
  );
} else {
  logger.info("Autopilot disabled (set AUTOPILOT_ENABLED=1 to enable)");
}

// Start server
const port = env.PORT;

serve({ fetch: app.fetch, port }, () => {
  logger.info({ port }, "CRMChat SEO Engine listening");
});
