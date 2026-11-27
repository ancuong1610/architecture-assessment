# CodeBoarding twin: a research doppelganger inside Architecture Assessment

**Status:** draft for Daddy's approval, 2026-11-27.
**Background study:** `master-thesis/evaluation/codeboarding-study/2026-11-27-design-study.md`.

## Goal

Rebuild what CodeBoarding does, as closely as the licences allow, inside Architecture Assessment. Daddy can then take
it apart, measure it, and improve it: docs overlay, runtime layer, evidence rules. The baseline must be faithful
enough that "before vs after" comparisons are meaningful.

## Decisions (Daddy, 2026-11-27)

1. **Location:** inside the existing extension repository (`architecture-assessment`). There is no separate product.
2. **LLM:** OpenRouter. Daddy writes the key into the engine's own user config, `~/.codeboarding/config.toml`
   (`openrouter_api_key`). The extension never reads, stores or asks for the key.
3. **Surface:** a new tab in the existing VS Code map panel. The same viewer file also opens as a standalone page (a
   dev harness) for fast iteration and side-by-side screenshots.
4. **Fidelity rule:** copy layout, interaction and behaviour as closely as possible, then improve. The code, name,
   logo and visual identity are our own. Nothing is copied from CodeBoarding's proprietary extension, webview or
   viewer bundle. Their engine is MIT and is used as is, with attribution.

## Two halves

### A. Engine: a true 1:1 copy (MIT)

- **Fork:**
  - fork `CodeBoarding/CodeBoarding` to `ancuong1610/CodeBoarding` (a GitHub action, which needs Daddy's OK at that
    step);
  - check it out at `~/Documents/ChatGPT/codeboarding-engine`;
  - tag the unmodified baseline `baseline-v0.15.6` (= upstream `eca6bcb9`, v0.15.6) for reproducing CodeBoarding as
    is; the extension itself requires branch `research-nollm`, which adds `--no-llm` and `--safe-static` (the baseline
    tag fails the extension's compatibility probe by design);
  - keep an `upstream` remote, so later engine releases can be compared.
- **Run:**
  - from source with `uv` (Python 3.12, PyPI only, no extra package index);
  - command: `uv run codeboarding full --local <repo> --output-dir <repo>/.codeboarding`.
  - The extension runs it as a child process with a progress notification and a cancel button.
  - A consent dialog comes first: code excerpts go to OpenRouter under Daddy's account, and the dialog names the
    model.
- **Baseline check:**
  - run on A3SE commit `cc44f24`, then compare with Daddy's `analysis.json` from 2026-11-27;
  - **component membership must match exactly**, because clustering is deterministic;
  - names and descriptions may differ, because they come from the LLM;
  - any membership difference is investigated before anything else.
- **Research changes** (docs overlay, runtime layer) go on branches of the fork, so the unmodified baseline always
  stays reproducible.

### B. Viewer: a behavioural twin (our own code)

**Clean-room rule:** the implementation is written from the behaviour spec below and the public `analysis.json` format,
which the MIT engine defines. Nobody opens CodeBoarding's extension or viewer bundles while writing it.

**Stack:**
- the existing webview stack: plain JS and Cytoscape;
- Cytoscape **compound nodes** for in-place expansion;
- **elkjs** (EPL-2.0) for the ELK `layered` layout with model order and orthogonal edges, to match the stable layout.
  This is the one new dependency and needs Daddy's OK.

**Input:**
- `<repo>/.codeboarding/analysis.json` (format `v1`), checked by a validator that names the faulty field;
- a file picker, or a second file for Compare.

## Behaviour spec (the parity checklist)

Each line is one check, compared side by side with CodeBoarding on the same `analysis.json`.

**Canvas**
1. Dark canvas with rounded boxes. Each box shows its title, a monospace badge with "N components · M files" (or
   "M files"), and a `+` button when it can expand.
2. Layout: layered, top to bottom, orthogonal edges with arrowheads. Positions stay stable when nothing changed.
3. Double-click or `+` expands a box **in place** into a dashed frame. The frame header has the title, an info icon,
   collapse, fit, and "open as root". The outside layout reflows.
4. Edge modes, picked from a toolbar menu:
   - **Same level**;
   - **Focused** (the default): siblings, plus the relations of the selected box through expanded boxes;
   - **All**;
   - **Changes**, only while comparing.
5. Hovering an edge lights both ends, dims the rest, and shows the relation label on the edge.
6. Selecting a box dims the others and numbers its relations 1…n on the canvas, matching the panel list.
7. Ctrl+Click adds a box to the selection. Zoom in, zoom out, fit, scroll to zoom.
8. Warning badge on boxes with health warnings (only when health data exists).

**Side panel**

9. Nothing selected: the repository description, "Largest components" (files and methods), and file coverage (analysed
   or not, with the reason).
10. Box selected:
    - a breadcrumb;
    - file and method counts, and the description;
    - **Key files** (key entities), with "All N files";
    - **Relations**, split into **Calls / Called by**, each numbered and labelled;
    - each relation expands to its call sites as `file:line`, and opens the code at that line;
    - a relation with no call site says that the analysis recorded no call lines for it.
11. Edge selected: the relation label, both ends, and its call sites (caller line, callee definition).

**Compare**

12. Pick a second `analysis.json`. Statuses are added / modified / deleted / unchanged. A parent is "modified" when its
    children differ. Meaning is carried by both border style and colour, with a legend that names both files, plus Swap
    and Stop comparing.
13. The matching rule is our own and is written down. Components match by membership (file and method ids), not by
    name, so a renamed box is "modified", not "removed + added". This is the first improvement over the baseline, and
    its test is the case that was unverified in the study.

**Help and states**

14. Hold `H` for a shortcut overlay. A short tour (5 steps) that can be replayed.
15. Every empty or error state says why and what to do next: no analysis yet, wrong format version, key missing, engine
    failed.

**Out of scope for v1:**
- GitHub PR review mode, the review bot, hosted quota and sign-in;
- the Health and History tabs: they come after parity on 1–15, from the engine's health output and our git history
  code.

## Acceptance

- **Engine:** the A3SE baseline membership is identical to Daddy's run, and a fresh run finishes on this Mac with
  OpenRouter.
- **Viewer:**
  - checks 1–15 pass, each with a pair of screenshots (CodeBoarding vs twin) in
    `master-thesis/evaluation/codeboarding-twin/`;
  - `npm run check && npm test` pass;
  - the new pure modules (reader, layout input, compare) have node:test coverage.
- **Gate:** Daddy's manual test on the laptop, rated ≥ 8/10 for "feels like CodeBoarding".

## Risks

- LLM output varies between runs. Parity is judged on structure and behaviour, not on wording.
- elkjs is large (about 1.5 MB). It is loaded only in the twin tab.
- Upstream moves fast (10 releases in 6 months). The baseline is pinned, and updates are deliberate.
