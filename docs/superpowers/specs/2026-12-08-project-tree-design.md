# Project tab: explained folder tree — design

Date: 2026-12-08 · Status: approved in conversation (owner); builder check done
Mockup: `2026-12-08-project-tree-mockup.html` (this folder), research: thesis repo `research/2026-12-08-archify-deep-dive.md`

## Intent

People open a new repository and look at the folder tree first. They did this before AI and still do. The VS Code Explorer shows every file (665 in the a3se test repo), so the tree is long, and the README files that explain it are spread across folders. People stop reading.

The Project tab should replace that first look. It shows the **same folder tree people already know**, shorter, with **one plain sentence per folder** saying what the folder is for. A reader skims it and understands the project without learning a new kind of view. Only when they want to go deeper ("show me the customer app") do we send them to the Architecture tab.

The sentences are written by AI from what the extension has already scanned (README, docs, code structure, dependencies, routes). That is the feature: accurate, sourced explanations, not a choice between AI and no AI.

## Goals

- A folder tree that matches the repository exactly (real folders, real file counts from git) and is short enough to read on one screen.
- One sentence per folder, written by AI from scanned facts, each traceable to a source.
- A "Project at a glance" block at the top: one conclusion sentence, up to three key points, quick links.
- One way deeper per row: "Architecture ›" opens the box on the map.
- Keep the existing HTTP workflows section unchanged.

## Non-goals

- No new map, diagram or card grid on this tab (variants A, B, C, E were rejected).
- No editing of files from the tree.
- Not a replacement for the Explorer's file operations; the tree is for understanding.
- No change to the Architecture or Git tabs in this project.

## Anti-goals (failure even if it works)

- A folder that does not exist, a wrong file count, or a real folder silently left out.
- A sentence with no source, or a sentence that repeats a stale README when the code says otherwise.
- A screen that is as long and dense as the Explorer it replaces.
- Asking the user whether to use AI before showing anything.

## Decisions taken with the owner

1. **Variant D**: the familiar folder tree (Explorer look), not cards, table, diagram or list.
2. **AI runs automatically** when the tab needs sentences it does not have. The user is told, not asked: a one-line notice above the tree, "✦ AI wrote these explanations from the scanned README, docs and code · cached for commit `<sha>` · Rewrite". No consent modal for this feature.
3. **Faithful to the scan**: show what is there, made clearer, never an invented structure.
4. HTTP workflows section stays as it is.

## How it works

### Tree (deterministic, no AI)

Source: `git ls-files` (tracked files) for the workspace root.

Rules:
1. **Nothing hidden, nothing invented.** Every top-level folder appears. Folders under a component appear down to the depth in rule 4.
2. **Order and grouping.** Rows for app components (folders that hold a box on the map) come first, in map order. Then a `Supporting` label with docs, tools and dot-folders (`.agents`, `.github`, `.vscode`, …; dot-folders collapse into one row named `.agents · .github · …` with the summed count). Test folders stay under their parent and render dimmed.
3. **Collapse empty chains.** A folder whose only child is one folder merges with it: `backend/src/cct` shows as `backend` with the real path in dim text beside it. The row's sentence describes the deepest folder.
4. **Depth.** Two levels open by default. Clicking a row toggles its children. Files appear only when a row is opened: the folders and up to three files with sentences, then `… N more files`.
5. **Root files** (files directly in the repository root) are one row, `root files`, listing up to four names and the count.
6. **Counts** are tracked-file counts from git. For `api` folders with HTTP routes, the count shows routes instead (`59 routes`), taken from the existing HTTP edges.
7. **Badges** reuse existing data: the contradicted claim count of the box the folder maps to (red `! N contradicted`).

### Sentences (AI, sourced, cached)

Reuse first, generate only what is missing:

1. **Reuse the system model.** `.architecture-assessment/model.json` already holds AI-written `role` text for folder boxes (for a3se: 43 nodes, keyed `box:<folder>`), built by `architect.cjs`. A tree folder whose path matches a model box with a non-empty `role` and an unchanged `hash` uses that role, shortened to one sentence by taking its first sentence.
2. **Generate the rest.** Folders with no matching box (for a3se: `frontend/packages/*`, `docs`, `tools`, test folders) get one batched engine request per tab load, through `runEngine` with the same engine and executable settings the architect uses. Input per folder, all already scanned:
   - the folder's README first paragraph (`readmeParagraph`) and its `doc:line`;
   - sentences from other docs that name files in the folder (`doc-structure.cjs`);
   - up to 15 file names, its outgoing and incoming dependency edges, and its HTTP routes.
   Budget about 1k tokens per folder; cap one request at the existing `maxPromptBytes` (16 000 bytes) and split into more requests if needed.
3. **Schema.** Each answer is `{ folder, sentence, sources: [sourceId] }`, where `sourceId` names one of the facts sent (`readme:<doc>:<line>`, `doc:<doc>:<line>`, `files`, `edges`, `routes`). Validation drops any answer whose folder was not asked for, whose sentence is empty or over 120 characters, or whose sources are empty or not in the sent set.
4. **README vs code.** The prompt tells the engine: when the README contradicts the file names, routes or edges, describe the code and set `readmeOutdated: true`. The row then shows a small `code` tag, and its tooltip names the README line that is out of date.
5. **No facts, no sentence.** A folder with no README, no doc mention and no code facts gets `no description` in dim italics. The engine is not asked about it.
6. **Cache.** Store results in `.architecture-assessment/explanations/project-tree.json`, keyed by folder path and a hash of that folder's input facts. A folder is regenerated only when its facts change. "Rewrite" clears the cache for the whole tree and runs again.
7. **Notice.** While running, the notice reads "✦ AI is writing explanations from the scanned README, docs and code…" and rows show their README first sentence (or `no description`) as a placeholder. If the engine is missing or fails, the notice says so in one line and the placeholders stay. Nothing blocks the tree.

### Tooltip / source

Hovering a sentence shows its sources as text (`README.md:3`, `routes: search-results, product-detail, …`). Clicking a README source opens the file at the line (existing `openDocument`/location buttons).

### "Project at a glance"

Above the tree. One conclusion sentence and up to three numbered points, generated in the same batch from the root README paragraph, the top-level folder sentences and the runtime units in the model. The same source and validation rules apply. Below it: chips for the main technologies (from the model's `tech`), the contradicted-claims chip when the count is above zero, and three quick links: `AGENTS.md` or `CONTRIBUTING.md` if present, the run/local-development doc if a doc title matches, and `README.md`. A missing link is left out, never invented.

### Deeper

Each row shows `Architecture ›` on hover when its folder maps to a map box; it calls the existing `showNode(id)`. Rows without a box show `Open ›`, which reveals the folder in the VS Code Explorer.

## Look

Archify-derived tokens: dark canvas `#020617`, one mono face, labels 10px uppercase tracked, muted `#94a3b8`, dim `#64748b`, semantic dots only (frontend cyan `#22d3ee`, backend green `#34d399`, data violet `#a78bfa`). In VS Code the tab follows the theme variables already used by `media/map.js` and maps these accents onto them; flat rows, hover highlight, no cards. Layout matches `project-tree-v3.html`.

## Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| Show README first sentences only, no AI | Exact text, but long and technical; wrong when the README is stale (a3se customer README says "one placeholder route", code has 11 pages) | Rejected as the main source; used as placeholder |
| New AI pass describing every folder from scratch | Simple, but duplicates `architect.cjs` work and cost | Rejected |
| **Reuse model roles, generate only missing folders, sourced and cached** | Cheapest and consistent with the Architecture tab; needs a mapping from folders to boxes | **Chosen** |
| Run through the MCP agent link | No engine call from the extension, but needs the user's agent to be open, so it cannot run automatically | Rejected for this feature |

## Constraints

- CommonJS, `node:test`, fake-DOM webview tests, as in the rest of the extension.
- Engine runs only through `runEngine` with existing settings; no new dependencies.
- No secrets or credentials in prompts; only scanned text and names already shown in the UI.

## Testing

- Tree: fixture repos for chain collapse, root files row, dot-folder grouping, dimmed tests, counts equal to `git ls-files`.
- Sentences: validation drops answers with unknown sources, unknown folders, empty or long text; cache hit skips the engine; changed facts regenerate only that folder; `no description` when no facts.
- Webview: notice states (running, done, failed), toggle rows, hover button, tooltip sources.
- QA in the a3se clone with the real engine, screenshots in the thesis repo.

## Builder check answers (calls made by Claude, marked as such)

1. **Folder → box.** Use the existing `boxForFolder(folder)` in `media/unified-view.js:2015`: the runtime box `box:@runtime/<folder>` first, else the shallowest box whose files all sit in the folder. Synthetic boxes (`@config`, `@supporting`) never match a folder row; they only feed the `root files`/file rows. No hash recomputation: a reused role is valid as long as it is the role the Architecture tab currently shows. Model freshness stays the architect's job (existing runtime build notice). *Claude's call.*
2. **No or old model.** The Project tab never starts the architect (that keeps its own consent modal). With no model every folder goes through the tree's own batch; with a model only the folders `boxForFolder` cannot serve do. The notice's commit is the commit of the tree cache, not of the model. *Claude's call.*
3. **Sources for reused roles.** Add source type `model:<boxId>`. The tooltip reads "From the architecture map: <box title>" and lists up to three of the box's `docs` entries as links. *Claude's call.*
4. **Where the tree is built.** On the extension host in `src/snapshot.cjs`, from the `git ls-files` call it already makes (line ~267), as a new `snapshot.tree` field: `{ path, name, files, children, chain }`. Non-git workspaces fall back to `localInventory` from `doc-structure.cjs`. Paths and counts are relative to the workspace root. *Claude's call.*
5. **When generation runs.** Once per snapshot fingerprint, the first time the Project tab renders it; an in-flight guard keyed by fingerprint stops duplicates on re-render or tab switch. The notice has `Stop` while running. No engine set up → notice "No AI engine set up · showing README sentences" and no request. Cap 40 folders per run (same as `maxBuildRequests`); the rest keep placeholders and the notice says "N folders not described yet". *Claude's call.*
6. **Cache.** Key = folder path + hash of that folder's own fact payload (its README paragraph, doc mentions, file names, edges, routes). An edit can invalidate neighbours whose edges changed; accepted. Project at a glance has its own key `@glance`. `readmeOutdated` is stored with the sentence. `Rewrite` deletes the file and runs again. *Claude's call.*
7. **Route counts.** A folder shows `N routes` when it contains the handler file of N distinct HTTP edges (method + route), not by folder name. *Claude's call.*
8. **App component vs Supporting.** A folder is an app component when `boxForFolder` returns a runtime box or a box under one; everything else is Supporting. *Claude's call.*
9. **Mockup.** Layout reference is `2026-12-08-project-tree-mockup.html` next to this spec (copy of `project-tree-v3.html`). Copy in it is illustrative, not generated.

## Left to the builder

- Exact prompt wording within the rules above.
- How rows map to boxes when a folder matches several boxes (pick the shallowest).
- File choice when a row shows "up to three files" (prefer files named in docs, then entry points such as `root.tsx`, `app.py`).
