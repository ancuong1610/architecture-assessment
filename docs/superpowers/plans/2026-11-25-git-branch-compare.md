# Git Tab: Branch Compare, Implementation Plan

> **For agentic workers:** execution is by Codex work orders (`codex exec -p deep -s workspace-write`), one task per
> order, reviewed by Claude before the next one starts. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a **Git** tab that lists every branch against a target and opens a semantic, evidence-backed comparison of a
branch with its target (or with another branch) on the architecture map. The view opens at the layer where the
evidence lives.

**Architecture:** for a commit, materialise its tree (no checkout) → `collectSystemFacts` + `buildSkeleton` →
`modelAt`, cached per commit → `diffModels(base, head, changedFiles)`, a pure function → Git view and the MCP tool
`compare_branches`. The branch overview uses git plumbing and the target's model only. The AI summary is optional and
constrained to the computed diff.

**Tech stack:** Node CommonJS, `node:test`, git ≥ 2.38 for `merge-tree --write-tree` (this machine has 2.50.1), the
existing view code in `media/architecture-view.js`, and `runEngine` in `src/extract.cjs`.

**Spec:** `docs/superpowers/specs/2026-11-25-git-branch-compare-design.md` (approved 2026-11-25).

## Decisions taken (spec defaults, the spec was approved as is)

- Target: `origin/HEAD`, falling back to `main`, then `master`.
- Overview: local and fetched remote branches, deduplicated when a local branch tracks the remote one.
- History panel and the dead Change Review code are removed later, in a separate change. They are not part of this plan.
- AI summary is in v1, off until the user clicks it.

## Global constraints

- **Read-only Git.** Allowed: `for-each-ref`, `rev-parse`, `rev-list`, `merge-base`, `ls-tree`, `cat-file`,
  `diff --name-status -M`, `log`, and `merge-tree --write-tree`, which writes objects only and never touches the worktree,
  the index or refs. `git fetch` runs only on the user's **Fetch** click. No checkout, merge, rebase, push or reset.
- Every git call uses `GIT_OPTIONS` from `src/architecture-history.cjs` (no grafts, no replace refs, no lazy fetch, no
  prompts) and the existing limits: 100k files, 64 MiB, a timeout.
- Revisions are full commit ids after `rev-parse --verify <ref>^{commit}`. Ref names from the UI are checked against
  `for-each-ref` output, never passed raw.
- No mark without a basis (spec, "Claim strength"). "affected" needs a head-side edge with evidence; tests-only changes
  are never "behaviour changed".
- Cache under `.architecture-assessment/git/`, added to the `src/repository-hygiene.cjs` ignore list. At most 50
  commits, evicting the least recently used.
- No new npm dependency.
- `npm run check && npm test` pass after every task. New modules are added to the `check` script.

## Review focus

1. Branch with a renamed folder: one box marked "moved", not a removal plus an addition (Task 2).
2. Tests-only branch: labelled "tests only", no amber "changed behaviour" wording (Task 2).
3. "affected" never appears without an evidenced head edge into a changed box (Task 2, adversarial test).
4. Layer rule: a runtime delta opens Level 0; an app-internal change opens inside that app (Task 2).
5. A ref name with shell or option characters (`--upload-pack=x`, `a;b`) is rejected (Task 3).
6. An AI summary sentence citing a box id that is not in the diff is dropped (Task 6).

---

### Task 0: Fixtures first (before any code)

**Files:** create `test/fixtures/git-compare.cjs`, a helper that builds a temporary git repository with `main` and four
branches. It reuses the mini monorepo layout from `test/system-facts.test.cjs`.

- (a) `feat/route`: adds a FastAPI route and a Neo4j query in the backend → expected: opens Level 0, one added HTTP
  flow and one added DB flow, both with evidence.
- (b) `feat/customer-ui`: changes only files inside `frontend/apps/customer` → expected: opens inside that app, no Level-0
  flow change.
- (c) `test/only`: changes only test files → expected: "tests only".
- (d) `chore/move`: renames a folder → expected: one moved box.

The expected results are written as data in the helper, so Tasks 2 and 7 assert against the same table.

### Task 1: Model at a commit

**Files:** modify `src/snapshot.cjs`; create `src/model-at.cjs` and `test/model-at.test.cjs`.

- [ ] Extract `materializeTree(root, commit, gitOptions, fn)` from `historicalGraph`. It keeps the same validation and
  limits, calls `fn(tempDir, { top, prefix })` before cleanup, and always removes the temp directory.
  `historicalGraph` becomes a thin caller of it. Its existing tests stay green unchanged.
- [ ] `modelAt(root, commit, { cache = true })`: materialise → `sourceGraph` → `collectSystemFacts(temp, graph)` →
  `buildSkeleton`. Box ids and evidence paths are relative to the repository, never the temp directory (test).
- [ ] Borrow `title`/`role` from the workspace `model.json` for boxes with the same id, and set
  `describedBy: 'current-map'`.
- [ ] Cache in `.architecture-assessment/git/<commit>.json` with LRU eviction at 50 entries. A second call does no
  materialisation (test with a spy).

**Accept:** `modelAt` on fixture `main` equals `buildSkeleton` run on a checkout of the same commit, apart from the
borrowed descriptions.

### Task 2: Semantic diff and layer rule

**Files:** create `src/model-diff.cjs`, `test/model-diff.test.cjs`.

- [ ] `diffModels(base, head, changedFiles)` with the `BoxChange`, `FlowChange` and `Summary` shapes from the spec.
  `changedFiles` comes from `git diff --name-status -M -z`.
- [ ] Statuses: changed (rolled up to ancestors), added, removed, moved (via rename pairs), affected (depth 1, evidenced
  head edge only), unchanged.
- [ ] Classify each file as test, docs, config or code. Reuse the `testFile` regex from `src/system-facts.cjs` by
  exporting it, rather than copying it.
- [ ] Flows are matched on `(from, to, kind)` and marked added, removed or relabelled, with evidence from both sides.
- [ ] `notAnalysed` lists files in languages without an analyser. They are never mapped to flows.
- [ ] `openAt` implements layer rules 1–2 from the spec.
- [ ] Tests: fixtures (a)–(d) plus the adversarial cases from Review focus 1–4.

### Task 3: Branch overview (backend)

**Files:** create `src/branch-overview.cjs`, `test/branch-overview.test.cjs`.

- [ ] `resolveTarget(root)`: `origin/HEAD` → `main` → `master`, otherwise an error with a clear message.
- [ ] `branchOverview(root, { target })`: start from `historyRefs` and deduplicate tracked pairs. Per branch:
  ahead/behind (`rev-list --left-right --count`), authors and last commit date (`log --format`), files
  (`diff --name-only` three-dot), boxes touched (files mapped to Level 0/1 boxes of the target's model), and a conflict
  check (`merge-tree --write-tree --name-only`; exit code 1 means conflicts, and the file list is parsed; with git older
  than 2.38 the value is `unknown`).
- [ ] Overlap: two branches touch files under the same Level-1 box. The result carries `heuristic: true`.
- [ ] PR link: only when `gh` is on PATH and signed in, through `gh pr list --json headRefName,url,number`. Otherwise the
  value is omitted, with no error.
- [ ] Concurrency of 4. 15 branches finish in ≤ 10 s on the A3SE clone (measured in Task 7).
- [ ] Tests: the fixture repository, a branch with a real conflict, refs with hostile names rejected, a missing target.

### Task 4: Git tab (UI)

**Files:** create `media/git-view.js` and `media/git.css`; modify `media/map.js` (tabs), `src/extension.cjs` (message
wiring) and `media/architecture-view.js` (export the renderer with an overlay option).

- [ ] Add a tab `['git', 'Git']` after Architecture.
- [ ] Overview table with the spec's columns, sortable, with the filters mine (from `git config user.email`), others and
  stale (> 14 days). **Fetch** asks for confirmation, then runs `git fetch --prune` and refreshes.
- [ ] Compare view: a header with the base commit, counts, a **2-dot** toggle, **Show at Level 0** and **Fit**. The
  architecture renderer is reused with an overlay: classes `chg-added`, `chg-removed`, `chg-changed`, `chg-affected`
  (dashed) and `chg-unanalysed` (hatched). Meaning is carried by shape and dash as well as colour, in both themes.
- [ ] Branch vs branch: pick two branches. The base is their merge-base.
- [ ] Side panel: status, files with **Open diff** (`vscode.diff` on `git:`-style documents, reusing the
  `historyDocument` approach in `src/history-view.cjs`), behaviours and facts with `file:line`, and the commits that
  touched the box.
- [ ] A **Map / Files** toggle.
- [ ] Navigation (double-click, Back/Forward, breadcrumb, keys) is the existing behaviour, untouched.
- [ ] Tests: message validation in the extension host (only known refs are accepted) and the overlay class mapping as a
  pure function.

### Task 5: Agent tool

**Files:** modify `src/mcp.cjs` and `test/mcp.test.cjs`.

- [ ] `compare_branches({target?, branch, mode?, level?, id?})` returns the `BoxChange` and `FlowChange` lists, `openAt`
  and the claim strength for each item. Its output is capped like the other tools.
- [ ] `focus_view` accepts `view: 'git'` and box ids from a comparison.

### Task 6: AI summary

**Files:** create `src/branch-summary.cjs` and `test/branch-summary.test.cjs`; modify `src/mcp.cjs` and
`media/git-view.js`.

- [ ] Default path: the user's agent CLI through `runEngine` (`claimsEngine`: `claude` → `claude -p`, `codex` →
  `codex exec`), with a consent dialog first. The input is the semantic diff, commit messages and changed test names.
  Code is sent only when the user ticks "include code excerpts".
- [ ] Validation, shared by every path: at most 5 sentences, every `refs[]` entry exists in the diff, invalid sentences
  are dropped, and each sentence is marked ✦ AI.
- [ ] Optional path, Codex only: `chatgpt.addToThread` with the request. A new MCP tool `post_branch_summary` stores the
  result. The tab shows "waiting for agent" and times out after 5 minutes.
- [ ] When neither path is available, the button is disabled with a note.
- [ ] Tests: validation drops unknown refs, consent declined sends nothing, and the timeout.

### Task 7: Acceptance on A3SE (Columbus)

- [ ] Build fixture branches (a)–(d) in a clone of A3SE (`eval-repos/a3se-test` copied to a scratch clone). Record the
  results against the expected table in `evaluation/` of the thesis repository.
- [ ] Measure: the overview for 15 branches ≤ 10 s; an uncached compare ≤ 2× the deterministic map build; a cached
  compare ≤ 1 s.
- [ ] Visual check in the Extension Development Host, in both themes.
- [ ] Gate: Daddy's manual test on a real multi-branch repository, rated ≥ 8/10.
