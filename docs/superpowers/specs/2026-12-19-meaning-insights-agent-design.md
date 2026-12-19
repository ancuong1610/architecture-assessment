# Meaning lens, Info insights, and the agent link (steps 2–4)

Date: 2026-12-19. This follows `2026-12-19-structure-lens-and-file-anatomy-design.md` (step 1). Owner
approved all four steps ("Triển hết đi").

## Step 2 — Meaning lens ("what is this app for, what can it do")
For PMs: drop the noise, straight to the point.

1. **Lead line.** The top of the canvas shows one sentence on what the app is for. It comes from the Project
   tab's cached project summary, otherwise the first README paragraph, otherwise nothing. No new AI call.
2. **Lean features rail.**
   - The top 5 features show by default; "Show all (N)" reveals the rest.
   - Each row has the feature title, one quiet line of description, and a tiny evidence mark:
     "used in example" / "tested" / "—".
   - A search field appears only when there are more than 8 features.
3. **Feature flow with a subtle progress cue.**
   - Opening a feature shows its sequence diagram, as today.
   - While stepping (Next/Play), the active message arrow draws a small dot travelling along it
     (CSS/cytoscape animation, 600 ms, ease-in-out).
   - Steps already done keep the accent colour; steps not reached yet are 35% opacity.
   - No counters or progress bars: the dot and the fading are the whole indicator.
4. **Layer bands only when detected.** A deterministic detector in a new `src/layers.cjs` (UMD, browser-safe)
   assigns each file a layer from import signals:
   - **frontend:** react, vue, svelte, @angular, next, DOM APIs (`document.`, `window.`).
   - **backend:** express, fastify, koa, flask, fastapi, django, spring, `http.createServer`.
   - **data:** sqlalchemy, prisma, mongoose, neo4j, pg, mysql, sqlite3, redis, typeorm.
   - **infra:** docker / k8s files, CI.
   - Anything else is unlabelled.

   Bands are drawn behind the Meaning map (soft tinted horizontal lanes with a small caps label) only when at
   least 2 layers each hold at least 15% of the analysed files. Otherwise there are no bands (SampleLib → no
   bands).

## Step 3 — Info panel insights (deterministic)
Replace the generic sections with an **"Insights"** card at the top of Info, under At a glance, with at most
4 short lines. Each line names a gap and the next step, and links to the files.

Gap types, computed in a new `src/insights.cjs` from features, docs and tests:
- **Documented, not tested:** a feature whose symbol or title appears in a doc, but no test file calls it.
  Next step: "Ask your agent to add a test for X."
- **Tested, not documented:** a test calls it, but no doc mentions it. Next step: "Document X."
- **Neither:** a public feature with no doc and no test.
- **Docs over-promise:** a doc names a symbol or file that no longer exists in code.

When a box or file is selected, Insights narrow to that scope.

Each line has a "Copy for agent" button. It copies a one-paragraph instruction that holds the file paths
and the gap.

## Step 4 — The coding agent uses the map to explain (MCP)
New MCP tools in `src/mcp.cjs`:
- `list_features`: the features list (key, title, description, files, evidence), with the same ranking as
  the rail.
- `show_feature({ key, note? })`: publishes a focus request; the open map switches to Meaning, opens that
  feature's sequence diagram, and shows `note` as a caption ("Your agent: …").
- `show_file({ file, note? })`: publishes a focus request; the map switches to Structure and opens the
  inside-a-file view of `file`.
- `get_insights({ scope? })`: the step-3 gap lines as JSON.

**Transport:** reuse `publishView` / `view.json`. Add a `target` field
`{ kind: 'feature', key } | { kind: 'file', file }` next to the existing `nodes`. The unified tab already
watches `view.json`. It forwards `{ type: 'agent-focus', target, note }` to the webview, which switches
lens and opens the target.

## Non-goals
- New AI calls (all of this is deterministic or uses cached text).
- Git version compare (E) and the remaining checks (F).

## Acceptance
- `npm test` + `npm run check` pass. There are new tests for:
  - `layers.cjs` (SampleLib → no bands; a fixture with react + express + prisma → 3 bands);
  - `insights.cjs` (each gap type);
  - the MCP tools (input validation; the published `view.json` shape);
  - the webview handling of `agent-focus`;
  - the progress-dot step state.
- Manual: on `samplelib-speckit`, an agent call `show_feature` for "Connect to the hub" opens its sequence
  diagram with the note.
