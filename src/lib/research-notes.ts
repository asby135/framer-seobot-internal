/**
 * Notes about how the article was researched, written into the article itself:
 * "Only MetaTrader's definition is verified here", "No primary legal source was
 * checked", "Not published here, check Meta".
 *
 * They tell the reader what the writer failed to check, which is useless to the
 * reader and is what a search engine or assistant then quotes. The main cause
 * was the research step's "could not verify" list going to the writer (see
 * renderResearchBrief); this is the net behind it.
 */

const EN = [
  // First person.
  /\bI (?:could not|couldn't|was unable to|picked|chose|selected|did not find|didn't find|found no|checked)\b/,
  /\bwe (?:could not|couldn't|were unable to) (?:confirm|verify|find)\b/,
  // "verified here", "not published here", "one limit confirmed here".
  /\b(?:verified|confirmed|published|checked) here\b|\bnot (?:covered|quoted|listed) here\b|\bcould not (?:be )?(?:verif(?:y|ied)|confirm(?:ed)?)\b/,
  /\b(?:was|were|is|are) not (?:independently )?(?:confirmed|verifiable)\b|\b(?:was|were) not (?:independently )?(?:verified|checked)\b/,
  /\bno [^.]{0,40}\bwas (?:checked|found|verified)\b|\bdid not confirm whether\b/,
  // The article talking about what it does not say.
  /\bthis (?:article|piece|guide|post) (?:does not|doesn't|cannot|could not|did not) (?:quote|cover|include|list|give|state|establish|confirm|verify|claim|answer)\b/,
  /\b(?:verified|confirmed|checked) for this (?:article|piece|guide)\b/,
  // Our own working vocabulary.
  /\bper the research\b|\bresearch (?:reviewed|block)\b|\bfact sheet\b|\bnot a sourced\b|\bfrom the last 12 months\b/,
  /\b(?:the|crmchat(?:'s)?) knowledge base (?:says|states|recommends|notes|does not|lists)\b/,
  /\bno (?:public|primary)[- ](?:source )?(?:study|source|data|benchmark|figures?)\b|\bno\b[^.]{0,60}\bfrom a primary source\b|\bwithout a primary source\b|\bprimary[- ]source figures\b/,
  /\bno honest claim\b|\bno verified benchmark\b|\beach checked on its own (?:page|site)\b/,
  // The writer's doubt about a source, handed to the reader as homework.
  /\bso verify this on\b|\bconfirm the current rule on\b/,
];

const RU = [
  /(?:подтвержд[её]н[ао]?|проверен[ао]?|опубликован[ао]?) здесь|здесь (?:не )?(?:подтвержд|проверен|опубликован|приводятся)/,
  /(?<!никогда )(?<![а-яё])не (?:проверял(?:ся|ась|ись|ось)|подтвержден[аоы]?|подтверждён|удалось (?:подтвердить|проверить|найти))(?![а-яё])/,
  /(?:эта статья|это руководство|этот (?:гайд|материал)) не (?:утвержда|устанавлива|отвеча|приводит|подтвержда|описыва)/,
  /в этой статье (?:мы )?(?:их |её |его )?не (?:привод|указыва)|для этой статьи не /,
  /баз[аеы] знаний crmchat|в базе знаний crmchat/,
  /нет (?:подтвержд[её]нн|провер)[а-яё]+ (?:бенчмарк|данн|цифр)|без первоисточника|из первоисточника не существует|первоисточники? [^.]{0,20}не проверял/,
  /каждый проверен на (?:собственн|сво)/,
];

const compile = (parts: RegExp[]) => new RegExp(parts.map((p) => p.source).join("|"), "i");
const EN_NOTE = compile(EN);
const RU_NOTE = compile(RU);

/**
 * Article HTML as plain text in which every block ends a sentence, so a table
 * cell ("Not published here") is judged alone and not glued to its neighbours.
 */
export function plainText(html: string): string {
  return html
    .replace(/<\/(?:p|li|h\d|td|th|tr|pre)>/g, ". ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/([.!?:])(?:\s*\.)+/g, "$1")
    .trim();
}

/** Plain text split into sentences. */
export function sentences(plain: string): string[] {
  return plain.split(/(?<=[.!?])\s+/).filter(Boolean);
}

/** Every sentence of `plain` (tags already stripped) that is a research note. */
export function findResearchNotes(plain: string, locale: "en" | "ru" = "en"): string[] {
  const pattern = locale === "ru" ? RU_NOTE : EN_NOTE;
  return sentences(plain).filter((s) => pattern.test(s));
}
