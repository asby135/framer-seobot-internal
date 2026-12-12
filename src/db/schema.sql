-- Keywords discovered from Era (OhMyGEO) AEO keyword source.
-- Source field retains 'gsc' for legacy rows; new rows are 'era'.
CREATE TABLE IF NOT EXISTS keywords (
  id TEXT PRIMARY KEY,
  query TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'era', -- 'era', 'era-gap' (competitor-gap mode), 'seeded', 'custom', 'gsc' (legacy)
  impressions INTEGER,
  clicks INTEGER,
  ctr REAL,
  position REAL,
  search_volume INTEGER,
  competition TEXT,
  cpc REAL,
  opportunity_score REAL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending, approved, rejected, generated
  niche TEXT,            -- which taxonomy niche seeded this topic (probation filtering)
  proposed_title TEXT,   -- headline approved by the operator at gate 1
  bot_message_id INTEGER, -- Telegram message carrying that gate's buttons
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Generated articles
CREATE TABLE IF NOT EXISTS articles (
  id TEXT PRIMARY KEY,
  keyword_id TEXT REFERENCES keywords(id),
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  category TEXT,
  summary TEXT,
  content TEXT, -- HTML body
  schema_jsonld TEXT, -- JSON-LD BlogPosting+FAQPage schema (English)
  status TEXT NOT NULL DEFAULT 'draft', -- draft, review, published, archived, generation_failed
  flags TEXT, -- JSON for partial-failure metadata, e.g. {"thumbnail_missing": true}
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  published_at TEXT
);

-- Asset storage references (thumbnails, screenshots in R2)
CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  article_id TEXT NOT NULL REFERENCES articles(id),
  type TEXT NOT NULL, -- 'thumbnail', 'screenshot'
  url TEXT NOT NULL,
  alt_text TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Generation and sync history
CREATE TABLE IF NOT EXISTS sync_log (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL, -- 'research', 'generate', 'sync'
  items_count INTEGER,
  status TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- API key storage (single active key)
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  -- Named so each consumer (plugin, CLI) holds its own key. Minting one label
  -- leaves the others alone; the previous single-key design logged everyone
  -- else out on every mint.
  label TEXT NOT NULL DEFAULT 'default',
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Article translations for localization
CREATE TABLE IF NOT EXISTS article_translations (
  id TEXT PRIMARY KEY,
  article_id TEXT NOT NULL REFERENCES articles(id),
  locale TEXT NOT NULL, -- 'ru' (UA/FR dropped; legacy rows may still exist)
  title TEXT NOT NULL,
  slug TEXT,
  summary TEXT,
  content TEXT,
  schema_jsonld TEXT, -- JSON-LD per locale (translated headline/description/FAQ)
  manual INTEGER NOT NULL DEFAULT 0, -- 1: written by hand; the translator leaves it alone
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(article_id, locale)
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_keywords_status ON keywords(status);
CREATE INDEX IF NOT EXISTS idx_keywords_score ON keywords(opportunity_score DESC);
CREATE INDEX IF NOT EXISTS idx_articles_status ON articles(status);
CREATE INDEX IF NOT EXISTS idx_articles_keyword ON articles(keyword_id);
CREATE INDEX IF NOT EXISTS idx_assets_article ON assets(article_id);
CREATE INDEX IF NOT EXISTS idx_sync_log_action ON sync_log(action);
CREATE INDEX IF NOT EXISTS idx_translations_article ON article_translations(article_id);

-- Runtime configuration (niche taxonomy, rotation cursor, schedule, last run).
-- Values are JSON documents so config can evolve without schema migrations, and
-- so the operator can retune the pipeline from the plugin without a redeploy.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What Framer already holds, so a publish pushes only what changed.
--
-- Without this every publish re-uploaded the entire corpus: Framer resolves
-- internal links at ingest, so per-item cost is real work, and at ~6s/item a
-- 310-article corpus took ~30 minutes and blew the API's 120s per-call timeout.
-- Rows are advisory — Framer's own item ids remain the authority on existence,
-- so a wrong or missing hash costs a redundant write, never a lost item.
CREATE TABLE IF NOT EXISTS framer_sync_state (
  item_id   TEXT PRIMARY KEY,
  hash      TEXT NOT NULL,
  synced_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Competitor articles the weekly check has already looked at, so each one is
-- turned into a topic idea at most once (services/competitor-topics.ts).
CREATE TABLE IF NOT EXISTS competitor_urls (
  url        TEXT PRIMARY KEY,
  domain     TEXT NOT NULL,
  first_seen TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_competitor_urls_domain ON competitor_urls(domain);
