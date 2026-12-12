export const env = {
  PORT: parseInt(process.env.PORT || "3000", 10),
  DATABASE_PATH: process.env.DATABASE_PATH || "./data/seo-engine.db",
  SETUP_SECRET: process.env.SETUP_SECRET || "",
  CORS_ORIGIN: process.env.CORS_ORIGIN || "*",

  // API keys (set via POST /api/setup, stored in DB)

  // Claude
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "",
  // The model that writes and revises articles. Set to claude-opus-5-5 to
  // trade roughly double the per-token cost for stronger long-form writing.
  ARTICLE_MODEL: process.env.ARTICLE_MODEL || "claude-sonnet-5-5",

  // OpenAI (gpt-image-2 thumbnails)
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",

  // Cloudflare R2
  R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID || "",
  R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID || "",
  R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY || "",
  R2_BUCKET_NAME: process.env.R2_BUCKET_NAME || "seo-engine-assets",
  R2_PUBLIC_URL: process.env.R2_PUBLIC_URL || "",

  // Serpstat API: the weekly competitor check (services/competitor-topics.ts).
  // Without it the check still reads competitor sitemaps, but not keywords.
  SERPSTAT_API_TOKEN: (process.env.SERPSTAT_API_TOKEN || "").trim(),

  // Screenshot API
  SCREENSHOT_API_KEY: process.env.SCREENSHOT_API_KEY || "",

  // Knowledge base: read straight from process.env. KB_REPO, KB_GITHUB_TOKEN
  // and KB_PATH by services/kb.ts; KB_RELOAD_SECRET by routes/kb.ts (webhook).

  // Slack (optional)
  SLACK_WEBHOOK_URL: process.env.SLACK_WEBHOOK_URL || "",

  // Framer Server API — CMS sync and site publish
  FRAMER_API_KEY: process.env.FRAMER_API_KEY || "",
  FRAMER_PROJECT_URL: process.env.FRAMER_PROJECT_URL || "",

  // Where articles live publicly, INCLUDING the path prefix — for CRMChat that
  // is https://crmchat.ai/blog, not the bare domain and not the framer.app
  // preview URL. Articles resolve at <SITE_URL>/<slug>; crmchat.ai/<slug> is a
  // 404 and /articles/<slug> 308s to /blog/<slug>.
  //
  // Optional: without it, notifications show the slug alone rather than a link.
  SITE_URL: process.env.SITE_URL || "",
  // The collection bound to the article CMS page. Syncing into any other
  // collection silently destroys every internal link — see framer-sync.ts.
  FRAMER_COLLECTION_ID: process.env.FRAMER_COLLECTION_ID || "",

  // Telegram — the two approval gates and failure alerts
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || "",
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID || "",
  // Sent by Telegram as X-Telegram-Bot-Api-Secret-Token; the webhook rejects
  // any request without it. This is the primary auth on that route.
  TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET || "",
};
