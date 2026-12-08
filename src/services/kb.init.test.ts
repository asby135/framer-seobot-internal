import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initKB, getKBArticleCount, getKBArticle, getKBVersion } from "./kb.js";
import type { KbDoc, KbSnapshot } from "./kb-source.js";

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

function snapshot(version: string, files: Record<string, string>): KbSnapshot {
  const docs: KbDoc[] = Object.entries(files).map(([filename, body]) => ({
    filename,
    path: `site/${filename}`,
    meta: { audience: ["seo"], status: "current" },
    body,
  }));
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
      "internal/telegram-spam-block.md": doc("support", "# Spam block\n"),
    });
    await initKB({ KB_PATH: root });
    expect(getKBArticleCount()).toBe(1);
    expect(getKBArticle("pricing-page.md")?.content).toBe("# Pricing page\n");
    expect(getKBArticle("pricing-page.md")?.title).toBe("Pricing page");
    expect(getKBArticle("telegram-spam-block.md")).toBeUndefined();
    expect(getKBVersion()).toBe("local");
  });

  it("rejects a failed load and keeps the previous articles and version", async () => {
    await initKB({}, async () => snapshot("abc1234", { "a.md": "# A\n", "b.md": "# B\n" }));
    expect(getKBArticleCount()).toBe(2);
    expect(getKBVersion()).toBe("abc1234");

    const supportOnly = kb({ "internal/spam.md": doc("support", "# Spam\n") });
    await expect(initKB({ KB_PATH: supportOnly })).rejects.toThrow(/no docs for audience "seo"/);
    expect(getKBArticleCount()).toBe(2);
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
    expect(getKBArticleCount()).toBe(1);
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
