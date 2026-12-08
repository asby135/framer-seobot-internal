import { describe, it, expect, vi, beforeAll } from "vitest";
import Database from "better-sqlite3";

const db = new Database(":memory:");
db.exec(`CREATE TABLE sync_log (action TEXT, created_at TEXT);
         CREATE TABLE keywords (id TEXT);
         CREATE TABLE articles (id TEXT);`);
vi.mock("../db/index.js", () => ({ getDb: () => db }));

const { status } = await import("./status.js");
const { initKB } = await import("../services/kb.js");

describe("GET /api/status", () => {
  beforeAll(async () => {
    await initKB({}, async () => ({
      version: "abc1234",
      docs: ["pricing.md", "a.md"].map((filename) => ({
        filename,
        path: `site/${filename}`,
        meta: { audience: ["seo"], status: "current" as const },
        body: `# ${filename}\n`,
      })),
    }));
  });

  it("reports the loaded knowledge base, so a reload can be confirmed without a key", async () => {
    const res = await status.request("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      last_research: null,
      last_sync: null,
      keywords: 0,
      articles: 0,
      kb: { version: "abc1234", articles: 2 },
    });
  });
});
