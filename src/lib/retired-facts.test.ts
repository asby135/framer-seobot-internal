import { describe, it, expect } from "vitest";
import { findRetiredFacts } from "./retired-facts.js";

const ids = (s: string) => findRetiredFacts(s).map((h) => h.id);

describe("findRetiredFacts", () => {
  it.each([
    "Telegram Premium raises cold limits to 15 per account per day.",
    "Cap cold messages at 15 per account per day.",
    "A properly warmed account can sustain 10–15 cold messages per day.",
    "Premium поднимает потолок холодных сообщений до 15 на аккаунт в день.",
    "Новым или «холодным» аккаунтам стоит начинать с 10-15 сообщений в день.",
    "Cap cold messages at around 15 per account per day, starting at 5.",
    "Daily limits hard-stop at 15 messages/account/day.",
    "The safe zone for a single Telegram account is roughly 40-60 new cold DMs per day.",
    "Start at 30–50 messages/day per account.",
    "Three accounts: hold a 15-message daily ceiling per account.",
  ])("finds the old cold limit in: %s", (s) => expect(ids(s)).toContain("cold-limit"));

  it.each([
    "With Premium, start at 5 cold messages a day and go up to 10 a day from the second month.",
    "Keep warm contacts under 50 messages a day with Premium.",
    "Xreacher's own FAQ puts a Premium account at 20-30 messages a day.",
    "According to crmchat's FAQ, you can send 40-50 messages per account per day to people you have chatted with before.",
    "A fresh account that jumps to 30 cold messages a day is the fastest way to get banned.",
    "A dormant account sending 50 cold DMs a day gets reported fast.",
    "crmchat's warmup runs 8-15 randomized actions per day on a new account.",
    "Cold reply rates of 15% per day are rare.",
    "Premium помогает, но начинайте с 5 холодных сообщений в день, потолок 10 в день.",
  ])("leaves: %s", (s) => expect(ids(s)).not.toContain("cold-limit"));

  it("finds the other retired facts", () => {
    expect(ids("Accounts bought from crmchat are at least 70 days old.")).toEqual(["account-age"]);
    expect(ids("Аккаунты crmchat существуют 70+ дней.")).toEqual(["account-age"]);
    expect(ids("Look them up with DataNewton.")).toEqual(["datanewton"]);
    expect(ids("Telegram Premium is required to reach the higher limit.")).toEqual(["premium-required"]);
    expect(ids("Telegram Premium is recommended, not required.")).toEqual([]);
    expect(ids("Telegram Premium не обязателен, но crmchat его рекомендует.")).toEqual([]);
    expect(ids("crmchat's look-alike audience finder expands the list.")).toEqual(["lookalike-finder"]);
  });
});
