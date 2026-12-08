import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initKB, loadKB, getKBArticleCount, getKBArticle, getKBVersion, fullKBContext, searchKB, PRICING_DOC } from "./kb.js";
import type { KbDoc, KbMeta, KbSnapshot } from "./kb-source.js";
import { logger } from "../lib/logger.js";

afterEach(() => vi.restoreAllMocks());

function kb(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "seo-kb-"));
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  return root;
}
const doc = (audience: string, body: string) =>
  `---\naudience: [${audience}]\nstatus: current\nverified: 2026-12-08\n---\n${body}`;

/** A snapshot with the required pricing page, plus `files`. Values: a body, or [body, extra meta]. */
function snapshot(
  version: string,
  files: Record<string, string | [string, Partial<KbMeta>]>,
  { withPricing = true } = {}
): KbSnapshot {
  const all: Record<string, string | [string, Partial<KbMeta>]> = withPricing
    ? { [PRICING_DOC]: "# Pricing\n", ...files }
    : files;
  const docs: KbDoc[] = Object.entries(all).map(([filename, v]) => {
    const [body, meta] = typeof v === "string" ? [v, {}] : v;
    return {
      filename,
      path: `site/${filename}`,
      meta: { audience: ["seo"], status: "current", ...meta },
      body,
    };
  });
  return { docs, version };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("initKB", () => {
  it("loads the seo audience without frontmatter", async () => {
    const root = kb({
      "site/pricing-page.md": doc("seo", "# Pricing page\n"),
      "help-center/pricing.md": doc("seo", "# Pricing\n"),
      "internal/telegram-spam-block.md": doc("support", "# Spam block\n"),
    });
    await initKB({ KB_PATH: root });
    expect(getKBArticleCount()).toBe(2);
    expect(getKBArticle("pricing-page.md")?.content).toBe("# Pricing page\n");
    expect(getKBArticle("pricing-page.md")?.title).toBe("Pricing page");
    expect(getKBArticle("telegram-spam-block.md")).toBeUndefined();
    expect(getKBVersion()).toBe("local");
  });

  it("rejects a failed load and keeps the previous articles and version", async () => {
    await initKB({}, async () => snapshot("abc1234", { "a.md": "# A\n", "b.md": "# B\n" }));
    expect(getKBArticleCount()).toBe(3);
    expect(getKBVersion()).toBe("abc1234");

    const supportOnly = kb({ "internal/spam.md": doc("support", "# Spam\n") });
    await expect(initKB({ KB_PATH: supportOnly })).rejects.toThrow(/no docs for audience "seo"/);
    expect(getKBArticleCount()).toBe(3);
    expect(getKBArticle("a.md")?.content).toBe("# A\n");
    expect(getKBVersion()).toBe("abc1234");
  });

  it("names the source it failed to load from", async () => {
    await expect(initKB({ KB_PATH: "/nonexistent/crmchat-knowledge" })).rejects.toThrow(
      /\/nonexistent\/crmchat-knowledge/
    );
  });

  it("does not let an older, slower load overwrite a newer one", async () => {
    const slow = deferred<KbSnapshot>();
    const fast = deferred<KbSnapshot>();
    const older = initKB({}, () => slow.promise);
    const newer = initKB({}, () => fast.promise);

    fast.resolve(snapshot("new1111", { "new.md": "# New\n" }));
    await newer;
    slow.resolve(snapshot("old0000", { "old.md": "# Old\n", "older.md": "# Older\n" }));
    await older;

    expect(getKBVersion()).toBe("new1111");
    expect(getKBArticleCount()).toBe(2);
    expect(getKBArticle("new.md")).toBeDefined();
    expect(getKBArticle("old.md")).toBeUndefined();
  });

  it("applies a newer load that resolves after an older one", async () => {
    const first = deferred<KbSnapshot>();
    const second = deferred<KbSnapshot>();
    const a = initKB({}, () => first.promise);
    const b = initKB({}, () => second.promise);
    first.resolve(snapshot("aaa", { "a.md": "# A\n" }));
    await a;
    expect(getKBVersion()).toBe("aaa");
    second.resolve(snapshot("bbb", { "b.md": "# B\n" }));
    await b;
    expect(getKBVersion()).toBe("bbb");
    expect(getKBArticle("b.md")).toBeDefined();
  });
});

describe("required files", () => {
  it("refuses a base without the pricing page and keeps the previous one", async () => {
    await initKB({}, async () => snapshot("good111", { "a.md": "# A\n" }));
    await expect(
      initKB({}, async () => snapshot("bad2222", { "b.md": "# B\n" }, { withPricing: false }))
    ).rejects.toThrow(/pricing\.md/);
    expect(getKBVersion()).toBe("good111");
    expect(getKBArticle("a.md")).toBeDefined();
    expect(getKBArticle("b.md")).toBeUndefined();
  });

  it("warns, without failing, when pinned, unsearchable or kb_hints files are missing", async () => {
    const warn = vi.spyOn(logger, "warn");
    await initKB({}, async () => snapshot("thin333", { "a.md": "# A\n" }));
    expect(getKBVersion()).toBe("thin333");
    const call = warn.mock.calls.find((c) => /missing/i.test(String(c[1])));
    expect(call).toBeDefined();
    const missing = (call![0] as { missing: string[] }).missing;
    expect(missing).toContain("finding-b2b-decision-makers-telegram.md"); // PINS + kb_hints
    expect(missing).toContain("privacy-policy.md"); // NOT_SEARCHABLE
    expect(missing).toContain("industry-igaming.md"); // default kb_hints
    expect(missing).not.toContain(PRICING_DOC);
  });
});

describe("replaced_by", () => {
  const replaced = () =>
    snapshot("rep4444", {
      "old.md": ["# Old (deprecated)\n", { status: "deprecated", replaced_by: "new" }],
      "new.md": "# New\n",
      "self.md": ["# Self\n", { status: "deprecated", replaced_by: "self.md" }],
      "dangling.md": ["# Dangling\n", { status: "deprecated", replaced_by: "nowhere" }],
      "a.md": ["# A\n", { status: "deprecated", replaced_by: "b" }],
      "b.md": ["# B\n", { status: "deprecated", replaced_by: "c" }],
      "c.md": "# C\n",
    });

  it("getKBArticle returns the replacement of a deprecated doc", async () => {
    await initKB({}, async () => replaced());
    const got = getKBArticle("old.md");
    expect(got?.filename).toBe("new.md");
    expect(got?.content).toBe("# New\n");
  });

  it("follows one hop only, and ignores self-references and missing targets", async () => {
    await initKB({}, async () => replaced());
    expect(getKBArticle("a.md")?.filename).toBe("b.md");
    expect(getKBArticle("self.md")?.filename).toBe("self.md");
    expect(getKBArticle("dangling.md")?.filename).toBe("dangling.md");
    expect(getKBArticle("new.md")?.filename).toBe("new.md");
  });

  it("reads replaced_by from frontmatter", async () => {
    const root = kb({
      "help-center/pricing.md": doc("seo", "# Pricing\n"),
      "help-center/old-way.md":
        "---\naudience: [seo]\nstatus: deprecated\nreplaced_by: new-way\n---\n# Old way\n",
      "help-center/new-way.md": doc("seo", "# New way\n"),
    });
    await initKB({ KB_PATH: root });
    expect(getKBArticle("old-way.md")?.filename).toBe("new-way.md");
  });

  it("leaves the full context and search alone: the deprecation notice stays in both", async () => {
    await initKB({}, async () => replaced());
    expect(fullKBContext()).toContain("--- KB doc: old.md (Old (deprecated)) ---");
    expect(searchKB("old deprecated", 10).map((r) => r.filename)).toContain("old.md");
  });

  it("plain-folder fixtures carry no replaced_by", () => {
    const dir = mkdtempSync(join(tmpdir(), "seo-kb-flat-"));
    writeFileSync(join(dir, "x.md"), "# X\n");
    loadKB(dir);
    expect(getKBArticle("x.md")?.filename).toBe("x.md");
  });
});

describe("fullKBContext after a reload", () => {
  it("changes when the base does", async () => {
    await initKB({}, async () => snapshot("one5555", { "a.md": "# A\nfirst\n" }));
    const before = fullKBContext();
    await initKB({}, async () => snapshot("two6666", { "a.md": "# A\nsecond\n" }));
    const after = fullKBContext();
    expect(after).not.toBe(before);
    expect(after).toContain("second");
    expect(after).not.toContain("first");
  });
});
