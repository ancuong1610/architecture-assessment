# Pro parity: health, iterative updates, deep levels, PNG export, PR diagrams in CI

Date: 2026-12-13. Owner approved the direction in chat ("ok nghe hợp lý"). Builds on branch `feat/native-engine` (native structure engine, `src/engine/`).

## Intent

The owner will not buy CodeBoarding Pro ($9.99/month) but wants Alpha Architecture to have every feature of CodeBoarding Free and Pro, built with our own technology, so the thesis tool loses on no listed feature and the owner can use it daily at no cost.

Source of the feature list: the public pricing page `codeboarding.org/pricing` (read 2026-12-13):
- Free: every repository, metered analyses, diagrams three levels deep, browser + editor + CI (pull request diagrams in CI), export to PNG.
- Pro adds: unmetered analyses, diagrams ten levels deep, faster generation, health monitoring and iterative changes.

Already met by Alpha (no work): every repository, local and unmetered, editor, fast generation (a3se 0.8 s local, about 17 s with AI names).

## Goals

1. **Health**: find long functions, package cycles and likely unused code; score every file, box and the whole map; show it on the map; track it across branches and commits.
2. **Iterative updates**: re-running keeps unchanged files in their boxes (and boxes keep their names, AI names included); only added or changed files are placed again. The map can refresh on save without reshuffling.
3. **Deep levels**: up to 10 levels: repository → boxes → sub-boxes … → file → class / function, with call arrows at each level.
4. **Export PNG** of the level on screen.
5. **Pull request diagrams in CI**: a GitHub Action that comments on each PR with a diagram of the changed boxes and the health delta.

## Non-goals

- A hosted browser app (CodeBoarding's "browser" mode needs a server we would operate). Out of scope.
- Language servers (LSP). Our engine reads code with the TypeScript compiler and Python `ast`; health uses the same facts.
- New languages beyond Python and JS/TS (separate project).
- Metering, accounts, telemetry.

## Anti-goals

- The map must not get noisy: health shows as one small mark per box and one summary line per level; details only on click (owner's standing rule: summary first, details on demand).
- Boxes must not jump around after a small edit.
- No source code leaves the machine for health, iterative updates, PNG or CI beyond what the user's own CI already holds; the CI comment carries names, counts and the diagram, not code.
- No guessed findings shown as facts: "unused" is labelled "possibly unused" with the reason it may be wrong (dynamic calls, reflection, framework hooks).

## Constraints

- Clean-room with respect to CodeBoarding's proprietary extension and webapp: never open or copy them. Their MIT engine (our fork `ancuong1610/CodeBoarding`, `research-nollm`) may be used for ideas and code, with MIT attribution in each derived file. Relevant MIT parts: `health/` (checks `function_size` E1 default 150 lines, `circular_deps` E6 package level, max 50 cycles reported, `.healthignore`, `health_config.json`, per-file risk aggregation, weighted overall score) and `diagram_analysis/incremental_update.py`, `incremental_changes.py`, `infra/repo_utils/change_detector.py`.
- No new runtime dependency for the user: Node (extension host) + the system `python3` already used by the engine. No `uv`, no networkx (cycle detection is written in JS).
- `.codeboarding/analysis.json` stays format v1 (every consumer keeps working). New data goes in `.architecture-assessment/` (`health.json`, `boxes-state.json`).
- Output writes reuse the engine's `writeAtomic` / `ownedDirectory` rules (no symlinked output folders, temp files `wx` 0600).

## Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | Run the MIT Python `health/` and incremental code as-is | Exact parity, but needs `uv`, Python 3.12, networkx, LSP; brings back the dependency the native engine removed | Rejected |
| B | Re-implement in Node on our engine's facts, porting the MIT rules and thresholds with attribution | No new dependency, consistent with the native engine; unused-code detection is weaker than LSP diagnostics | **Chosen** |
| C | B plus LSP diagnostics for unused code | Better unused-import precision; needs language servers per language | Rejected (non-goal) |

For CI images: PNG rendering of our DOM map needs a browser, which a CI runner lacks. GitHub renders **Mermaid** in PR comments natively, so CI posts Mermaid; PNG is for the editor. Chosen.

## Design

### 1. Health (`src/engine/health.cjs`, new)

Checks, run on the engine's facts after clustering:

| ID | Check | Rule | Default |
|---|---|---|---|
| H1 | Long function | function or method longer than the limit (end − start + 1 lines) | 150 lines (MIT E1 default); warning above 150, critical above 300 |
| H2 | Package cycle | cycle in the import graph between packages (a package = a directory holding code); report each cycle as `a → b → a` | max 50 cycles reported (MIT E6) |
| H3 | Possibly unused | a function, method or class with no incoming call or import from any other file, that is not an entry (route, cli, main, decorator, api, export), not a test, not a dunder/magic method, not an override of a base-class method | — |
| H4 | Unused import | an imported name never referenced in the file (Python `ast`; JS/TS via the TypeScript compiler); side-effect imports (`import 'x'`) never count | — |

- Every finding carries file, line, symbol and a one-line reason. H3 says why it may be wrong ("called dynamically?").
- Scores (0–100, higher is healthier), following MIT's idea of per-file aggregation and a weighted overall score: file score from its findings (critical weighs more than warning); box score = file scores weighted by file size; map score = box scores weighted by size. Exact weights are left to the builder, but must be deterministic, documented in the file header, and tested.
- Config: `.healthignore` (glob patterns, one per line, `#` comments) and `.architecture-assessment/health-config.json` (`functionSizeMax`, `functionSizeCritical`, `maxCyclesReported`). Missing files mean defaults. Tests and evidence-only files (already excluded by the engine) are never checked.
- Output: `.architecture-assessment/health.json` `{ version: 1, commit, generatedAt, score, boxes: {id: {score, counts}}, files: {path: {score, findings: [...]}}, cycles: [...] }`, written with the analysis in the same run.
- Map: each box gets a small coloured dot (green ≥ 80, amber 50–79, red < 50) and the level header gets one line "Health 82 · 3 long functions · 1 cycle · 12 possibly unused". Clicking a box lists its findings grouped by check, each linking to file:line. A "Health" toggle in the toolbar hides all marks.
- Monitoring: the Git tab's branch compare and history show the health score of each side and the delta, plus findings new on the head side. Health at a past commit is computed from that commit's facts the same way history frames are built today.
- CLI: `assessment health [dir] [--format markdown|json]` prints the report; `structure` writes `health.json` too.

### 2. Iterative updates (`src/engine/incremental.cjs`, new)

- State file `.architecture-assessment/boxes-state.json`: per file its content hash (existing `sourceHash`) and box id; per box its file set, name, description and naming source (local / ai:*).
- On a run with a state file: unchanged files keep their box. Deleted files leave. Added or changed files are placed into the existing leaf with the strongest call/import weight to them (same weights as `cluster.cjs`); a file with no edges to any box goes to the leaf sharing most of its directory path; a new top-level directory with ≥ 3 code files becomes a new box. Boxes left empty are removed.
- Full re-clustering instead (with a one-line notice "Map rebuilt: many files changed") when more than 25 % of code files were added, changed or deleted, or the state file's engine version differs.
- Names: a box whose file set is unchanged, or overlaps its previous set by Jaccard ≥ 0.8, keeps its previous name and description, including AI names. Other boxes get local names (and AI names only if the user runs AI naming again).
- Editor: when the map tab is visible, a saved file triggers an iterative update after 2 s of quiet; at most one run at a time; a status line says "Updated 3 files · 37 boxes kept". Setting `architectureAssessment.updateOnSave` (default `true`).
- CLI `structure --full` forces a full rebuild.

### 3. Deep levels (up to 10)

- Box nesting already continues while a box holds more than `leafMax` (12) files; add a hard cap of 7 box levels.
- Below a leaf box, two more levels: **files** (each file a box, arrows = calls between them) and inside a file **classes and top-level functions** (arrows = calls). Repository level (1) + up to 7 box levels + file + symbol = 10.
- File and symbol levels are built on demand in the view from data already in `analysis.json` (`file_methods`, edges), not written as extra components, so the v1 file does not grow.
- Each level stays readable: at most 12 boxes shown, the rest grouped as "N more" with a list in the inspector (never "+N" in a box title).
- Verification includes one public repo of 2,000–5,000 code files to show box nesting deeper than 3 and to measure time.

### 4. Export PNG

- Toolbar button "Export PNG": the visible level (boxes, arrows, labels, health dots, current theme) at 2× scale, saved through a VS Code save dialog, default name `<repo>-<level>.png`.
- Rendered inside the webview without a new library (SVG `foreignObject` → canvas, or an equivalent the builder proves works in the VS Code webview); fonts inlined so the image matches the screen.

### 5. Pull request diagrams in CI

- CLI `assessment pr-report [dir] --base <ref> [--head <ref>]` → Markdown: a Mermaid diagram of the boxes touched by the PR plus their direct neighbours (≤ 15 nodes; changed boxes highlighted), a table of changed boxes (files added / changed / removed), health score base → head with new findings (max 10 listed), and a line saying what was not analysed.
- `action.yml` (composite action) in the extension repo: sets up Node, runs `pr-report` against the PR base, and creates or updates one comment marked `<!-- alpha-architecture -->` using the default `GITHUB_TOKEN` (`pull-requests: write`). No other secret, no AI by default.
- A ready-to-copy workflow example in the README.

## Order of work

Health → iterative updates → deep levels → PNG → CI. Each item: tests first, QA on a3se (and click where it applies) in the real VS Code QA profile with screenshots sent to the owner, Neon Medium review, then the next item.

## Verification (definition of done)

- Health on a3se and click: every finding points to a real file:line (spot-check 10 by hand); no finding on test files; scores deterministic across two runs.
- Iterative: edit one file in a3se → only that file's box may change, all other box ids and names identical; delete a folder → its boxes go; 30 % of files changed → full rebuild notice.
- Deep levels: a3se reaches the symbol level from any leaf; the large public repo shows > 3 box levels; time stays within the engine's budgets (a3se ≤ 30 s).
- PNG: exported image opens and matches the screen (screenshot side by side).
- CI: on a test PR in a scratch GitHub repo (owner's OK needed before creating it), the comment appears once, updates on push, and its Mermaid renders on GitHub.
- Full suite and `npm run check` green after each item.

## Builder-check calls (made by Claude, owner may override)

1. **H3/H4 data.** The engine's facts hold file-level imports and symbol calls only. H4 needs imported names and per-file name references: extend the extractor (`polyglot.cjs` Python `ast` inspector and the TS reader) to emit them as health-only facts; they never enter `analysis.json` v1. Budget: a3se total run stays ≤ 30 s and the synthetic 700-file speed test ≤ 20 s. H3 uses calls plus file-level imports of the defining module (a symbol whose module is imported elsewhere by name is not flagged); everything else keeps the "possibly unused" caveat.
2. **Health at past commits.** Computed alongside each history frame / commit analysis and cached with it; the cache key gains a health version. The extra cost per frame is accepted if a3se history stays within today's time +50 %.
3. **Box ids.** Ids are the SHA-1 of the file set (`clusterId`), so they change when membership changes. Iterative updates keep the previous `component_id` for a box matched by Jaccard ≥ 0.8 (stored in `boxes-state.json`); only new boxes get a fresh `clusterId`. Consumers already treat ids as opaque strings.
4. **History frames** keep full analysis (each frame is a separate commit); the iterative path is for the working tree only.
5. **`pr-report`**: base is analysed in full, head is analysed iteratively from base's state, so box ids and names line up; a changed box = a base box whose file set or contents changed, plus boxes new on head.
6. **Depth**: 10 includes the repository level (cap 7 box levels, see §3).
7. **PNG**: if the webview route taints the canvas, the builder may relax the webview CSP only for `img-src data: blob:`, or render on the extension host from a serialised SVG of the level; either must be proved with a real export.
8. **Large repo**: Django at a fixed tag (`5.1`, about 2,800 Python files), cloned into the scratchpad for QA only; network access for a public clone is fine.

## Left to the builder

Score weights; exact H3 exclusion list per framework (FastAPI, React, pytest fixtures); Mermaid layout direction; PNG rendering technique; debounce details beyond the 2 s rule.
