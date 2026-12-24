# Alpha Architecture: working notes for coding agents

Read `docs/README.md` for the code layout, and the newest spec in
`docs/superpowers/specs/` for the feature you touch, before changing code. How
agents hand over, review and save quota: `docs/agent-collaboration.md`.

## What the product is

A VS Code extension that shows a repository's architecture, what a Git change
does to it, and whether the documents still match the code. It is the tool built
for a master thesis. Thesis text, evaluation data and QA evidence live in the
separate `master-thesis` repository, not here.

## Who does what

| Role | Model | Does |
|---|---|---|
| Lead | Sonnet | Daily work: plan, work orders, coordination, pull requests |
| Architect and final reviewer | Opus | Design and spec, hard decisions, one final review of each pull request |
| Writer | Sonnet | One planned task at a time, test first |
| Task reviewer | Sonnet, in a new session | Reads one task's diff against the spec; changes nothing |
| Simple work | Haiku | Small mechanical edits, click-through QA |

- Sonnet drives the daily work, to save quota. Opus is called for architecture and the final review.
- The final review is always done by an Opus session that did not write the code.
- The owner decides scope, merges and releases. To change a model, edit this table.

## How a feature moves

1. The architect writes a spec in `docs/superpowers/specs/` and the lead writes
   a plan in `docs/superpowers/plans/`. Small fixes skip this step.
2. Each plan task goes to one writer, then to one task reviewer.
3. The writer fixes the findings. Only that change is tested again.
4. The lead opens a pull request. The final reviewer reviews the whole branch.
5. The owner says yes, then it is merged.

## Checks

Node 20 or newer, and Python 3 on PATH.

```bash
npm ci
npm run check     # syntax; add every new .cjs or .js file to this script
npm test          # one file: node --test test/<name>.test.cjs
npm run package   # builds the .vsix
```

Write a failing test first. `npm run check` and `npm test` must both pass before
a pull request. `.github/workflows/tests.yml` runs them again on GitHub.

## Conventions

- Commit prefixes: `feat:` `fix:` `docs:` `refactor:` `test:` `chore:`.
- Branches: `feature/<short-name>`, `fix/<short-name>`, `docs/<short-name>`.
  Start from `main`.
- User-facing text is plain English, one idea per sentence, and says what the
  user gets.
- A UI change comes with a screenshot in its pull request.
- Releases: bump `package.json`, add a `CHANGELOG.md` entry, build with
  `npm run package`.

## Hard rules

- Do not push to `main`. Merging, tagging and publishing need the owner's OK.
- Never copy proprietary CodeBoarding code. MIT and Apache-2.0 sources may be
  used with attribution in `THIRD_PARTY_NOTICES.md`.
- This repository is public. Never commit keys, tokens, private code or data
  from evaluated projects, or thesis drafts.
- Never show a guess as a fact. Say what was skipped or could not be read.
