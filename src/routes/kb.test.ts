import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { kbWebhook, kbSecretMatches } from "./kb.js";
import { applyAuth } from "../lib/auth.js";
import { initKB, getKBArticleCount, getKBArticle, getKBVersion } from "../services/kb.js";
import type { KbSnapshot } from "../services/kb-source.js";

function kbDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "seo-kb-webhook-"));
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  return root;
}
const doc = (audience: string, body: string) =>
  `---\naudience: [${audience}]\nstatus: current\nverified: 2026-12-08\n---\n${body}`;

const SECRET = "s3cret-reload-token";
const saved: Record<string, string | undefined> = {};
const KEYS = ["KB_RELOAD_SECRET", "KB_PATH", "KB_REPO", "KB_GITHUB_TOKEN", "KB_AUDIENCE"];

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  process.env.KB_RELOAD_SECRET = SECRET;
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function app(): Hono {
  // Mirrors src/index.ts: auth on the protected paths, the webhook beside it.
  const a = new Hono();
  a.route("/api/kb-webhook", kbWebhook);
  applyAuth(a);
  return a;
}

const post = (headers: Record<string, string> = {}) =>
  app().request("/api/kb-webhook", { method: "POST", headers });

describe("kbSecretMatches", () => {
  it("accepts only an exact match", () => {
    expect(kbSecretMatches("abc", "abc")).toBe(true);
    expect(kbSecretMatches("abd", "abc")).toBe(false);
    expect(kbSecretMatches("abcd", "abc")).toBe(false);
    expect(kbSecretMatches("ab", "abc")).toBe(false);
  });

  it("fails closed when either side is missing or empty", () => {
    expect(kbSecretMatches(undefined, "abc")).toBe(false);
    expect(kbSecretMatches("abc", undefined)).toBe(false);
    expect(kbSecretMatches("", "")).toBe(false);
    expect(kbSecretMatches(undefined, undefined)).toBe(false);
  });
});

describe("POST /api/kb-webhook", () => {
  it("rejects a request without the secret", async () => {
    const res = await post();
    expect(res.status).toBe(401);
    // The webhook's own answer, not the bearer-key middleware's: auth does not cover this path.
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("rejects a wrong secret", async () => {
    const res = await post({ "x-kb-secret": "wrong" });
    expect(res.status).toBe(401);
  });

  it("rejects every request when KB_RELOAD_SECRET is unset", async () => {
    delete process.env.KB_RELOAD_SECRET;
    const res = await post({ "x-kb-secret": "" });
    expect(res.status).toBe(401);
  });

  it("reloads the base with the right secret", async () => {
    process.env.KB_PATH = kbDir({
      "help-center/pricing.md": doc("seo", "# Pricing\n"),
      "site/two.md": doc("seo, support", "# Two\n"),
      "internal/three.md": doc("support", "# Three\n"),
    });
    const res = await post({ "x-kb-secret": SECRET });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, articles: 2, version: "local" });
    expect(getKBArticleCount()).toBe(2);
  });

  it("answers 500 on a failed reload and keeps the previous base", async () => {
    // A downloaded base, so a reload from the local folder would change the version.
    const kept: KbSnapshot = {
      version: "abc1234",
      docs: ["pricing.md", "kept.md"].map((filename) => ({
        filename,
        path: `site/${filename}`,
        meta: { audience: ["seo"], status: "current" as const },
        body: `# ${filename}\n`,
      })),
    };
    await initKB({}, async () => kept);
    process.env.KB_PATH = kbDir({ "internal/spam.md": doc("support", "# Spam\n") });
    const res = await post({ "x-kb-secret": SECRET });
    expect(res.status).toBe(500);
    expect(getKBArticleCount()).toBe(2);
    expect(getKBArticle("kept.md")).toBeDefined();
    expect(getKBVersion()).toBe("abc1234");
  });

  it("answers 500 when the new base lacks the pricing page, and keeps the previous base", async () => {
    await initKB({ KB_PATH: kbDir({ "help-center/pricing.md": doc("seo", "# Pricing\n") }) });
    process.env.KB_PATH = kbDir({ "site/other.md": doc("seo", "# Other\n") });
    const res = await post({ "x-kb-secret": SECRET });
    expect(res.status).toBe(500);
    expect(getKBArticle("pricing.md")).toBeDefined();
    expect(getKBArticle("other.md")).toBeUndefined();
  });
});

describe("/api/kb stays behind the bearer key", () => {
  it("rejects /api/kb/refresh without a key", async () => {
    const res = await app().request("/api/kb/refresh", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Missing or invalid Authorization header" });
  });
});
