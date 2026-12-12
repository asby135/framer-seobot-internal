import { describe, it, expect } from "vitest";
import { findResearchNotes, plainText } from "./research-notes.js";

describe("findResearchNotes", () => {
  it.each([
    // All shipped in November and December 2026.
    "Only MetaTrader's provider definition is verified here.",
    "The one limit confirmed here is leverage.",
    "Whether a Telegram channel can link to a master account was not verified, so keep the two separate.",
    "This article does not establish whether Russian law restricts this.",
    "No primary legal source was checked, so take legal advice.",
    "Not published here, check Meta.",
    "Pricing is not covered here: check Meta's rate card.",
    "This article could not confirm an official one.",
    "The crmchat knowledge base says every new message creates a lead.",
    "The shortlist has five tools, each checked on its own page for what it does.",
    "No directory of contact details from a primary source exists, so none is listed.",
    "A bot cannot write first, so verify this on Telegram's page.",
  ])("finds %s", (s) => expect(findResearchNotes(s)).toHaveLength(1));

  it.each([
    "The fix was the same principle covered here, tiered tagging.",
    "The number only counts if it comes from a primary source, not a company's own site.",
    "Check the vendor site before you buy.",
    "Telegram confirmed the change in its blog.",
  ])("leaves %s", (s) => expect(findResearchNotes(s)).toEqual([]));

  it("reads Russian", () => {
    expect(findResearchNotes("Здесь подтверждено только определение провайдера.", "ru")).toHaveLength(1);
    expect(findResearchNotes("Цены тарифов не подтверждены.", "ru")).toHaveLength(1);
    expect(findResearchNotes("В базе знаний crmchat сказано, что лид создаётся сам.", "ru")).toHaveLength(1);
    expect(findResearchNotes("Перевозчик вообще никогда не проверялся.", "ru")).toEqual([]);
  });

  it("judges a table cell on its own", () => {
    const html = "<table><tbody><tr><td><p>WhatsApp</p></td><td><p>Not published here, check Meta</p></td></tr></tbody></table>";
    expect(findResearchNotes(plainText(html))).toEqual(["Not published here, check Meta."]);
  });
});
