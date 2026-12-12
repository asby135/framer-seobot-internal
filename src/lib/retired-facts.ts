import { sentences } from "./research-notes.js";

/**
 * Facts about crmchat that used to be true and are still in published articles.
 *
 * The knowledge base is corrected in one place; the articles written from its
 * old version are not. In December 2026 live articles still recommended 20-50
 * cold messages a day per account, against 5 (15 with Telegram Premium) in the
 * knowledge base.
 *
 * WHEN A FACT CHANGES IN THE KNOWLEDGE BASE, ADD IT HERE. New drafts are then
 * checked against it, and GET /api/articles/content-audit lists every article
 * that still says the old thing.
 */
export interface RetiredFact {
  id: string;
  /** Whether one sentence, English or Russian, states the old fact. */
  matches: (sentence: string) => boolean;
  /** What is true now, given to the revision pass and shown in the audit. */
  now: string;
}

/** Highest cold-message count per account per day we recommend (Premium, second month on). */
const MAX_COLD_PER_DAY = 15;

const COLD = /cold|premium|stranger|unsolicited|first[- ](?:touch|contact)|new (?:contacts|leads|dms)|outreach|outbound|touchpoint|per account|\/account|холодн|незнаком|новы[а-яё]+ контакт|на (?:один )?аккаунт|с (?:одного )?аккаунта|аутрич/i;
/** A count of messages a day: "15 cold messages per day", "10–15/day", "15-message daily cap", "15 на аккаунт". */
const DAILY =
  /(?<![\d.,$€×x+])(?:\d{1,2} ?(?:-|–|—|to|до) ?)?(\d{2})(?![\d.,]\d|\d|\+? ?(?:%|percent|minute|second|hour|word|character|day|week|month|account|team|people|randomi|action|минут|секунд|час|слов|символ|дн|недел|месяц|аккаунт|человек|рандом|действ))([^.;:,]{0,60}?)(?:a day|per day|daily|\/ ?day|per account|\/ ?account|в день|в сутки|ежедневно|\/ ?день|на (?:один )?аккаунт)/gi;
/** Around the figure: warm contacts, warmup actions or somebody else's limit. */
const OTHER_SUBJECT = /warm (?:contact|lead|list|re-)|т[её]пл[а-яё]+ (?:контакт|лид|баз)|action|действи|chatted|talked to|общались|переписывались|xreacher|telegrin|its (?:own )?faq|в его faq|read|group|групп|conversation|диалог|переписок|разговор|meeting|встреч|-person/i;
/** "Jumping to 30 a day is the fastest way to get banned" warns, it does not recommend. */
const WARNING = /\bjump|blast|spike|fastest way|suddenly|скач|резк|верный способ|быстрый способ|внезапно/i;
const CONSEQUENCE = /^[^.,;]{0,50}\b(?:will get|gets?) (?:reported|flagged|banned|restricted)|(?:флаг|быстро (?:получ|попад)|быстро получит|жалоб|не похож)/i;

/** A cold-message limit above what we recommend, stated as advice. */
function statesHighColdLimit(sentence: string): boolean {
  if (!COLD.test(sentence)) return false;
  for (const m of sentence.matchAll(DAILY)) {
    const figure = Number(m[1]);
    if (figure <= MAX_COLD_PER_DAY || figure > 60) continue;
    const rest = sentence.slice(m.index + m[0].length);
    const around = sentence.slice(Math.max(0, m.index - 70), m.index) + m[0] + rest.slice(0, 45).split(/[,;]/)[0];
    if (OTHER_SUBJECT.test(around) || CONSEQUENCE.test(rest.replace(/^[^,.]*, /, "")) || CONSEQUENCE.test(rest) || (figure >= 20 && WARNING.test(sentence))) continue;
    return true;
  }
  return false;
}

export const RETIRED_FACTS: RetiredFact[] = [
  {
    id: "cold-limit",
    matches: statesHighColdLimit,
    now: "The safe cold limit is 5 messages per account per day without Telegram Premium. With Premium, 5 a day in the first month and up to 15 a day from the second.",
  },
  {
    // December 2026: for a few days the Premium ceiling was 10.
    id: "cold-limit-10",
    matches: (s) =>
      /premium/i.test(s) &&
      /(?:up to|to|maximum of|max(?:imum)?:?|ceiling of|до|максимум) 10(?![\d.,%]| ?(?:accounts|reminders|photos|аккаунт))[^.]{0,60}(?:second month|month 2|a day|per day|\/ ?day|второго месяца|в день)/i.test(s),
    now: "With Telegram Premium the limit is up to 15 cold messages a day from the second month. Without it, 5.",
  },
  {
    id: "premium-required",
    matches: (s) =>
      /premium (?:is|as) (?:a )?(?:required|mandatory|must)|requires? telegram premium|always (?:buy|purchase) telegram premium|premium (?:обязателен|необходим|требуется)/i.test(s) &&
      !/не обязател|not (?:required|mandatory)/i.test(s),
    now: "Telegram Premium is recommended for outreach accounts, not required.",
  },
  {
    id: "account-age",
    matches: (s) => /\b70\+?[- ]days?\b|(?:старше|не менее|возраст[а-яё]* (?:от )?)\s?70\+? дн|70\+ дн/i.test(s),
    now: "Accounts bought from crmchat are warmed up and at least 30 days old.",
  },
  {
    id: "datanewton",
    matches: (s) => /data\s?newton|crmchatcontactbot/i.test(s),
    now: "Decision-makers are found with AI Lead Search, inside crmchat.",
  },
  {
    id: "web3-database",
    matches: (s) => /web3-database|7[,\s ]?000\+ (?:verified |web3 )/i.test(s),
    now: "The Web3 contacts are part of AI Lead Search, Worldwide mode.",
  },
  {
    id: "lookalike-finder",
    matches: (s) => /crmchat[^.]{0,80}look-?a-?like|look-?a-?like audience (?:finder|discovery)/i.test(s),
    now: "The Look-alike Audience Finder is discontinued. Use AI Lead Search.",
  },
];

export interface RetiredHit {
  id: string;
  now: string;
  sentence: string;
}

/** Every sentence of `plain` (tags already stripped) that states a retired fact. */
export function findRetiredFacts(plain: string): RetiredHit[] {
  const hits: RetiredHit[] = [];
  for (const sentence of sentences(plain)) {
    for (const fact of RETIRED_FACTS) {
      if (fact.matches(sentence)) hits.push({ id: fact.id, now: fact.now, sentence });
    }
  }
  return hits;
}
