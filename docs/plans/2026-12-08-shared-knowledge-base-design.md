# Shared knowledge base: design

Date: 2026-12-08
Status: approved, not yet implemented

## Problem

The crmchat knowledge base lives in two copies:

- `Framer Plugin (SEOBot)/knowledge/`: 65 files, read by SEOBot's writer, revision pass and fact-checker.
- `crmchat-support-bot/knowledge/help-center/`: 42 files, put whole into the support bot's system prompt.

31 files are in both, and 21 of those have already drifted apart, in both directions. The bot has the
29 October edits to `reminders-notes-collaboration`, `customizing-pipeline-filters`,
`how-to-warm-up-telegram-accounts` and `faq-telegram-accounts`. SEOBot has the 24 November `pricing.md`.
The brand is written "crmchat" in one copy and "CRMChat" in the other. Every fact has to be edited twice,
and other projects and colleagues have no copy at all.

## Goal

One knowledge base that the user and colleagues (developers and technical marketers) edit in one place,
and that every project reads from. It must work on a laptop and in production deploys.

## Decisions

### Repository

- A private repository `asby135/crmchat-knowledge` under the user's personal account. Colleagues are
  added as collaborators. Moving it to an organization later only changes one env var per project,
  because GitHub redirects the old URL.
- Edits go through pull requests. CI runs the lint on every PR.

### Layout

```
crmchat-knowledge/
  help-center/     file name = Help Center slug
  site/            homepage, pricing-page, product-*, industry-*, comparison-*
  case-studies/
  internal/        verified facts that are not on the site
  scripts/lint.ts
  CLAUDE.md        writing rules for anyone editing through Claude
  README.md        onboarding and the loader spec
```

The folders are for people browsing the files. Which project loads a file is decided by its frontmatter.

### Article format

```yaml
---
audience: [support, seo]
source: https://crmchat.ai/help-center/<slug>
source_ru: https://crmchat.ai/ru/help-center/<slug>
verified: 2026-12-08
status: current          # or deprecated
replaced_by:             # slug of the replacing article, when deprecated
---
```

- Articles are written in English. A Russia-only part of a feature is a section of the same file, so there
  is one file per Help Center slug.
- File names must be unique across all folders. The support bot finds the articles a reply cites by
  matching `/help-center/<file name>` in the reply. That also matches `/ru/help-center/<file name>`.
- A deprecated article stays loaded, and its text becomes a short notice that names the replacement and
  says not to recommend the old flow. Skipping deprecated files would hide the notice from the model. The
  model could then describe a removed feature, and a customer arriving from an old link would get a wrong
  answer.
- The brand is written "crmchat" in lowercase.

### Delivery to projects

Each project gets a loader of about 60 lines. It is copied into the project; the spec is in the README.
It works like this:

1. **Source.** If `KB_REPO` is set, the loader downloads the `main` tarball through the GitHub API with
   `KB_GITHUB_TOKEN`, a fine-grained token that can only read this one repository, and extracts it to a
   temp directory. Otherwise it reads `KB_PATH`, which points to the local clone (for example
   `../crmchat-knowledge`).
2. **Filter.** It walks every `.md` file, parses the frontmatter and keeps the files whose `audience`
   includes `KB_AUDIENCE` (`support` for the bot, `seo` for SEOBot).
3. **Order.** It sorts by file name, so the text is byte-identical between loads and the prompt cache
   keeps hitting.
4. **Version.** It records the short commit SHA, and each project shows it in its KB status endpoint.

Both projects already have a reload endpoint: `POST /knowledge/reload` in the bot and `POST /kb/refresh`
in SEOBot. These endpoints will download the base again before they reload it. A GitHub Action in the
knowledge repo calls both endpoints, with a shared secret, after every push to `main`. An edit is live
about a minute after the merge, with no redeploy and no commit in the projects.

### Failures

- **The download fails at startup.** The loader retries 3 times, then the process exits. Railway or Docker
  restarts it. A bot without its knowledge base would answer from guesses, so failing loudly is better.
- **The download fails on reload.** The base already in memory stays. The endpoint returns 500, so the
  GitHub Action fails and the problem is visible.
- **The lint fails a PR** when:
  - two files share a name;
  - a required frontmatter field is missing;
  - `replaced_by` points to a file that does not exist;
  - "CRMChat" is spelled with capitals.
- **The lint warns** when the token count of an audience grows well past its current size. The support
  bot's base is about 30k tokens.

## Migration

1. **Merge the two copies.** The 65 SEOBot files, plus the user's 9 uncommitted edits that replace
   Look-alike Audience Finder with AI Lead Search, plus the 12 files only the bot has. For each of the 21
   drifted files:
   - start from the newer copy;
   - carry over the facts that only the older copy has;
   - do not settle a conflict of substance (a price, a limit, a name) silently: list it in the PR
     description for the user to decide.
2. **Assign audiences** by where each file is loaded today, so that no project gains or loses an article
   silently:
   - a file in both copies: `[support, seo]`;
   - a file only in SEOBot: `[seo]`;
   - a file only in the bot: `[support]`.

   Widening an audience later is a normal PR.
3. **Rename two Help Center files to their site slugs.** The bot cites them under the wrong URL today:
   - `osint-bots-telegram-outreach` becomes `osint-tools-for-telegram-outreach`;
   - `sell-ppv-content-telegram` becomes `how-to-sell-ppv-on-telegram`.
4. **Add the AI Lead Search content.**
   - Write `help-center/finding-b2b-decision-makers-telegram.md` from the EN and RU Help Center articles
     and the two video transcripts. It has a Worldwide section and a Russia section.
   - Turn `finding-decision-makers-ru-cis.md` (the DataNewton flow) into a deprecated notice with
     `replaced_by: finding-b2b-decision-makers-telegram`. The site already redirects that page to the new
     article.
   - Check the credit numbers against `credits-and-paid-research-tools.md`.
5. **Write CLAUDE.md.** It holds the rules that today live only in commit history and in one person's
   assistant memory:
   - never name the payment partner;
   - in Russian copy write «модель», not «креатор»;
   - never frame Telegram as a way around adult-content laws;
   - write "crmchat" in lowercase;
   - give every article a source and a verification date.
6. **Switch the projects one at a time.** The support bot goes first, then SEOBot. For each project:
   - capture the text the old loader produced and the text the new loader produces;
   - check that the difference is exactly the merges from step 1;
   - only then delete the project's `knowledge/` folder (and, in SEOBot, the Dockerfile's `COPY knowledge/`).
7. **Onboarding (in the README):**
   1. Get added as a collaborator.
   2. Clone the repository next to the projects.
   3. Set `KB_PATH` in each project's `.env`.
   4. Edit through pull requests.

   Deploy tokens are made once per service, not once per person.

## Out of scope

- An npm package for the loader. At about 60 lines, a copy in each project is simpler.
- An editor for non-technical colleagues. Everyone who edits works with git or Claude Code.
- Other consumers (the Tobira site agent, Claude Projects, a sales bot). Once the repository exists, they
  can read it the same way.
