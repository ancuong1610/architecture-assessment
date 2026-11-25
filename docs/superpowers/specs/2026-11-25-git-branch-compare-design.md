# Git tab: branch status and visual change comparison, design

Status: draft for approval (2026-11-25). This is project 2 of 2. Project 1 is the semantic architecture map
(`2026-11-23-semantic-architecture-map-design.md`).

## Intent

The Git tab is a tool for developers and project managers. It shows where a project stands when several developers work
on several branches at once.

When someone compares a branch with `main` or with another branch, they see more than lines of code. They see the
change on the same architecture map they already know:
- what the feature adds or changes, for example "a new route `POST /api/bookings` from the FastAPI backend to Neo4j";
- what else in the system it touches.

Each change is shown at the layer where the evidence actually lives, so the view never claims more than the code shows.
The goal is to review the branch and understand the product and the project's progress. Finding bugs is not the goal.

Owner's words (Q3, 2026-11-25): "thay vì khi mở so sánh change của 1 branch vs main hay branch khác thì ta k chỉ nhìn thấy
mỗi code mà còn có option nhìn 1 cách visual hơn … tuỳ TH thì ta display layer tương ứng để k overclaim".

## Goals

1. **Branch overview.** Lists every local branch and every fetched remote branch against a target, `main` by default.
   For each branch it shows:
   - commits ahead and behind;
   - the authors;
   - the date of the last commit;
   - the number of files changed;
   - the top-level boxes the branch touches (Level 0/1 chips);
   - whether it overlaps with other branches.
2. **Compare view.** Picking a branch, or two branches, opens the Architecture map with a change overlay. A box is marked
   added, removed, changed, or possibly affected. Flows that are new or gone are drawn on the map, and each one carries
   its `file:line` evidence.
3. **Right layer, no overclaim.** The view opens at the highest level where the change is visible with evidence. Each
   mark states how strong its claim is (see "Claim strength").
4. **Drill-down down to code.** Navigation works as in the Architecture tab: double-click, Back/Forward, breadcrumb and
   Fit. At the leaf level, **Open diff** opens VS Code's diff for each file.
5. **The same model for the agent.** The MCP tool `compare_branches` returns the same semantic diff, so the developer
   and the agent discuss the same boxes.

## Non-goals

- Predicting bugs and judging code quality. Running tests on a branch.
- Merging, rebasing, pushing or fetching on its own. A **Fetch** button runs `git fetch` only when the user clicks it.
- Reviewing commits one by one. The existing History panel already does this, and it stays until this tab is accepted.
- GitHub review workflow. The PR dashboard stays as it is. The overview only links a branch to its open PR when `gh` is
  available.

## Anti-goals

- Saying "breaks", "impacts" or "affects" without an edge in code. Without such evidence the most the view may say is
  "depends on changed code".
- Saying "behaviour changed" when only tests, docs or config changed. Those changes get their own labels.
- An AI description presented as fact.

## Approaches

1. **Extend the legacy slice review** (`slice-review.cjs` on the old component graph). It is cheap and already has
   tests. But it rests on the file and component graph that was rated 4/10, and it has no runtime flows. Rejected.
2. **Build the deterministic semantic skeleton at both commits and diff the two models.** *Recommended.* Both sides
   come from the facts pipeline of project 1 (`collectSystemFacts` + `buildSkeleton`). The diff is computed, not
   generated. Every mark is backed by a fact or an edge, with its evidence.
3. **An LLM reads `git diff` and describes the feature.** It reads well but is ungrounded, can invent effects and varies
   between runs. Rejected as the basis. It is kept as an optional summary, constrained to the computed diff (see "AI
   summary").

## Design

### Revisions

- The comparison base is `merge-base(target, branch)` by default, which is three-dot semantics, as in a GitHub PR. It
  shows what the branch adds, not what `main` gained in the meantime. A toggle switches to two-dot (tip against tip).
- Revisions are full commit ids. Every git call reuses the safety options of `architecture-history.cjs` (no grafts, no
  replace refs, no lazy fetch, no prompts), and the limits of `historicalGraph` apply: 100k files, 64 MiB, a timeout.

### Historical model (new `src/model-at.cjs`)

- `modelAt(root, commit)` materialises the tree the way `historicalGraph` does (`ls-tree` + `cat-file --batch` into a
  temporary directory, never a checkout). It then runs `collectSystemFacts` and `buildSkeleton` on that tree. There is no
  LLM in this step.
- To make this possible, `collectSystemFacts` and `buildSystemModel` get an input root that may differ from the workspace
  root, together with a cache switch. This is the only change to project 1 code.
- Titles and roles: boxes that also exist in the workspace's `model.json` borrow its title and role. These are marked
  "description from the current map". A new box gets a title from its name and no role.
- Cache: `.architecture-assessment/git/<commit>.json` (facts + skeleton). A commit never changes, so the cache is never
  invalidated. It holds at most 50 commits, and the least recently used one is removed first.

### Semantic diff (new `src/model-diff.cjs`, pure function)

`diffModels(base, head, changedFiles)` returns:

```
BoxChange  { id, level, status: added|removed|changed|affected|unchanged,
             files[{path, status, add, del}], kinds: [code|tests|docs|config],
             behaviours: {added[], removed[]}, facts: {added[], removed[]} }   // facts: routes, db, llm, queue, compose
FlowChange { from, to, kind, label, status: added|removed|relabelled, evidence: {base[], head[]} }
Summary    { openAt: box id, counts, notAnalysed[paths], truncated }
```

- **changed:** a file under the box differs. This comes straight from `git diff --name-status -M base head`, so it is a
  fact. The status rolls up to every ancestor box.
- **added / removed:** the box id exists on one side only. Renames are paired through git's rename detection, so a moved
  folder shows as one box with a "moved" label, not as a removal plus an addition.
- **Flows:** edges are matched on `(from, to, kind)`. An edge is added, removed or relabelled, and both sides keep their
  evidence.
- **affected:** a box that is unchanged itself but has a head-side edge into a changed box. Only depth 1 counts, and only
  edges with evidence.
- **kinds:** each changed file is classified as test (it is matched by the test mapping), docs (Markdown or a doc folder),
  config (manifest, compose, CI, dot-folder) or code. A box whose only changes are tests is labelled "tests only", not
  "behaviour changed".
- **notAnalysed:** files in languages without an analyser. They appear as "changed, not analysed" on their folder box and
  are never mapped to flows.

### Claim strength (what the UI may say)

| Mark | Meaning shown to the user | Basis |
|---|---|---|
| Solid green / red flow | "New flow" / "Flow removed", with `file:line` on both sides | edge in the deterministic model |
| Filled amber box | "Changed: 4 files (3 code, 1 test)" | git diff |
| Green / red box | "Added" / "Removed" | box id on one side only |
| Dashed outline | "Depends on changed code (1 edge)", never "broken" | head edge into a changed box |
| Grey hatched | "Changed, not analysed" | file without an analyser |
| ✦ AI | AI summary sentence, opt-in only | LLM, constrained to the diff |

### Layer rule (where the view opens)

1. Any runtime delta, meaning an added or removed Level-0 element or a flow change at Level 0, opens Level 0.
2. Otherwise the view opens at the deepest box that contains all changed files (their lowest common ancestor), shown one
   level above its children. The parent of the most-changed box is the fallback when the result would be the root with
   only one child changed.
3. The breadcrumb always shows the path. A **"Show at Level 0"** button rolls everything up, so a manager can see the
   whole system first.

### Overlap and conflicts (overview)

- **Overlap** (a heuristic, labelled as one): two branches change files under the same Level-1 box.
- **Conflict** (a fact): `git merge-tree --write-tree <target> <branch>` (git ≥ 2.38) runs in memory and touches neither
  the worktree nor the index. It reports real textual conflicts against the target and the files involved. With an older
  git the column shows "unknown".
- The overview needs no historical model. It maps changed files to boxes through the target's model, and each branch
  costs `git rev-list --count` + `git diff --name-only` + `merge-tree`.

### UI

- A new **Git** tab in the main panel, next to Project, Architecture and Ask Codex.
- **Overview table**, one row per branch. Columns: Branch · Author(s) · Last commit · Ahead/Behind · Files ·
  Boxes touched · Overlap · Conflict · PR. Each column can be sorted. Filters: mine / others / stale (> 14 days).
- Clicking a row opens the **compare view**:

  ```
  [main ◂ feat/booking-api]  base: merge-base 3f2a1c  ·  12 files · 2 flows added · 1 box added   [2-dot] [Level 0] [Fit]
  Level 0 › FastAPI backend
  ┌──────────────┐  POST /api/bookings (new) ┌─────────────────┐  Cypher MERGE (new)   ┌───────┐
  │ Customer app │ ════════════════════════▶ │ FastAPI backend │ ═════════════════════▶ │ Neo4j │
  └──────────────┘                           └─────────────────┘                        └───────┘
     dashed: depends on changed code            amber: changed 9 files (7 code, 2 test)
  ```

- **Side panel** for the selected box:
  - its status and files, each with an **Open diff** button;
  - behaviours added or removed (test names);
  - facts added or removed, each with `file:line`;
  - the commits that touched the box.
- A **Map / Files** toggle switches to a plain file list grouped by box.
- **Branch vs branch:** pick two branches. Base is their merge-base and head is the second branch.

### AI summary (optional, behind consent)

- A **"Summarise this branch"** button. The input is the semantic diff, commit messages and changed test names. Code is
  not sent unless the user ticks "include code excerpts".
- The output has at most 5 sentences, and each must cite box ids or flows taken from the diff. A sentence whose
  reference is not in the diff is dropped. Every sentence carries a ✦ AI mark.
- **Which model (owner, 2026-11-25): the model and subscription of the coding agent the user already uses.** It does not
  have to be the same session. The extension holds no model and no key of its own. The summary is produced in this order:
  1. **Default: the CLI of the user's agent.** That is `claude -p` or `codex exec`, detected or taken from the
     `claimsEngine` setting. It runs with the CLI's default model and the user's own login, through the existing runner
     in `src/extract.cjs`, and asks for consent before anything is sent.
  2. **Optional, Codex only:** push the request into the open Codex thread with `chatgpt.addToThread`, which
     `src/harness-bridge.cjs` already uses. The user presses send themselves. The agent calls `compare_branches` and
     returns the summary through a new MCP tool `post_branch_summary({branch, base, sentences[{text, refs[]}]})`. The tab
     shows "waiting for agent" and times out after 5 minutes. There is no equivalent path into Claude Code today.
  3. **Neither is available:** the button is disabled, with a note on how to install or log in to a CLI.
  - Validation is the same on every path: refs are checked against the diff, there are at most 5 sentences, and each
    carries the ✦ AI mark. MCP sampling is not relied on, because it is unverified whether Claude Code or Codex support
    it.

### Agent tool

- `compare_branches({target?, branch, mode?: "three-dot"|"two-dot", level?, id?})` returns the `BoxChange` and
  `FlowChange` lists, plus `openAt` and the claim strength of each item. `focus_view` accepts the Git tab and box ids.

## Success criteria

- **Fixture branches on A3SE (Columbus), written before the build, with expected results:**
  - (a) a branch that adds a backend route and a Neo4j query opens at Level 0, with both new flows and their evidence;
  - (b) a branch that changes only `frontend/apps/customer` internals opens inside that box, and Level 0 shows no flow
    change;
  - (c) a branch that only touches tests is labelled "tests only";
  - (d) a branch that renames a folder shows one moved box.
- **No overclaim:**
  - no box is marked affected without an edge with evidence;
  - no flow mark lacks evidence;
  - adversarial tests cover each mark kind.
- **Speed:**
  - the overview for 15 branches in ≤ 10 s;
  - a compare in ≤ 2× the deterministic map build for A3SE when not cached, and ≤ 1 s when cached.
- **Acceptance gate:** Daddy rates it at least 8/10 in a manual test on a real multi-branch repository.
- `npm test` stays green. New tests cover `diffModels`, the layer rule, merge-tree parsing and `modelAt`, the last of
  these with a temporary git repository.

## Questions for Daddy (with the builder's default if no answer)

1. Default target `main`, or the repository's default branch from `origin/HEAD`? *Default: `origin/HEAD`, falling back
   to `main`.*
2. Does the overview show remote branches of other developers (`origin/*`), or local branches only? *Default: both,
   deduplicated when a local branch tracks the remote one.*
3. Should the existing History panel and the dead Change Review code be removed once this tab is accepted? *Default:
   yes, in a separate commit.*
4. Should the AI summary be in v1, or come later? *Default: v1, off unless clicked.*

## Left to the builder

- The colours and hatch styles (both themes, colour-blind safe: solid/dashed shapes carry the meaning, not colour alone).
- How `modelAt` shares code with `historicalGraph`.
- The overview's paging when there are many branches.
