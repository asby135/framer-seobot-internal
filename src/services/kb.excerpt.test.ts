import { describe, it, expect, beforeAll } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { kbExcerpt, KB_EXCERPT_CHARS, initKB, searchKB, getKBArticle, fullKBContext } from "./kb.js";
import { readKbDir, forAudience } from "./kb-source.js";

// The shared crmchat-knowledge clone, next to this repo.
const kbDir = join(dirname(fileURLToPath(import.meta.url)), "../../../crmchat-knowledge");
const haveKb = existsSync(kbDir);

/** The seo docs, read straight from the clone rather than through kb.ts. */
const seoDocs = () => forAudience(readKbDir(kbDir), "seo");
const pricingBody = () => seoDocs().find((d) => d.filename === "pricing.md")!.body;

/**
 * How much of a knowledge-base page reaches the model.
 *
 * Every page was cut at 2,000 characters — 49 of 63 pages are longer. pricing.md
 * stopped mid-table at "| 13-15 accounts | $2", so the writer was told never to
 * invent pricing while being shown a truncated price list, and the fact-checker
 * flagged correct claims about the tiers it could not see.
 */
describe("kbExcerpt", () => {
  it.skipIf(!haveKb)("passes the whole pricing page", () => {
    const pricing = pricingBody();
    expect(kbExcerpt(pricing)).toBe(pricing);
  });

  it("still bounds a very long page, and says it was cut", () => {
    const long = "x".repeat(KB_EXCERPT_CHARS + 500);
    const out = kbExcerpt(long);
    expect(out.length).toBeLessThan(long.length);
    expect(out).toMatch(/truncated/i);
  });
});

describe.skipIf(!haveKb)("against the shared knowledge base", () => {
  beforeAll(async () => {
    await initKB({ KB_PATH: kbDir });
  });

  describe("legal pages", () => {
    it("are never returned by search, however the query is worded", () => {
      for (const q of [
        "media buying providers finding and closing media buyers through Telegram communities",
        "how CRMChat handles client data and privacy",
      ]) {
        const files = searchKB(q, 10).map((r) => r.filename);
        expect(files).not.toContain("privacy-policy.md");
        expect(files).not.toContain("data-handling-policy.md");
      }
    });

    it("are still reachable by name", () => {
      expect(getKBArticle("privacy-policy.md")).toBeDefined();
    });
  });

  describe("search on common words", () => {
    it("still finds pages when every query word is common", () => {
      // "telegram outreach" is a core head term; with both words on most pages it
      // used to return nothing at all.
      expect(searchKB("telegram outreach", 4).length).toBeGreaterThan(0);
    });

    it("folds parse / parser / parsing together", () => {
      const files = searchKB("how to parse telegram groups", 4).map((r) => r.filename);
      expect(files).toContain("telegram-group-parser.md");
    });
  });

  describe("fullKBContext", () => {
    it("holds every doc, in a fixed order, so the cached prefix never changes between calls", async () => {
      const a = fullKBContext();
      const files = seoDocs().map((d) => d.filename).sort();
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) expect(a).toContain(`--- KB doc: ${f} (`);
      expect(a.indexOf(`--- KB doc: ${files[0]} (`)).toBe(0);
      await initKB({ KB_PATH: kbDir });
      expect(fullKBContext()).toBe(a);
    });

    it("carries no frontmatter", () => {
      expect(fullKBContext()).not.toMatch(/^audience: \[/m);
    });

    it("includes the pricing page whole, whatever the topic", () => {
      expect(fullKBContext()).toContain(pricingBody().trim());
    });
  });
});
