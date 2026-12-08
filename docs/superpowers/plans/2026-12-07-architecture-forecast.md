# Architecture Forecast (RQ5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Forecast a branch's architecture change from its docs and tests alone (rules baseline + checked LLM), show it in the Git tab, and measure it against real merges (RQ5).

**Architecture:** Pure modules in `src/forecast-*.cjs` (input → forecasters → checker → scorer) reuse `modelAt`, `indexModel`, `diffModels` and `compareRefs`. The extension stores forecasts as branch artifacts, exposes `get_forecast` over MCP and draws the forecast with the existing two-map Git view. Evaluation scripts in the thesis repo drive the same modules over full clones.

**Tech Stack:** Node CommonJS, node:test, fake-DOM webview tests, git CLI, `agy` CLI (evaluation engine), Claude CLI (product engine).

**Spec:** `docs/superpowers/specs/2026-12-07-architecture-forecast-design.md` (read it first, including "Decisions after the builder check" and "Owner decisions").

## Global Constraints

- No new runtime dependencies. CommonJS, node:test, TDD (watch each test fail first).
- Fake DOM: no setInterval, no createTextNode.
- The forecaster never reads a code file of the branch. Doc files: under `docs/` or `doc/`, or `*.md`/`*.mdx`, except `CHANGELOG*`. Test files: `*.test.*`, `*.spec.*`, anything under `test/`, `tests/`, `__tests__/`.
- Levels forecast and scored: 0 and 1 only.
- Every forecast element carries ≥ 1 evidence `{file, line}` that exists in a docs/test file of the branch diff.
- Forecast storage: `.architecture-assessment/forecasts/<sha256(base, head, method)>.json` via `writeBranchArtifact`; read via `readBranchArtifact`.
- UI copy: meaning line "Forecast from docs and tests of <branch>; no code read." Badge text "forecast".
- Evaluation LLM engine: `agy --model claude-sonnet-5-5-medium --sandbox` (prompt via `-p`), 3 runs per case; control subset ~10 cases on Claude CLI.
- Code review for every task: `agy --model gemini-4-neon-medium --sandbox` with the task diff inlined in the prompt; the lead verifies findings.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, merge or tag.

## Review Focus

1. A branch whose docs/tests diff is empty (only code changed) → forecast is empty with reason "no docs or tests changed", not an error. (Task 1)
2. A test file that imports a path no box owns and no folder exists for in base → one `added` box, not one per import. (Task 3)
3. LLM output that is not JSON, wrapped in prose or fenced → parsed if a JSON object is recoverable, otherwise the run is recorded as failed, never thrown into the UI. (Task 4)
4. A forecast for a base/head pair that changed since it was stored (new commit on the branch) → not shown as current; `get_forecast` reports it stale. (Task 6)
5. Two forecast `added` boxes that both overlap the same true box → only one matches (one-to-one). (Task 5)

---

### Task 1: Forecast input (docs and tests only)

**Files:** Create `src/forecast-input.cjs`; Test `test/forecast-input.test.cjs` (temp git repos, like `test/branch-overview.test.cjs`).

**Interfaces — Produces:**
- `fileClass(path) -> 'doc' | 'test' | 'code' | 'other'`
- `forecastInput(root, { base, head }) -> Promise<{ base, head, docs: [{ path, status, added: [{ line, text }] }], tests: [{ path, status, added: [{ line, text }], imports: [string] }], reason?: string }>` — `added` lines are the head-side added lines (line numbers in the head file); `imports` are module specifiers parsed from the whole head test file (JS/TS `import … from`, `require()`, Python `import`/`from … import`).

- [ ] Step 1: tests — `fileClass` table (`docs/a.md`→doc, `README.md`→doc, `CHANGELOG.md`→other, `src/a.test.ts`→test, `tests/helpers/x.py`→test, `src/a.ts`→code); `forecastInput` on a repo where head adds `src/new.ts` (content `SECRET_CODE`), `docs/new.md`, `tests/new.test.js` (`import x from '../src/new'`): result has the doc and test lines, `imports` `['../src/new']`, and `JSON.stringify(result)` does not contain `SECRET_CODE`; a head with only code changes → `docs: [], tests: [], reason: 'no docs or tests changed'`.
- [ ] Step 2: run `node --test test/forecast-input.test.cjs` → FAIL (module missing).
- [ ] Step 3: implement with `git diff --name-status -z base head` and `git show head:<path>` only for doc/test paths; added line numbers from `git diff -U0`.
- [ ] Step 4: run → PASS. Step 5: commit "Forecast input: docs and tests of a branch, never its code".

### Task 2: Forecast checker

**Files:** Create `src/forecast-check.cjs`; Test `test/forecast-check.test.cjs`.

**Interfaces — Consumes:** Task 1 input; a base model (as from `modelAt`). **Produces:**
- `checkForecast(raw, { model, input }) -> { boxes: [...], arrows: [...], dropped: [{ element, reason }] }` where kept boxes are `{ id?, newName?, level: 0|1, status, evidence, reason }` and arrows `{ from, to, kind, status, evidence, reason }`. Drop reasons (exact strings): `'schema'`, `'unknown box'`, `'status needs existing box'`, `'unknown arrow end'`, `'no evidence'`, `'evidence not in docs or tests'`, `'level'`.

- [ ] Step 1: tests — one case per drop reason; a valid `added` box with `newName` and evidence on an added test line is kept; an arrow whose `to` is a kept `newName` box is kept; `changed` on a level-2 node → `'level'`.
- [ ] Steps 2–5: fail → implement → pass → commit "Forecast checker: keep only elements the base map and the branch's docs and tests support".

### Task 3: Rules baseline

**Files:** Create `src/forecast-baseline.cjs`; Test `test/forecast-baseline.test.cjs`.

**Interfaces — Consumes:** Task 1 input, base model, `indexModel(model, files)` from `src/model-diff.cjs` (owners: file → box). **Produces:** `baselineForecast(input, model) -> raw forecast` (same shape Task 2 checks; `kind: 'call'` on arrows).

Rules (spec "Forecasters" + decision 4): resolve each test import against the test file's directory; owner box at level 1 (and its level-0 ancestor) → `changed`; path under no owned folder → one `added` box per top folder, `newName` = that folder; two boxes referenced by one test file with no base edge → `added` arrow; changed-doc lines mentioning a box path or name → `changed`, an unknown repo-relative path → `added`. Evidence = the import line or the doc line.

- [ ] Step 1: tests on a small model fixture (two boxes `api`, `web`): test importing `api` → `api` changed; two imports `api`+`web` in one test → arrow `web→api`… (from = test's own box if any, else first import); three imports under `payments/` → exactly one added box `payments`; doc line "the `billing/` service" → added `billing`; output deterministic (deepEqual over two runs).
- [ ] Steps 2–5 → commit "Forecast baseline: rules over test imports and docs mentions".

### Task 4: LLM forecaster

**Files:** Create `src/forecast-llm.cjs`; Test `test/forecast-llm.test.cjs`.

**Interfaces — Consumes:** Tasks 1–3. **Produces:**
- `forecastPrompt(input, model, baseline) -> string` (base map at levels 0/1 as `id, title, level, paths`; base edges; docs/tests added lines with `file:line`; baseline as hints; JSON schema; "cite evidence as file and line from the lines above; never invent box ids").
- `parseForecast(text) -> raw | null` (accepts bare JSON, fenced JSON, or the first balanced `{…}` in prose; `null` otherwise).
- `llmForecast(input, model, { run, runs = 1 }) -> Promise<[{ raw, ok, tokens?, seconds }]>` where `run(prompt) -> Promise<{ text, tokens? }>` is injected (product: wraps `runEngine` from `branch-summary.cjs`; evaluation: wraps `agy`).

- [ ] Step 1: tests — prompt contains each added test line with `file:line` and no line from a code file; `parseForecast` on fenced, prose-wrapped and garbage text; `llmForecast` with a fake `run` returning garbage records `ok: false` and does not throw; `runs: 3` calls `run` 3 times.
- [ ] Steps 2–5 → commit "Forecast LLM: prompt, tolerant parsing, injected engine".

### Task 5: True delta and scorer

**Files:** Create `src/forecast-score.cjs`; Test `test/forecast-score.test.cjs`.

**Interfaces — Consumes:** `diffModels` result (`{ boxes, flows }`), base and head models. **Produces:**
- `trueDelta(diff, baseModel, headModel) -> { boxes: [{ id, level, status: 'added'|'removed'|'changed', files }], arrows: [{ from, to, status: 'added'|'removed' }] }` (levels 0/1; `moved`, `affected`, `unanalysed` excluded).
- `scoreForecast(forecast, truth) -> { boxes: { tp, fp, fn, precision, recall, f1 }, arrows: {…}, byLevel: { 0: {…}, 1: {…} } }` — matching per spec decision 2 (id; else folder overlap ≥ 0.5 of true box files; else normalised name), one-to-one greedy by overlap; arrows on (from, to) after mapping forecast new boxes to their matched true ids; precision/recall = 1 when both sides empty, 0 when only one side empty.

- [ ] Step 1: tests — exact matches; `added` by folder overlap 2/3 matches, 1/3 does not; two forecast boxes overlapping one true box → 1 tp + 1 fp; arrow to a matched new box scores tp; empty/empty → precision 1 recall 1.
- [ ] Steps 2–5 → commit "Forecast scoring: true delta from the Git compare and one-to-one matching".

### Task 6: Extension wiring — storage, Git tab messages, MCP

**Files:** Create `src/forecast.cjs` (orchestration + storage); Modify `src/git-tab.cjs` (messages), `src/mcp.cjs` (tool); Tests `test/forecast.test.cjs`, `test/git-tab.test.cjs`, `test/mcp.test.cjs`.

**Interfaces — Produces:**
- `forecastKey(base, head, method) -> sha256 hex`; `runForecast(root, { base, head, method: 'baseline'|'llm', run? }) -> Promise<{ base, head, method, createdAt, forecast, dropped }>` (writes the artifact); `readForecast(root, { base, head, method }) -> Promise<record|undefined>`.
- Git tab messages: webview → `git-forecast { base, head, method, runId }`, `git-forecast-cancel`; extension → `git-forecast-status { state: 'preparing'|'running'|'ready'|'error', runId, base, head, method, forecast?, dropped?, startedAt?, message? }`. Baseline runs without consent; LLM uses the same consent modal, clock and Cancel as the summary (reuse its pattern and runId rule).
- MCP tool `get_forecast { branch?: string }` → latest stored forecast for the current Git compare, with `stale: true` when the branch head moved since it was made; never computes.

- [ ] Step 1: tests — stored record round-trips and its file lives under `.architecture-assessment/forecasts/`; LLM forecast waits for consent and a cancelled run posts nothing after Cancel; `get_forecast` returns stored, returns `stale: true` after a new commit, and returns a "no forecast yet" message when none.
- [ ] Steps 2–5 → commit "Forecast in the extension: stored per base, head and method; Git tab messages; MCP get_forecast".

### Task 7: Forecast view in the Git tab

**Files:** Modify `media/git-panes.js` (add `forecastRows`), `media/git-view.js`, `media/git.css`; Tests `test/git-panes.test.cjs`, `test/architecture-view.test.cjs`.

**Interfaces — Consumes:** Task 6 messages; `createGitMaps` update input `{ rows, arrows, sides }`. **Produces:** `forecastRows({ baseNodes, forecast, scope }) -> { rows, arrows }` in the same shape as `paneRows`/`mapEdges` (forecast added boxes: `onBase: false, onHead: true, status: 'added', forecast: true`).

- [ ] Step 1: tests — "Forecast" switch appears when a right branch is set; on: right pane title "Forecast · <branch>", meaning line exactly "Forecast from docs and tests of <branch>; no code read.", swap button disabled, cards carry `forecast` class and badge "forecast"; selecting a forecast box shows its evidence as `file:line` links (post `git-open-file`); "Forecast with Claude CLI" runs LLM with clock and Cancel; switching off restores the normal compare.
- [ ] Steps 2–5 → commit "Git tab: Forecast view of a branch from its docs and tests".

### Task 8: Evaluation scripts (thesis repo)

**Files (repo `/Users/cuong/Documents/Master Thesis`):** Create `evaluation/forecast/dataset.cjs`, `evaluation/forecast/run.cjs`, `evaluation/forecast/report.cjs`, `evaluation/forecast/README.md`; full clones under `eval-repos-full/` (gitignored); results `evaluation/results/forecast/`.

**Interfaces — Consumes:** Tasks 1–5 modules required from `/Users/cuong/Documents/ChatGPT/MasterThesis-forecast/src`, `modelAt`, `indexModel`, `diffModels`. **Produces:**
- `dataset.cjs` → `cases.json`: `[{ repo, id, merge, base: mergeBase(merge^1, merge^2) , docs, tests, code }]` from CodeBoarding merged PRs (`gh pr list --json number,mergeCommit,files`, window widened per owner fallback) and A3SE merges in `AI_SWE/a3se-ws2627`, `a3se-ui`, `a3se-sl010`; filter = docs+tests+code changed.
- `run.cjs --cases cases.json --runs 3 --engine agy|claude [--limit N]` → per case `results/forecast/<repo>-<id>.json`: base analysed twice (drop + count if different), truth via `trueDelta`, baseline, LLM ×runs (agy: `agy -p <prompt> --model claude-sonnet-5-5-medium --sandbox --print-timeout 5m`), checker drops, scores, tokens, seconds. Resumable (skips cases with a result).
- `report.cjs` → `results/forecast/summary.md`: n (candidates, dropped by reason, non-empty truth), per method × level × boxes/arrows P/R/F1 (LLM mean ± sd over runs), false-alarm rate on empty-truth cases, checker drops by reason, A3SE vs CodeBoarding split, control subset agy vs Claude CLI.

- [ ] Step 1: tests (`evaluation/forecast/*.test.cjs`) on a temp repo with one merge: dataset finds it; run with a fake engine writes a result and is resumable; report renders the table from two fixture results.
- [ ] Steps 2–5 → commit (thesis repo) "Forecast evaluation: dataset, runner, report".
- [ ] Step 6: pilot `--limit 3` with agy; the lead checks one case by hand before the full run.

### Task 9: Full run and thesis evidence

- [ ] Run the full dataset (background), then the control subset with `--engine claude --limit 10`.
- [ ] Apply the owner fallback if fewer than 30 non-empty-truth cases.
- [ ] Add an RQ5 row to `docs/thesis/outline-and-evidence.md` with numbers and paths; list threats from the spec.
- [ ] Neon Medium review of the whole branch; fix verified findings with TDD; report to the owner. No merge without the owner's OK.
