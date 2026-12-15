# Structural view and trace-from-anywhere — design (D)

Date: 2026-12-15 · Scope "D" from the supervisor meeting · Status: draft for owner review

## Why

The Architecture tab today shows one perspective: **semantic** boxes (grouped and named, for a project manager). On
a repository without docs (SampleLib) those names are guesses and the picture is wrong. The supervisor asked for a
second perspective for the **software architect**: technical, standard, trustworthy because it adds nothing the code
does not say. AI writes code faster than people read it; this view is the "debug window" that lets a developer see
what the code they are steering actually is and does.

Two observations from the meeting drive the design:

- The folder structure is itself semantic: people put files in a folder for a reason. Files in one folder are peers
  and sit on the same level. The structural view keeps that structure exactly.
- Not every project has an end-to-end workflow (a library such as SampleLib has none). The dynamic view must start
  where the user asks ("show me what happens when I call `DemoHub.connect`"), not only from detected entry points.

## Goals

1. **Perspective switch** in the Architecture toolbar: `Semantic | Structural`. Remembered per workspace. The readiness
   badge stays; when docs are missing the tab opens in Structural by default and says why in the caption.
2. **Structural (static)** = a package/module diagram built only from the file tree and recorded imports/calls:
   - Containers are folders, nested exactly as on disk; files are nodes inside their folder; files of one folder are
     laid out as one row/grid of peers (same rank), never re-grouped by clustering.
   - Arrows are import/call dependencies between files, aggregated to folder level while a folder is collapsed, with
     a count. Fan-in/fan-out shown on each node as two small numbers (`in 3 · out 5`).
   - Expand/collapse folders in place (same `+` affordance as today). Top level starts with depth-1 folders collapsed.
   - Clicking a file opens it; the Info panel shows its docstring, symbols (classes/functions with line), imports,
     imported-by, and the file's tests if any.
   - Visual language: plain UML-ish package look — folder tab on containers, monospace file names, neutral colours; colour
     only for selection and for health findings. No AI text in this view.
3. **Trace from anywhere (dynamic)**: a "Trace…" picker (search box over all functions/methods/classes from
   `flows.json` `calls` and the analysis symbols). Picking one draws a sequence diagram of the calls reachable from it
   (max depth 8, same renderer as today's flow view), lifelines per file. Detected entries stay as suggestions at the top
   of the picker. Works in both perspectives.
4. **Layer bands (semantic only, optional)**: when the semantic model labels boxes as frontend/backend/data/external,
   draw faint horizontal bands behind them; without such labels, no bands.

## Non-goals

- No AI in Structural or in Trace. No editing of code. No new analysis engine: everything comes from the native
  engine's existing analysis (`files`, symbols, `calls`, imports).
- Git versions (E) and file-level Project tab (C) are separate work.

## Approach

Reuse the existing cytoscape + ELK renderer. Structural is a second model builder (`src/structural-model.cjs`,
pure: analysis + file list → nodes/edges with `parent` for compound folders) and a perspective flag in the webview
that swaps the model; selection, Info panel, zoom and the dotted canvas are shared. ELK `layered` with compound
nodes; peers in a folder get the same layer constraint.

## Testing

- `structural-model` on the SampleLib fixture: one container `src` with 10 file nodes, all at the same depth; edges match
  the analysis imports; collapsed folder aggregates counts.
- Webview: switch toggles perspective and persists; Structural never shows AI-named boxes; Trace picker lists symbols,
  picking one renders a sequence with lifelines.
- Default perspective is Structural when readiness docs = missing.

## Left to the builder

Exact layout spacing, icons, the picker's search ranking.
