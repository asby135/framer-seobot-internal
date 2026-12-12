import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

beforeAll(async () => {
  process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), "seo-content-audit-")), "test.db");
  const { initDb, getDb } = await import("../db/index.js");
  initDb();
  const add = getDb().prepare(
    `INSERT INTO articles (id, title, slug, category, summary, content, schema_jsonld, status, flags)
     VALUES (?, ?, ?, 'guides', ?, ?, '', ?, '{}')`
  );
  add.run("a1", "Old limit", "old-limit", "Fine.", "<p>Premium raises cold messages to 30 a day.</p>", "published");
  add.run("a2", "Clean", "clean", "Fine.", "<p>Start at 5 cold messages a day.</p>", "published");
  add.run("a3", "Note in summary", "note", "Prices were not verified.", "<p>Fine.</p>", "draft");
  add.run("a4", "Rejected", "rejected", "", "<p>Cap cold messages at 15 per day.</p>", "rejected");
  getDb()
    .prepare(
      `INSERT INTO article_translations (id, article_id, locale, title, summary, content, schema_jsonld)
       VALUES ('t1', 'a2', 'ru', 'Чисто', '', '<p>Цены не подтверждены.</p>', '')`
    )
    .run();
});

describe("GET /content-audit", () => {
  it("lists live and waiting articles with notes or retired facts, in both languages", async () => {
    const { articles } = await import("./articles.js");
    const res = await articles.request("/content-audit");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { checked: number; articles: Array<{ id: string; locale: string; notes: string[]; retired_facts: Array<{ id: string }> }> };
    expect(body.checked).toBe(3);
    const found = Object.fromEntries(body.articles.map((a) => [`${a.id}:${a.locale}`, a]));
    expect(Object.keys(found).sort()).toEqual(["a1:en", "a2:ru", "a3:en"]);
    expect(found["a1:en"].retired_facts[0].id).toBe("cold-limit");
    expect(found["a3:en"].notes).toEqual(["Prices were not verified."]);
  });
});
