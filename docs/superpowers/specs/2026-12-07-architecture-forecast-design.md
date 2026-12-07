# Architecture forecast (project 4, RQ5) — design

Date: 2026-12-07. Owner decisions: evaluated research question (A), hybrid method (3).
Source of the idea: professor feedback, `Master Thesis/docs/feedback/2026-12-07-professor-and-owner-feedback.md` item 3.

## Intent

Developers and TDD coding agents now define a feature in docs and tests before code. From those alone, on a new feature
branch, the tool predicts how the feature will change the current architecture: which boxes change, which boxes and arrows
appear or disappear. The forecast shows on the map before any code is generated, so a reviewer sees the expected impact
early and an agent spends no tokens on code to learn it.

The thesis claim is measured, not shown: **RQ5. From a branch's docs and tests alone, how accurately can the architecture
change be forecast, and how much does an LLM add over deterministic rules?**

## Goals

1. Two forecasters over the same input: a deterministic **baseline** and an **LLM forecaster** whose output is checked by
   the tool (LLM proposes, tool checks — the thesis's existing pattern).
2. An **evaluation** on real merged branches: forecast from docs + tests, compare with the architecture after the merge,
   report precision / recall per method.
3. A **Forecast view** in the Git tab: the right pane shows the forecast map of a branch, styled as a forecast.

## Non-goals

- Generating code. Mock simulation of data flow (the professor's note) — future work.
- Codex path, Windows, a human study.
- Forecasting below level 1 (files, functions).

## Anti-goals (failure even if it runs)

- A forecast that reads as fact. Every forecast element is marked "forecast" and carries its evidence.
- Forecast elements without a cited docs or tests line. The checker drops them.
- Any leak of the branch's code into the forecaster's input. A leak voids the evaluation.

## Input and output

**Input** (one branch): the base revision's map (fact layer, boxes, arrows, claims, file→box assignment) and the diff
between base and branch head **restricted to docs and test files** (same file classes as the evaluation filter: `docs/`,
`*.md` except changelogs; `*.test.*`, `*.spec.*`, `test(s)/`, `__tests__`). Code files of the branch are never read.

**Output**: a forecast delta in the Git compare vocabulary, at level 0 and level 1:

```
{ boxes:  [{ id | newName, status: added|removed|changed, evidence: [{file, line}] , reason }],
  arrows: [{ from, to, kind, status: added|removed, evidence: [...], reason }] }
```

`id` names an existing box of the base map; `newName` names a box the base map does not have (added only).

**Checker** (deterministic, shared by both forecasters): schema valid; existing ids exist at that level; `removed` and
`changed` only for existing boxes; arrow ends exist in base map or among the forecast's added boxes; every evidence line
exists in a docs or tests file of the branch diff; elements failing a check are dropped and counted.

## Forecasters

**Baseline (rules, no LLM).**
- Test files: paths, imports and referenced modules map to boxes through the base file→box assignment → `changed`.
  An import or path under a folder no box owns → `added` box named after the folder.
- Two boxes referenced in one test file, with no base arrow between them → `added` arrow, kind `call`.
- Docs: run the existing claim extractor (RQ2) on changed docs; `declares_dependency` → arrow, `contains` → box,
  unknown names → `added`.
- Deterministic and repeatable; this is the floor the LLM must beat.

**LLM forecaster.** Headless engine call (same engine selection as the branch summary: Claude CLI), prompt = base map
summary at level 0/1 + docs/tests diff + baseline output as hints, structured output in the schema above, evidence
required. Output goes through the checker. Temperature/seed fixed where the engine allows; each case run 3 times,
report mean and spread.

## Evaluation (RQ5)

**Dataset.** Candidates counted 2026-12-07: 54 merged PRs in `CodeBoarding/CodeBoarding` (of the last 300) and 15 of 44
merges in A3SE (`AI_SWE/a3se-ws2627`) change docs, tests and code together. Outline: 1 of 300 — excluded. Each candidate
needs full history (the current `eval-repos` clones are shallow).

**Ground truth.** Analyse base (merge-base / first parent) and merge result with the extension's normal analysis, then
the Git tab's comparison (`compareRefs`, `tips` semantics) at level 0 and 1 gives the true delta. Candidates whose analysis
fails are dropped and counted. Candidates with an empty true delta stay (they measure false alarms).

**Metrics**, per method, per level, boxes and arrows separately: precision, recall, F1 (micro over cases); false-alarm
rate on empty-truth cases; elements dropped by the checker (LLM only: invented ids, missing evidence); tokens and seconds
per forecast. Report n after filtering; target ≥ 30 cases with a non-empty true delta.

**Threats** (state in thesis): public repos may be in the LLM's training data (A3SE is private — report it separately);
docs/tests in a PR may be written after the code (cannot be ruled out for historical PRs); ground truth inherits the
analyser's errors (RQ1/RQ2 bound them).

## Forecast view (UI)

Git tab: a "Forecast" switch beside the right branch. When on, the right pane shows the base map plus the forecast
delta (dashed borders, "forecast" badge, evidence in the details panel, links to the docs/test line); the meaning line
says "Forecast from docs and tests of <branch>; no code read." Swap is disabled in forecast mode. Baseline shows at once;
the LLM forecast runs on request with the existing consent, clock and Cancel. MCP: a `get_forecast` tool lets the coding
agent read the latest forecast (read-only).

## Constraints

Same stack and rules as the extension: CommonJS, node:test, TDD, fake-DOM tests, no new runtime dependencies. Evaluation
scripts live in the thesis repo `evaluation/forecast/`, results in `evaluation/results/forecast/`.

## Decisions after the builder check (lead's calls, 2026-12-07)

1. **Analyser and noise floor.** Ground truth and base maps use the extension's local static analysis (no LLM; box ids are
   path-based). Per case the base is analysed twice; if the two maps differ the case is dropped and counted (noise floor
   = 0 by construction; RQ1 already shows the fact layer is reproducible).
2. **Matching.** Existing boxes match by id. A forecast `added` box matches a true added box when the folder it names
   contains at least half of the true box's files; otherwise by normalised name equality. One-to-one, greedy by overlap.
3. **`changed`** is scored one-to-one against the Git compare's own box status `changed` at that level (whatever
   `compareRefs` flags, including its known root-config attribution — reported as a threat). `affected` (depends on a
   changed box) is not scored.
4. **Baseline docs part** does not use the RQ2 claim extractor (its predicates are manifest and text checks, not box
   edges). It matches path and module-name mentions in changed docs lines against box paths and names; a mention of an
   unknown path → `added` box. Still deterministic.
5. **Leak boundary** is exactly the file-class filter: everything in test directories (helpers, fixtures, snapshots) is
   test material and allowed; code files outside those classes are never read. Base = the merge commit's first parent (so mainline changes made after the fork are neither input nor truth; changed from merge-base during implementation).
6. **Arrows** match on (from, to); kind is reported, not scored.
7. **Storage.** Forecasts are written to `.architecture-assessment/forecasts/<sha256(base, head, method)>.json` through
   the existing branch-artifact writer; baseline and LLM both stored; `get_forecast` reads only, never computes.
8. **UI data shape.** The forecast converts to the same rows/arrows the two-map Git view already draws (added boxes
   exist only on the right, placed by the union layout); no third renderer.

## Owner decisions (2026-12-07)

- **Evaluation engine:** the LLM forecaster in the evaluation runs on `agy --model gemini-4-neon-medium` (Antigravity
  Gemini quota). Changed during the run: the first choice, `claude-sonnet-5-5-medium` via agy, exhausted Antigravity's
  Claude quota after ~30 calls; its successful runs (~10 cases) are kept as a cross-model control. Claude models via agy
  are used only when the owner asks. The extension itself keeps the normal engine selection.
- **Yield fallback:** if fewer than 30 cases have a non-empty true delta, first widen the dataset (older CodeBoarding PRs
  beyond the last 300; the other local A3SE repos `AI_SWE/a3se-ui`, `AI_SWE/a3se-sl010`), then report the real n as a pilot.
- **Code review:** every implementation step's review and the final branch review run on Antigravity Gemini Neon Medium
  (`agy --model gemini-4-neon-medium --sandbox`, read-only); the lead verifies each finding before fixing.

## Left to the builder

Prompt wording; exact folder→box naming for added boxes; how the dataset script fetches full history (deepen clone or
fresh clone); report table layout.
