import { describe, it, expect, vi } from "vitest";
import {
  buildCompetitorPrompt,
  competitorNotice,
  crawlArticles,
  findKeywordIdeas,
  isArticleUrl,
  newPosts,
  nextSeeds,
  parseSitemap,
  runCompetitorCheck,
  weeklyLastRun,
  SEED_KEYWORDS,
  type CompetitorDeps,
} from "./competitor-topics.js";

const TODAY = "2026-12-12";

describe("parseSitemap", () => {
  it("reads urls and child sitemaps, with entities, CDATA and dates", () => {
    const xml = `<urlset><url><loc>https://a.com/blog/x?a=1&amp;b=2</loc><lastmod>2026-12-01T10:00:00Z</lastmod></url>
      <url><loc><![CDATA[https://a.com/blog/y]]></loc></url></urlset><sitemap><loc> https://a.com/s.xml </loc></sitemap>`;
    expect(parseSitemap(xml)).toEqual([
      { kind: "url", loc: "https://a.com/blog/x?a=1&b=2", lastmod: "2026-12-01" },
      { kind: "url", loc: "https://a.com/blog/y", lastmod: "" },
      { kind: "sitemap", loc: "https://a.com/s.xml", lastmod: "" },
    ]);
  });
});

describe("isArticleUrl", () => {
  it.each([
    "https://entergram.com/blog/employee-leaves-telegram-client-data",
    "https://lurera.ai/academy/best-time-to-send-ppv-onlyfans",
    "https://melioralab.io/en/blog/telegram-outreach.html",
  ])("keeps %s", (url) => expect(isArticleUrl(url)).toBe(true));

  it.each([
    "https://www.supercreator.app/ru/agencies/cities/london",
    "https://fangate.app/sq/blog/what-is-a-telegram-crm",
    "https://lurera.ai/academy/set-up-lurera/pt-br",
    "https://entergram.com/blog",
    "https://entergram.com/pricing",
    "https://onlymonster.ai/blog/author/om-team/",
    "not a url",
  ])("drops %s", (url) => expect(isArticleUrl(url)).toBe(false));
});

describe("newPosts", () => {
  const articles = new Map([
    ["https://a.com/blog/old", "2025-01-01"],
    ["https://a.com/blog/undated", ""],
    ["https://a.com/blog/new", "2026-12-10"],
  ]);

  it("on first sight of a domain, takes only recent posts, not the whole archive", () => {
    expect(newPosts("a.com", articles, new Set(), TODAY).map((p) => p.url)).toEqual(["https://a.com/blog/new"]);
  });

  it("afterwards, takes whatever was not there before, dated or not", () => {
    const known = new Set(["https://a.com/blog/old"]);
    expect(newPosts("a.com", articles, known, TODAY).map((p) => p.url)).toEqual([
      "https://a.com/blog/new",
      "https://a.com/blog/undated",
    ]);
  });

  it("caps one domain, so a bulk upload cannot crowd out the others", () => {
    const many = new Map(Array.from({ length: 80 }, (_, i) => [`https://a.com/blog/p${i}`, TODAY] as const));
    expect(newPosts("a.com", many, new Set(), TODAY).length).toBeLessThanOrEqual(15);
  });
});

describe("crawlArticles", () => {
  const site = (pages: Record<string, string>) => async (url: string) => {
    if (!(url in pages)) throw new Error("HTTP 404");
    return pages[url];
  };

  it("follows robots.txt and child sitemaps, skipping creator catalogs", async () => {
    const articles = await crawlArticles(
      "a.com",
      site({
        "https://a.com/robots.txt": "User-agent: *\nSitemap: https://a.com/index.xml",
        "https://a.com/index.xml":
          "<sitemap><loc>https://a.com/blog.xml</loc></sitemap><sitemap><loc>https://a.com/creators.xml</loc></sitemap>",
        "https://a.com/blog.xml": "<url><loc>https://a.com/blog/x</loc><lastmod>2026-12-01</lastmod></url>",
        "https://a.com/creators.xml": "<url><loc>https://a.com/blog/should-not-appear</loc></url>",
      })
    );
    expect([...articles]).toEqual([["https://a.com/blog/x", "2026-12-01"]]);
  });

  it("falls back to the usual addresses, and fails when nothing can be read", async () => {
    const found = await crawlArticles("a.com", site({ "https://a.com/sitemap.xml": "<url><loc>https://a.com/blog/x</loc></url>" }));
    expect(found.size).toBe(1);
    await expect(crawlArticles("a.com", site({}))).rejects.toThrow(/404/);
  });

  it("does not loop on a sitemap that lists itself", async () => {
    const found = await crawlArticles(
      "a.com",
      site({ "https://a.com/sitemap.xml": "<sitemap><loc>https://a.com/sitemap.xml</loc></sitemap>" })
    );
    expect(found.size).toBe(0);
  });
});

describe("findKeywordIdeas", () => {
  it("asks for the gaps of the best own pages, then related searches, and drops junk", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const serpstat = {
      rows: async (method: string, params: Record<string, unknown>) => {
        calls.push([method, params]);
        if (method.endsWith("getTopUrls")) {
          return [
            { url: "https://crmchat.ai/blog/small", potencial_traff: 1 },
            { url: "https://crmchat.ai/blog/big", potencial_traff: 900 },
          ];
        }
        if (method.endsWith("getUrlMissingKeywords")) return [{ keyword: "telegram ads", region_queries_count: 3600 }];
        return [
          { keyword: "Telegram Newsletter", region_queries_count: 1600, difficulty: 6.4 },
          { keyword: "telegram ads", region_queries_count: 3600, difficulty: 27 },
          { keyword: "telegram group search", region_queries_count: 9000, difficulty: 5 },
          { keyword: "web3 crm", region_queries_count: 50, difficulty: 1 },
        ];
      },
    };
    const ideas = await findKeywordIdeas(serpstat, ["telegram marketing"]);
    expect(ideas).toEqual([
      { keyword: "telegram ads", volume: 3600, difficulty: null },
      { keyword: "telegram newsletter", volume: 1600, difficulty: 6 },
      { keyword: "web3 crm", volume: 50, difficulty: 1 },
    ]);
    expect(calls[1][1].url).toBe("https://crmchat.ai/blog/big");
  });
});

describe("nextSeeds", () => {
  it("walks the whole list and wraps round", () => {
    const seen = new Set<string>();
    let cursor = 0;
    for (let week = 0; week < Math.ceil(SEED_KEYWORDS.length / 3); week++) {
      const next = nextSeeds(cursor);
      next.seeds.forEach((s) => seen.add(s));
      cursor = next.cursor;
    }
    expect(seen.size).toBe(SEED_KEYWORDS.length);
  });
});

describe("runCompetitorCheck", () => {
  const setup = (over: Partial<CompetitorDeps> = {}) => {
    const deps: CompetitorDeps = {
      domains: ["a.com", "b.com"],
      crawl: vi.fn(async (d: string) => new Map([[`https://${d}/blog/new`, TODAY]])),
      knownUrls: () => new Set(),
      rememberUrls: vi.fn(),
      keywords: vi.fn(async () => [{ keyword: "telegram newsletter", volume: 1600, difficulty: 6 }]),
      propose: vi.fn(async () => ["How to Run a Telegram Newsletter", "A Repeat"]),
      dedupe: vi.fn(async (t: string[]) => t.filter((x) => x !== "A Repeat")),
      insert: vi.fn((t: string[]) => t),
      notify: vi.fn(async () => undefined),
      today: () => TODAY,
      ...over,
    };
    return deps;
  };

  it("stores the deduplicated topics, remembers the posts and reports", async () => {
    const deps = setup();
    const result = await runCompetitorCheck(deps);
    expect(result.topics).toEqual(["How to Run a Telegram Newsletter"]);
    expect(deps.rememberUrls).toHaveBeenCalledWith("a.com", ["https://a.com/blog/new"]);
    expect(deps.notify).toHaveBeenCalledWith(result.topics);
  });

  it("changes nothing in a dry run", async () => {
    const deps = setup();
    expect((await runCompetitorCheck(deps, true)).topics).toHaveLength(1);
    expect(deps.insert).not.toHaveBeenCalled();
    expect(deps.rememberUrls).not.toHaveBeenCalled();
    expect(deps.notify).not.toHaveBeenCalled();
  });

  it("does not remember posts when picking titles fails, so the retry sees them again", async () => {
    const deps = setup({ propose: async () => { throw new Error("overloaded"); } });
    await expect(runCompetitorCheck(deps)).rejects.toThrow("overloaded");
    expect(deps.rememberUrls).not.toHaveBeenCalled();
  });

  it("survives one dead site and a Serpstat outage", async () => {
    const deps = setup({
      crawl: async (d) => {
        if (d === "a.com") throw new Error("HTTP 403");
        return new Map([[`https://${d}/blog/new`, TODAY]]);
      },
      keywords: async () => { throw new Error("Serpstat down"); },
    });
    const result = await runCompetitorCheck(deps);
    expect(result.failedDomains).toEqual(["a.com"]);
    expect(result.topics).toHaveLength(1);
  });

  it("fails when both sources are gone, so the scheduler retries and alerts", async () => {
    const deps = setup({
      crawl: async () => { throw new Error("offline"); },
      keywords: async () => { throw new Error("Serpstat down"); },
    });
    await expect(runCompetitorCheck(deps)).rejects.toThrow("Serpstat down");
  });

  it("checks blogs alone when there is no token", async () => {
    expect((await runCompetitorCheck(setup({ keywords: null }))).topics).toHaveLength(1);
  });

  it("skips the model and still reports when nothing is new", async () => {
    const deps = setup({ crawl: async () => new Map(), keywords: async () => [] });
    expect((await runCompetitorCheck(deps)).topics).toEqual([]);
    expect(deps.propose).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenCalledWith([]);
  });
});

describe("weeklyLastRun", () => {
  it("is due on the first run and after seven days, and not before", () => {
    expect(weeklyLastRun(null, TODAY)).toBeNull();
    expect(weeklyLastRun("2026-12-05", TODAY)).toBe("2026-12-05");
    expect(weeklyLastRun("2026-12-06", TODAY)).toBe(TODAY);
    expect(weeklyLastRun(TODAY, TODAY)).toBe(TODAY);
  });
});

describe("texts", () => {
  it("gives the model volumes and the covered list", () => {
    const prompt = buildCompetitorPrompt({
      posts: [{ domain: "a.com", url: "https://a.com/blog/x" }],
      keywords: [{ keyword: "telegram newsletter", volume: 1600, difficulty: null }],
      audiences: ["Agencies"],
      covered: ["Old Topic"],
    });
    expect(prompt).toContain("telegram newsletter (volume 1600, difficulty unknown)");
    expect(prompt).toContain("- Old Topic");
  });

  it("escapes titles and says so when a week is empty", () => {
    expect(competitorNotice(["A < B"])).toContain("A &lt; B");
    expect(competitorNotice([])).toMatch(/Nothing new/);
  });
});
