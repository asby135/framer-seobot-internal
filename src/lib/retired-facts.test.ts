import { describe, it, expect } from "vitest";
import { findRetiredFacts } from "./retired-facts.js";

const ids = (s: string) => findRetiredFacts(s).map((h) => h.id);

describe("findRetiredFacts", () => {
  it.each([
    "Start new accounts at 5 a day and cap cold messages at 25 per account per day.",
    "The safe zone for a single Telegram account is roughly 40-60 new cold DMs per day.",
    "Start at 30–50 messages/day per account.",
    "Для аккаунта с Premium безопасно 20–30 холодных сообщений в день.",
  ])("finds a cold limit above 15 in: %s", (s) => expect(ids(s)).toContain("cold-limit"));

  it.each([
    "With Premium, go up to 10 cold messages a day from the second month.",
    "С Telegram Premium со второго месяца можно отправлять до 10 в день.",
  ])("finds the short-lived limit of 10 in: %s", (s) => expect(ids(s)).toEqual(["cold-limit-10"]));

  it.each([
    "With Premium, start at 5 cold messages a day and go up to 15 a day from the second month.",
    "Without Telegram Premium, stay at 5 cold messages per account per day.",
    "Keep warm contacts under 50 messages a day with Premium.",
    "According to crmchat's FAQ, you can send 40-50 messages per account per day to people you have chatted with before.",
    "Xreacher's own FAQ puts a Premium account at 20-30 messages a day.",
    "A fresh account that jumps to 30 cold messages a day is the fastest way to get banned.",
    "A dormant account sending 50 cold DMs a day gets reported fast.",
    "crmchat's warmup runs 8-15 randomized actions per day on a new account.",
    "Cold reply rates of 15% per day are rare.",
    "Premium помогает, но первый месяц отправляйте 5 холодных сообщений в день, потолок 15 в день.",
  ])("leaves: %s", (s) => expect(ids(s)).toEqual([]));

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
