# Pro Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Alpha Architecture CodeBoarding Pro's health monitoring, iterative changes, ten-level diagrams and pull-request diagrams in CI, built on the native engine.

**Architecture:** Health and incremental placement are new pure modules in `src/engine/` that run on the engine's facts and clusters; their results go to `.architecture-assessment/health.json` and `boxes-state.json` while `.codeboarding/analysis.json` stays v1. The webview gets health marks and Archify-style call-flow views for the file and symbol levels. A new CLI `pr-report` writes Markdown with Mermaid, wrapped by a composite GitHub Action.

**Tech Stack:** Node (CommonJS, `node:test`), TypeScript compiler API and Python `ast` (both already used by `src/polyglot.cjs`), VS Code webview (`media/unified-view.js`), GitHub Actions composite action.

**Spec:** `docs/superpowers/specs/2026-12-13-pro-parity-design.md` (commit 56c205f). Read it; it is the authority.

## Global Constraints

- Clean-room: never open or copy CodeBoarding's proprietary extension or webapp. Ideas and code from the MIT engine (fork `ancuong1610/CodeBoarding`, branch `research-nollm`, local copy `/private/tmp/claude-501/s/644148814623/scratchpad/cb-nollm`) may be used; every file that derives from it starts with `// Derived from CodeBoarding (MIT License, Copyright (c) CodeBoarding): <path in their repo>`.
- No new runtime dependency: Node + the system `python3` the engine already uses. No `uv`, no networkx, no npm package added to `dependencies`.
- `.codeboarding/analysis.json` stays format v1 and must still pass `parseAnalysis` (`src/cb-analysis.cjs`). New data only in `.architecture-assessment/health.json` and `.architecture-assessment/boxes-state.json`.
- All writes go through the engine's `writeAtomic` targets with `owned: { root, name: '.architecture-assessment' }` (no symlinked output folders, temp files `wx` mode 0o600).
- No source code is written into `health.json`, `boxes-state.json` or the PR comment: names, paths, line numbers, counts only.
- Health defaults: `functionSizeMax` 150, `functionSizeCritical` 300, `maxCyclesReported` 50. Score bands: green ≥ 80, amber 50–79, red < 50.
- H3 copy always carries its caveat: finding text ends with ` — possibly unused (no static caller found; dynamic calls are not seen)`.
- Iterative thresholds: full rebuild when > 25 % of code files are added, changed or deleted, or the state's `generator` differs from `GENERATOR`; a box keeps its id, name and description when Jaccard(previous files, current files) ≥ 0.8; a new top-level directory with ≥ 3 code files becomes a new box.
- Update on save: setting `architectureAssessment.updateOnSave`, default `true`; runs 2 s after the last save, only while the map tab is visible, one run at a time.
- Depth: at most 7 box levels below the repository; file and symbol levels are built in the view, never written as components. At most 12 nodes per level drawn; the rest listed as "N more" in the inspector, never "+N" in a title.
- PR comment marker: first line `<!-- alpha-architecture -->`; Mermaid diagram ≤ 15 nodes; at most 10 new findings listed.
- Budgets: a3se full run ≤ 30 s, click ≤ 5 s, synthetic 700-file test (`test/engine-run.test.cjs` speed guard) ≤ 20 s.
- User-visible copy in plain English, no internal jargon (no "cluster", "facts", "Jaccard" on screen).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; commit with `git -c user.email="$(git log -1 --format=%ae)"`. Never push.

## Review Focus

1. A repo with no Python installed or a Python file that fails to parse: health must still run for the rest and say which files were skipped (Task 2 test `skips unparsed files and says so`).
2. Framework code that is only called by the framework (FastAPI route handlers, React components used in JSX, pytest fixtures, `__init__`/dunder methods, overrides of base methods): never reported as possibly unused (Task 2 test `framework-called symbols are not flagged`).
3. A file renamed or moved between two runs: iterative update treats it as delete + add without crashing, and the box it lands in is the one it is most connected to (Task 7 test `renamed file is placed by its connections`).
4. Saving many files at once (git checkout, format-on-save of the whole repo): one update run, and the > 25 % rule triggers a full rebuild with the notice (Task 8 test `burst of saves runs once`).
5. A PR whose base commit is not fetched in the CI checkout (shallow clone): `pr-report` fails with a clear message naming `fetch-depth: 0`, never posts a wrong diagram (Task 10 test `missing base commit gives a clear error`).

---

### Task 1: Unused-import facts from the extractor

**Files:**
- Modify: `src/polyglot.cjs` (Python inspector: record loaded names; TS reader: collect identifier uses)
- Modify: `src/engine/facts.cjs` (carry the list through)
- Test: `test/polyglot.test.cjs` (append), `test/engine-facts.test.cjs` (append)

**Interfaces:**
- Produces: `graph.unusedImports: Array<{ file: string, line: number, name: string, module: string }>` from `sourceGraph`; `facts.unusedImports` (same shape) from `collectFacts`.

- [ ] **Step 1: Write the failing tests**

```js
test('python: an imported name never used is reported; used, __all__ and re-export names are not', async () => {
  // fixture files written to a tmp dir:
  // a.py: "import os\nimport sys\nfrom x import y, z\n__all__ = ['z']\nprint(sys.argv)\n"
  const graph = await sourceGraph(dir, {}, {});
  assert.deepEqual(graph.unusedImports.map(u => [u.file, u.name, u.line]), [['a.py', 'os', 1], ['a.py', 'y', 3]]);
});
test('python: __init__.py imports are re-exports and never reported', ...); // pkg/__init__.py: "from .m import f\n" → []
test('ts: unused named, default and namespace imports are reported; type-only uses, JSX uses and side-effect imports are not', async () => {
  // a.tsx: "import React from 'react';\nimport { A, B } from './b';\nimport * as ns from './c';\nimport type { T } from './t';\nimport './side.css';\nexport const X = (p: T) => <A/>;\n"
  assert.deepEqual(graph.unusedImports.map(u => [u.file, u.name]), [['a.tsx', 'B'], ['a.tsx', 'ns']]);
  // React default import with JSX present counts as used (classic runtime).
});
test('facts carry unusedImports only for analysed files', ...); // an ignored file's unused import is absent
```

- [ ] **Step 2: Run** `node --test test/polyglot.test.cjs test/engine-facts.test.cjs` — Expected: the new tests FAIL (`unusedImports` undefined).

- [ ] **Step 3: Implement**
  - Python inspector: add `visit_Name` recording `("names", node, name=node.id)` for `ast.Load` contexts and count attribute roots (already `Name` nodes); names inside `__all__` string lists count as used; every name in `__init__.py` counts as used. Compute unused per file from the existing `imports` records (`alias`, skip `"*"`).
  - TS reader: walk the source once collecting identifier texts that are not the import clause's own declarations (include type references and JSX tag names); compare with `names`/`types` from the import declaration; skip imports without a clause.
  - `collectFacts`: copy `graph.unusedImports` entries whose file is in `facts.files`.

- [ ] **Step 4: Run** the same command — Expected: PASS. Then `npm test` — Expected: all pass.

- [ ] **Step 5: Commit** `Extractor: report unused imports for health`

### Task 2: Health checks, config and scores

**Files:**
- Create: `src/engine/health.cjs` (MIT attribution header: `health/checks/function_size.py`, `health/checks/circular_deps.py`, `health/runner.py`, `health/config.py`)
- Test: `test/engine-health.test.cjs`

**Interfaces:**
- Consumes: `facts` (`files`, `symbols` with `start`/`end`/`kind`/`file`/`owner`/`bases`, `calls`, `imports`, `unusedImports`, `notAnalysed`), `clusters` (`{ id, files, children }`), `entries` (`{ id, kind, file, symbol }`).
- Produces:
  - `readHealthConfig(root: string) → Promise<{ functionSizeMax: number, functionSizeCritical: number, maxCyclesReported: number, ignore: string[] }>` reading `.healthignore` and `.architecture-assessment/health-config.json` (invalid or missing → defaults; out-of-range values clamped: size 50–500, cycles 10–200).
  - `computeHealth(facts, clusters, entries, config) → HealthReport`:
    `{ version: 1, score: number, counts: { long: number, cycles: number, unused: number, imports: number }, boxes: { [clusterId]: { score, counts } }, files: { [path]: { score, findings: Finding[] } }, cycles: string[], skipped: string[] }`
    `Finding = { check: 'H1'|'H2'|'H3'|'H4', severity: 'warning'|'critical', file, line, symbol?, text }`.
  - `HEALTH_VERSION = 1` (exported).

- [ ] **Step 1: Write the failing tests** (synthetic facts like `test/engine-names.test.cjs`'s `synth`):

```js
test('H1: a 151-line function is a warning, a 301-line one critical, 150 lines is fine', ...);
test('H2: package cycle a → b → a is reported once as "a → b → a"; at most maxCyclesReported', ...);
test('H3: a public function with no caller from another file is possibly unused, with the caveat text', ...);
test('framework-called symbols are not flagged', ...); // entries (route/cli/main/decorator/api/export), dunders, methods overriding a base method, React components referenced in JSX of another file (a call fact exists), test files
test('H4: unusedImports become H4 warnings', ...);
test('.healthignore patterns and health-config.json overrides apply; invalid config falls back to defaults', ...);
test('scores: a file with no findings scores 100; critical lowers more than warning; box and map scores are size-weighted; same input gives the same report', ...);
test('skips unparsed files and says so', ...); // facts.notAnalysed entries with reason starting "not analysed" appear in report.skipped
```

- [ ] **Step 2: Run** `node --test test/engine-health.test.cjs` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/engine/health.cjs`. Package for H2 = the directory of a code file; edges from `facts.imports` (file → file) mapped to directories, self-edges dropped; cycles by Johnson's or a DFS over strongly connected components, reported in deterministic order (sorted rotation starting at the smallest name). Score: file score `max(0, 100 − 10·warnings − 25·criticals)`; box and map scores weighted by file line count; document the formula in the file header.
- [ ] **Step 4: Run** the test file, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `Engine: health checks (long functions, package cycles, possibly unused, unused imports) and scores`

### Task 3: Health in every run, `health.json`, CLI

**Files:**
- Modify: `src/engine/index.cjs` (`runNativeEngine` computes and writes health), `bin/assessment.cjs` (new `health` command; `structure` prints the score)
- Test: `test/engine-run.test.cjs` (append), `test/assessment-cli.test.cjs` (append; create if absent)

**Interfaces:**
- Consumes: Task 2 `computeHealth`, `readHealthConfig`, `HEALTH_VERSION`.
- Produces: `runNativeEngine(...)` result gains `health: HealthReport`; file `.architecture-assessment/health.json` = HealthReport plus `commit` (HEAD oid or `null`) and `generatedAt` (ISO); with `outputDir`, `health.json` is written next to `flows.json`. CLI: `assessment health [dir] [--format markdown|json]` (markdown default: score line, counts, top 20 findings `file:line text`).

- [ ] **Step 1: Failing tests:** `runNativeEngine writes health.json beside flows.json and returns it`; `health.json holds no source text` (assert no finding `text` contains a line of the fixture's source); `cli health --format json prints the report`; `cli structure prints "Health <score>"`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** test files + `npm test` — PASS; speed guard still ≤ 20 s.
- [ ] **Step 5: Commit** `Engine: write health.json every run; CLI health command`

### Task 4: Health at a commit (history and compare)

**Files:**
- Modify: `src/cb-at-commit.cjs` (cache `health.json` with the analysis; key includes `HEALTH_VERSION`)
- Test: `test/cb-at-commit.test.cjs` (append)

**Interfaces:**
- Produces: `healthAt(root: string, commit: string, options) → Promise<HealthReport>` exported from `src/cb-at-commit.cjs`; cached at `<cache>/<key>.health.json` where `key = sha256([commit, GENERATOR, HEALTH_VERSION])`.

- [ ] **Step 1: Failing tests:** `healthAt returns the report of that commit, not the working tree`; `a second call reuses the cache (runner called once)`; `a changed HEALTH_VERSION does not reuse an older cache`.
- [ ] **Steps 2–4:** run, implement (the native runner already writes into `outputDir`; read `health.json` from there), run + `npm test`.
- [ ] **Step 5: Commit** `History: health per commit, cached with the analysis`

### Task 5: Health on the map

**Files:**
- Modify: `src/unified-tab.cjs` (read `health.json`, send `health` with the `unified` message; for comparisons send base and head reports), `media/unified-view.js` (box dot, level summary line, inspector findings, toolbar "Health" toggle), `media/unified.css`
- Test: `test/unified-view.test.cjs` (append), `test/unified-tab.test.cjs` (append)

**Interfaces:**
- Consumes: `health.json` (Task 3), `healthAt` (Task 4).
- Produces: message field `health: { score, counts, boxes: {id: {score, counts}}, files: {...} } | null`.

Exact copy: level line `Health <score> · <n> long functions · <n> package cycles · <n> possibly unused · <n> unused imports` (omit zero parts; all zero → `Health <score> · no issues found`). Inspector section heading `Health`, findings grouped by check with headings `Long functions`, `Package cycles`, `Possibly unused`, `Unused imports`; each row a link `file:line` that opens the source. Toggle button label `Health`, `aria-pressed`, state remembered in webview state. Dot colours from the score bands; dot has `title="Health <score>"` and is not the only signal (the inspector carries text).

- [ ] **Step 1: Failing tests:** dot class per band (`unified-health-good|warn|bad`) for scores 80/79/49; level line copy including the all-zero case; toggle hides dots and line; inspector lists findings grouped and opens `file:line`; missing `health.json` → no dots, no line, no error.
- [ ] **Steps 2–4:** run, implement, run + `npm test` + `npm run check`.
- [ ] **Step 5: Commit** `Map: health dots, level summary, findings in the inspector`

### Task 6: Health monitoring in the Git compare

**Files:**
- Modify: `src/unified-tab.cjs` (comparison: `healthAt` for base and head), `media/unified-view.js` (comparison header line and inspector delta)
- Test: `test/unified-tab.test.cjs`, `test/unified-view.test.cjs` (append)

Exact copy: comparison header `Health <base> → <head> (<+n|−n|no change>)`; inspector section `New on <head label>` listing findings present on head and absent on base (match by check + file + symbol, else check + file + line), max 10, then `and N more`.

- [ ] **Steps 1–4** as above with tests `compare shows base → head score and sign`, `new findings are only those absent on base`, `working-tree head uses the live health.json`.
- [ ] **Step 5: Commit** `Git compare: health score delta and new findings`

### Task 7: Iterative updates in the engine

**Files:**
- Create: `src/engine/incremental.cjs` (MIT attribution header: `diagram_analysis/incremental_update.py`, `infra/repo_utils/change_detector.py`)
- Modify: `src/engine/cluster.cjs` (export `buildWeights`), `src/engine/index.cjs` (read/write `boxes-state.json`; option `full`), `bin/assessment.cjs` (`structure --full`)
- Test: `test/engine-incremental.test.cjs`

**Interfaces:**
- Consumes: `clusterFiles`, `buildWeights(facts, reach, fileSet) → Map<file, Map<file, weight>>`, `sourceHash` (`src/unified-evidence.cjs`), `nameClusters`.
- Produces:
  - `boxes-state.json`: `{ version: 1, generator, files: { [path]: { hash, box } }, boxes: { [id]: { files: string[], parent: string|null, name, description, naming } } }`.
  - `placeIncrementally(facts, reach, previousState, { codeFiles }) → { clusters, kept: Map<newId, previousId>, rebuilt: boolean, reason?: string, changed: { added: string[], changed: string[], deleted: string[] } }`.
  - `runNativeEngine(root, { full?: boolean, ... })`: result gains `update: { rebuilt, reason, added, changed, deleted, kept }`.

Algorithm (not determined by the tests alone): unchanged files stay in their previous leaf; deleted files leave; each added/changed file goes to the leaf with the highest summed weight to it, ties → leaf sharing the longest directory prefix, then larger leaf, then path order; a file with zero weight goes to the leaf sharing the longest directory prefix; files of a new top-level directory with ≥ 3 code files form a new top-level box (named by `nameClusters`); empty leaves and parents left with one child are pruned as in `foldEmptyLeaves`. A box keeps its previous id, name, description and naming source when Jaccard ≥ 0.8; otherwise new `clusterId` and local name.

- [ ] **Step 1: Failing tests:** `editing one file keeps every other box id and name (AI names too)`; `deleted folder removes its boxes`; `added file joins the box it calls most`; `renamed file is placed by its connections`; `new top-level folder with 3 code files becomes a new box`; `more than 25 % changed rebuilds with reason "many files changed"`; `generator change rebuilds with reason "engine updated"`; `--full ignores the state`; `analysis.json still passes parseAnalysis`.
- [ ] **Steps 2–4:** run, implement, run + `npm test`; speed guard ≤ 20 s.
- [ ] **Step 5: Commit** `Engine: iterative updates keep boxes and names stable`

### Task 8: Update on save

**Files:**
- Modify: `package.json` (setting `architectureAssessment.updateOnSave`, boolean, default `true`, description "Refresh the Architecture map after you save a file."), `src/unified-tab.cjs` (`sourceChanged` schedules the update), `media/unified-view.js` (status line)
- Test: `test/unified-tab.test.cjs` (append; fake timers)

Exact copy: status line `Updated <n> files · <m> boxes kept` or `Map rebuilt: many files changed` or `Map rebuilt: engine updated`; it fades after 6 s.

- [ ] **Step 1: Failing tests:** `save runs one update 2 s after the last save`; `burst of saves runs once`; `no update while the tab is hidden or the setting is off`; `a save during a run queues exactly one follow-up run`; `comparison view never auto-updates`.
- [ ] **Steps 2–4**, then **Step 5: Commit** `Map: refresh on save without reshuffling`

### Task 9: Deep levels with call-flow views

**Files:**
- Modify: `src/engine/cluster.cjs` (box depth cap 7), `src/unified-model.cjs` (pure function building a flow level), `media/unified-view.js` (render flow levels; "N more" list)
- Test: `test/engine-cluster.test.cjs`, `test/unified-model.test.cjs`, `test/unified-view.test.cjs` (append)

**Interfaces:**
- Produces: `flowLevel(analysis, flows, { boxId?: string, file?: string }) → { nodes: Array<{ id, title, kind: 'file'|'symbol'|'stub', file, line, step?: number }>, edges: Array<{ from, to, label, back?: boolean }>, unreached: Array<{ id, title, file, line }>, more: number }` exported from `src/unified-model.cjs`.

Rules: `boxId` → file level (nodes = files of that leaf); `file` → symbol level (classes and top-level functions; methods fold into their class). Start nodes = entries from `flows.json` inside the scope, else the 3 most-called nodes. Layout order = breadth-first call order from the starts; `step` numbers in that order; a call to a node outside the scope becomes one `stub` node per target box titled with that box's name; an edge to an already-placed earlier node is `back: true`; nodes not reached are `unreached`; at most 12 drawn nodes (stubs count), the rest counted in `more` and listed in the inspector as `N more`. Edge `label` = called symbol name (`name +k more` when several). View: left-to-right columns by step depth, numbered badges, stub nodes dashed; leaf boxes get a `+` to open the file level, files a `+` to open the symbol level; breadcrumb continues through them.

- [ ] **Step 1: Failing tests:** `box nesting never exceeds 7 levels` (synthetic 3,000-file tree); `file level of a leaf starts at its entries and numbers steps in call order`; `calls leaving the leaf end in one stub per target box`; `cycles draw a back edge once`; `unreachable nodes are listed, not drawn`; `more than 12 nodes → 12 drawn and "N more"`; view: `leaf + opens the file flow, file + opens the symbol flow, breadcrumb goes back`.
- [ ] **Steps 2–4**, plus `npm run check`. **Step 5: Commit** `Map: ten levels, file and symbol levels as call flows`

### Task 10: `pr-report` CLI

**Files:**
- Create: `src/pr-report.cjs`
- Modify: `bin/assessment.cjs` (`pr-report [dir] --base <ref> [--head <ref>] [--output <file>]`)
- Test: `test/pr-report.test.cjs` (git fixture repo built in tmp)

**Interfaces:**
- Consumes: `analysisAt`, `healthAt` (Task 4), `placeIncrementally` (Task 7) — head is placed from base's state so ids line up.
- Produces: `prReport(root, { base, head = 'HEAD' }) → Promise<string>` (Markdown).

Markdown layout (exact headings): first line `<!-- alpha-architecture -->`; `## Architecture changes`; Mermaid block (`flowchart LR`, changed boxes styled `classDef changed stroke-width:3px`, neighbours plain, ≤ 15 nodes, node ids `b1…bn`, titles escaped for Mermaid); table `| Box | Added | Changed | Removed |`; `## Health` line `Health <base> → <head> (<delta>)` and up to 10 new findings `- file:line text`; footer `Not analysed: <n> files (<top reasons>)`.

- [ ] **Step 1: Failing tests:** `report marks exactly the boxes whose files changed`; `Mermaid has at most 15 nodes and valid ids`; `titles with quotes, brackets and pipes are escaped`; `health delta and new findings`; `missing base commit gives a clear error` (message contains `fetch-depth: 0`); `no source text in the report`.
- [ ] **Steps 2–4**, **Step 5: Commit** `CLI: pr-report with Mermaid diagram and health delta`

### Task 11: GitHub Action

**Files:**
- Create: `action.yml` (composite), `docs/ci.md` (copyable workflow)
- Modify: `README.md` (link to `docs/ci.md`), `.vscodeignore` (exclude `action.yml`, `docs/ci.md`)
- Test: `test/action.test.cjs` (parse `action.yml` with a minimal YAML reader already in the repo or string checks)

Action: inputs `base` (default `${{ github.event.pull_request.base.sha }}`), `node-version` (default `20`); steps: `actions/setup-node@v4`, `npm ci --omit=dev` in the action path, run `node <action path>/bin/assessment.cjs pr-report "$GITHUB_WORKSPACE" --base "$BASE" --output report.md`, then post or update the one comment containing `<!-- alpha-architecture -->` with `gh api` using `GITHUB_TOKEN`. Workflow example needs `permissions: pull-requests: write, contents: read` and `actions/checkout@v4` with `fetch-depth: 0`.

- [ ] **Step 1: Failing tests:** `action.yml declares the inputs and uses only GITHUB_TOKEN`; `docs/ci.md workflow has fetch-depth 0 and pull-requests write`; `vsix excludes action files` (`npx @vscode/vsce ls` or the repo's existing packaging test).
- [ ] **Steps 2–4**, **Step 5: Commit** `CI: GitHub Action posting the architecture PR comment`

### Task 12: QA (controller)

- [ ] a3se and click (fresh copies in the scratchpad): health — spot-check 10 findings by hand against the source; no finding in test files; two runs give identical `health.json` apart from `generatedAt`. Timings within budgets.
- [ ] Iterative: edit one a3se file → all other box ids and names identical; delete `tools/` → its box gone; touch 30 % of files → `Map rebuilt: many files changed`.
- [ ] Deep levels: Django `5.1` (`git clone --depth 1 --branch 5.1 https://github.com/django/django`) into the scratchpad: > 3 box levels, time recorded; a3se: leaf → file flow → symbol flow screenshots.
- [ ] Real VS Code QA profile: screenshots of health dots + inspector, compare header delta, save-triggered update status line, file and symbol flows. Send to the owner.
- [ ] CI: only with the owner's OK — a private scratch GitHub repo with a3se, workflow from `docs/ci.md`, one PR: comment appears once, updates on push, Mermaid renders.
- [ ] Evidence folder `evaluation/codeboarding-twin/2026-12-13-pro-parity/` in the thesis repo with `notes.md`, screenshots, JSON outputs.
