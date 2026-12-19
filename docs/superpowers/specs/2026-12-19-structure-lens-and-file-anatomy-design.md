# Structure lens, clear arrows, and the inside-a-file view (step 1)

Date: 2026-12-19. Owner feedback 2026-12-18/19: the map works but still "looks AI-made"; arrows are unclear;
Structure must mirror the real folder tree; drilling into a file must show what it uses, what it defines and
how its functions call each other, readable like a textbook UML diagram.

## Why
AI writes code faster than people can read it. The map gives control back: look at the picture instead of
reading files. Structure is for engineers (exact, technical). Meaning (step 2) is for PMs.

## Goals
1. **Look designed, not generated.** Archify rules, verbatim from our deep dive
   (`research/2026-12-08-archify-deep-dive.md`): colour only means a kind; flat at rest, shadow only on
   floating panels; radii 4 / 8 / 16 / pill; motion 140–200 ms; progressive disclosure over permanent chrome;
   one destination for details (the Info panel).
2. **Clear arrows.**
   - Solid 1.75 px stroke in the source box's kind colour (about 75% opacity), arrowhead about 1.3× today's.
   - Orthogonal routing (ELK `ORTHOGONAL`) with rounded corners where the layout allows.
   - Hover or select a box: its incoming and outgoing arrows go full opacity and 2.5 px; everything else
     dims to 20%.
   - The call count shows on hover only. Thickness still scales with the count (cap 4 px).
3. **Structure = the folder tree on disk.**
   - The top level shows the repo's top-level folders and files.
   - Order and ignore rules are the same as the Project tab: folders first, then files, A–Z, same ignore list.
   - A folder card shows its name, the Project tab's one-line description when cached (no new AI call), and
     its file count.
   - "+" expands the folder in place: its children become peers inside it.
   - Selecting a folder or file also reveals it in VS Code's Explorer
     (`revealInExplorer`; it must not steal focus from the map).
   - Arrows between visible cards are imports + calls aggregated to the visible level.
   - Fan-in and fan-out show as `↓3 ↑5` on hover only.
4. **Inside a file ("Inside" on a file card, or double-click).** A UML-style view:
   - **Left lane "Uses":** external libraries as small chips (`bleak`, `asyncio`), and internal files it
     imports as cards with an arrow into the file.
   - **Centre:** one UML class box per class. The header is the class name (plus its base class if any); the
     body has one row per method with its line number. Module-level functions go in one box titled
     "Functions".
   - **Calls inside the file** are hidden until a row is hovered or selected. Then arrows connect that row
     to the rows it calls and the rows that call it.
   - **Right lane "Called from / Calls into":** other files, with call counts.
   - A one-line caption explains how to read the view: "Boxes are classes, rows are methods; hover a row to
     see what it calls."
   - Clicking a row opens the code at that line.
5. **Engine:** keep external imports per file. `analysis.json` → `files[path].imports` =
   `{ internal: [path…], external: [module…] }`. External modules are recorded as the top-level package name
   (`bleak`, not `bleak.backends.device`), sorted and de-duplicated. The stdlib is kept but flagged:
   `external_stdlib: [...]` for Python (a static list) and the `node:` prefix or Node built-ins for JS/TS.

## Non-goals
- The Meaning lens, layer bands, feature flows (step 2), Info insights (step 3), agent link (step 4).
- New AI calls. Everything in step 1 is deterministic.

## Approach (decided)
- Deterministic first; AI text only where it is already cached (Project tab one-liners).
- The style is applied through CSS variables in `media/unified.css` (one token block) and the cytoscape
  style in `media/unified-view.js`.
- The inside-a-file model lives in a new browser-safe module, `src/file-anatomy.cjs` (same UMD pattern as
  `src/structural-model.cjs`), so it can be unit-tested.

## Acceptance
- `npm test` and `npm run check` pass, with new tests for: tree order/ignore parity with the Project tab;
  arrow aggregation at a folder level; the file-anatomy model on the SampleLib fixture (classes, methods,
  module functions, internal/external imports, intra-file calls); engine `imports` output.
- On `test-repos/samplelib` the Structure lens shows `src/`, `example/`, `README.md`… at the top level;
  expanding `src/` shows its 10 files; "Inside" on `demo hub.py` shows `DemoHub` with its methods and
  `bleak`/`asyncio` in "Uses".
