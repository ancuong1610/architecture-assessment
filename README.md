# Alpha Architecture

**See what your coding agent built, at the level you think in.**

Alpha Architecture is a VS Code extension that turns a repository into a layered, evidence-backed architecture
map. It shows the running system first, with the user, apps, services, data stores and external systems, and lets you
drill down to components, files and code. Every arrow is backed by a `file:line` in the code. The map is shared with
your coding agent, so you and the agent talk about the same boxes.

![Level 0 of the Christopher Columbus Travel repository: User, Customer app and Staff app, Backend service, Neo4j and Ollama, with labelled flows and the Backend service details panel](docs/images/semantic-map-columbus.jpg)

*Level 0 of a real project (Christopher Columbus Travel: two React apps, a FastAPI backend, Neo4j and Ollama), built
with AI labels.*

> **Status:** research prototype (v0.15.1), built for a Master thesis on architecture-centric feedback in agentic
> software development. Tested on macOS with VS Code 1.95+. 1394 automated tests pass.

## Install and use

1. Download `architecture-assessment-<version>.vsix` from the [latest release](https://github.com/ancuong1610/architecture-assessment/releases/latest).
2. In VS Code: **Extensions: Install from VSIX…** and pick the file.
3. Open a repository, trust the folder, click **Architecture** in the status bar, then **Analyze repository**.
   The map is drawn by the built-in engine in seconds, on your computer and without AI. Nothing else to install:
   Git is required, and `python3` on PATH is needed only for Python repositories.
4. Optional: install and sign in to the Claude Code CLI for *Explain*, folder explanations and *Forecast with AI*.

### Your first five minutes

| Tab | What to do first | What you get |
|---|---|---|
| **Project** | Open it; the folder tree appears at once. | One plain sentence per folder (the AI writes the first three levels; deeper folders when you open them). Open a folder to see its files; click a file to open it. |
| **Architecture** | Click **Analyze repository** if no map is shown. Take the **?** tour once. | Level 0 is the running system (user, apps, services, stores). **+** on a box opens it; inside a box, files and functions are drawn as a numbered call sequence. **Explain this box** writes a short summary in the background and shows its token count. |
| **Git** | Pick two branches, or click a branch in the graph. | Both architectures side by side, changed boxes marked. **Forecast** predicts the architecture a branch is planning; **What is Forecast? → Show me how** walks you through it. **Show on the architecture map** opens the same comparison in the Architecture tab. |

### If something looks wrong

- **"not a Git repository"** in the Git tab: open the folder you cloned with `git clone`, not a ZIP download. If you opened the folder that holds one clone, the Git tab finds it by itself; with several clones it lists them.
- **The map shows only folders, no Level 0:** click **Add the running system (apps, services, databases)** on the Architecture tab.
- **Explain or Forecast is greyed out:** install the Claude Code CLI and sign in once in a terminal (`claude`), then reload the window.
- **A Python repository draws an empty map:** make sure `python3` is on your PATH, or set `architectureAssessment.pythonExecutable`.

---

## Why

Coding agents write code faster than people can read it. A file tree or an import graph does not tell you what changed
in the *system*: which service now talks to which store, or what a new flow carries. Alpha Architecture rebuilds
that mental model on demand and keeps it honest:

- **Code is the backbone.** Boxes and arrows come from static analysis. An AI model may *name and explain* them, but it
  never invents a relation.
- **Evidence or nothing.** Every arrow links to the source lines that justify it. What cannot be checked is shown as
  unchecked, never as fine.
- **One map for human and agent.** The same model is exposed to Claude Code or Codex through MCP.

## Features

| | |
|---|---|
| **Layered map** | Level 0 is the running system: actors, apps, services, stores and externals, with labelled flows (HTTP route, DB query, LLM call, file, event). Double-click a box to open its parts. Code appears only at the leaf level. |
| **Evidence on every arrow** | Click an arrow to see the `file:line` that creates it. |
| **Box details** | Each box shows its role in one sentence, up to three responsibilities, tech badges, behaviours verified by its tests, linked documents, **Open code** and **Explain**. |
| **Browser-like navigation** | Back and Forward, a clickable breadcrumb, Fit, Backspace, Alt+← and Alt+→. |
| **Build with or without AI** | **Build without AI** stays entirely local. **Build** adds names, roles and arrow labels through the Codex or Claude CLI you already use. |
| **Incremental updates** | The model is cached per box by a content hash. When code changes, a **Code changed: update N boxes** banner appears and only those boxes go back to the AI. |
| **Unified map (native engine)** | The built-in engine groups code into boxes (Python and JS/TS) and the Architecture tab combines them with our runtime view, evidenced flows and what the project's documents say about each box. See [Unified map](#unified-map-codeboarding-structure--runtime--documents). |
| **Ten levels deep** | Up to seven box levels, then a file level and a function level drawn as numbered call flows. At most 12 boxes per level; the rest sit under "N more". |
| **Health** | Long functions, package cycles, possibly unused code and unused imports: a coloured dot per box, a findings list with `file:line` links, a score per level, and the change between two branches in the Git tab. `.healthignore` excludes paths. |
| **Update on save** | About 2 s after you save a code file the map updates in the background. Boxes and AI names stay where they were after small edits (setting `architectureAssessment.updateOnSave`). |
| **Git tab** | Compare a branch with `main` or another branch on the map: what it adds, changes or touches, opened at the right level, with merge conflicts and an optional AI summary. See [Git tab](#git-tab-compare-branches). |
| **Agent integration** | A Claude Code plugin adds MCP tools (`get_overview`, `get_component`, `get_element`, `get_dependencies`, `get_changes`, `compare_branches`, `focus_view`, …). With CodeBoarding analysis, agents can inspect the unified map and publish focus by unified ID. Hooks record which files each agent turn touched, shown with **Last turn**. |
| **CLI** | Everything the map uses is also available as `architecture-assessment model / snapshot / review / structure / health / pr-report / serve`. |

Supported analysis: **TypeScript/JavaScript** (TypeScript compiler API) and **Python** (standard-library AST). Other
languages appear as folders marked "not analysed".

## Quick start

**Requirements:** VS Code 1.95 or later, Node.js 22 or later, Git. For AI labels, a signed-in
[Codex CLI](https://github.com/openai/codex) or Claude Code CLI. Python 3 is needed to analyse Python projects.

```sh
git clone https://github.com/ancuong1610/architecture-assessment.git
cd architecture-assessment
npm ci
npm run package                # creates architecture-assessment.vsix
```

1. In VS Code, run **Extensions: Install from VSIX…** and choose `architecture-assessment.vsix`.
2. Open the repository you want to understand and **trust** the folder.
3. Click **Architecture** in the status bar (bottom left).
4. Click **Analyze repository**. The map is built on your computer without AI; AI features stay optional.

To try it without installing, start an Extension Development Host instead:

```sh
code --new-window --extensionDevelopmentPath="$PWD" /path/to/your/repo
```

### Use it with Claude Code

```sh
cd /path/to/your/repo
claude --plugin-dir /path/to/architecture-assessment/plugin
```

Then ask, for example: *"Use the architecture tools to show me Level 0 and focus the view on the backend."* The map in
VS Code follows the agent's focus. When you select a box, the agent sees that selection on its next turn.

## Privacy and data

| Action | What leaves your machine |
|---|---|
| **Build without AI**, browsing, CLI `model --no-llm` | Nothing. |
| **Build** / **Update** with AI | Code excerpts and document text for each box, sent to the CLI you chose (`codex` or `claude`), with your own account. A consent dialog lists the engine, the number of requests (at most 40 per full build) and the units before anything is sent. |
| **Explain** on a box | The box summary and your question, sent to the Codex CLI. |
| **Explain this level / box** on the unified map | Only after you confirm: numbered facts (names, counts, file paths, one-line document summaries) sent to the `claimsEngine` CLI. No source code. |

The extension stores no API key and no model. It writes only to `.architecture-assessment/` in the opened repository.
Delete that folder to reset.

## How it works

```
repository ──static analysis──▶ facts (imports, routes, DB/LLM calls, stores, tests)
                                   │
                                   ▼
                         deterministic skeleton (boxes + evidenced edges)
                                   │
                         optional architect pass (LLM: names, roles, labels;
                                   │   output validated, edges never from the LLM)
                                   ▼
             .architecture-assessment/model.json ──▶ VS Code map
                                                └──▶ MCP server ──▶ coding agent
```

Without an LLM the model is still complete: titles come from names and roles stay empty.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `architectureAssessment.claimsEngine` | `claude` | Which CLI the AI steps use: `claude` or `codex`. If not set, Claude is used when its CLI is installed. |
| `architectureAssessment.updateOnSave` | `true` | Refresh the map after you save a code file. |
| `architectureAssessment.codexExecutable` | `codex` | Path to the Codex CLI if VS Code cannot find it. |
| `architectureAssessment.claudeExecutable` | `claude` | Path to the Claude CLI. |
| `architectureAssessment.pythonExecutable` | *(empty)* | Python used for analysis. Empty means it is found on PATH. |
| `architectureAssessment.codeboardingEngine`, `codeboardingLlm` | | Deprecated and ignored since 0.14. Alpha Architecture analyses structure with its own native engine, on this computer and without AI. |
| `architectureAssessment.codeboardingExecutable` | `codeboarding` | Path to the official CodeBoarding CLI. Used only by **Generate Map With CodeBoarding**. |

Older settings for CodeBoarding and the pull request dashboard are listed under [Other tools](#other-tools).

## Command line

```sh
node bin/assessment.cjs model   <repo> [--engine codex|claude] [--no-llm] [--dry-run]   # build or update the map model
node bin/assessment.cjs snapshot <repo> [--base main]                                  # raw graph as JSON
node bin/assessment.cjs review  <repo> --base main [--format markdown|json]            # architecture change report
node bin/assessment.cjs structure <repo> [--full]                                     # native engine: boxes, flows, health
node bin/assessment.cjs health  <repo> [--format markdown|json]                         # health report
node bin/assessment.cjs pr-report <repo> --base main [--output report.md]              # Markdown + Mermaid for a pull request
node bin/assessment.cjs serve   <repo>                                                 # MCP server (used by the plugin)
node bin/assessment.cjs --help
```

## Limitations

- Static analysis only. Dynamic dispatch, framework wiring, reflection and runtime configuration can hide or change
  real behaviour.
- TS/JS and Python only. Other languages are shown but not analysed.
- AI labels depend on the model and can change between builds. Structure and evidence do not.
- Analysis has size limits, so very large repositories may be analysed only in part.
- Health is static: "possibly unused" can be wrong for code reached through `getattr`, string configuration or
  templates, so each finding says why it may be wrong. Saving `.healthignore` or switching branches does not refresh
  the map until the next save or **Analyze Structure**.
- Maps made by CodeBoarding (older workspaces) have no file and function levels and no health.
- The agent's live "push into the open chat" path exists only for the Codex VS Code extension. Claude Code uses the MCP
  plugin.

## Unified map: CodeBoarding structure + runtime + documents

The Architecture tab shows the unified map. Its structure comes from the built-in native engine, which writes
`.codeboarding/analysis.json` (the same v1 format as [CodeBoarding](https://github.com/CodeBoarding/CodeBoarding), MIT,
from which parts of the engine are derived). It keeps the best of both:

- **Level 0 is the running system** from our analysis: user, apps, services, stores and external systems, with
  evidenced flows (HTTP, DB, LLM, …). Flows always stay visible.
- **Inside each app or service** sit CodeBoarding's components for that folder, expandable in place, with their
  method-level call relations and call sites. Code used by the apps but outside them is grouped as **Shared code**;
  code with no calls from the running system is grouped separately.
- **What the documents say:** claims extracted from the project's Markdown are attached to the boxes they are about,
  with their status (holds, contradicted, not built, unchecked) and `doc:line`. Nothing is attached without a path.
- **Compare:** another `analysis.json`, or a branch from the Git tab (**Show on the architecture map**). Components are
  matched by code membership, and moved-but-unchanged code is *regrouped*.
  The inspector shows the base label for a renamed component while its status continues to follow the code evidence.
- Edge modes (Same level, Focused, All, Changes), numbered relations, hold **H** for help, and a short tour.

**Analyze Structure** runs the native engine (Python and JS/TS) on this computer, without AI, and writes
`.codeboarding/analysis.json` (format v1) and `.architecture-assessment/flows.json`. A map with no analysis builds it on
first open. The level header shows where the structure came from (`Structure: Alpha native <version>` or
`Structure: CodeBoarding`). An analysis made by CodeBoarding is never replaced without a confirmation.
Branch comparisons use the same engine on each committed tree.

For thesis baselines, `scripts/baseline/run-baseline.cjs <repo> <outDir> --engine <fork checkout>` still runs the
CodeBoarding fork (`--no-llm --safe-static`). It is not part of the packaged extension.
The viewer is our own implementation; it uses
[elkjs](https://github.com/kieler/elkjs) (EPL-2.0) for layout. See `THIRD_PARTY_NOTICES.md`.

### Documents at depth

The map reads Markdown directory mappings under `docs/` and at the repository root, package README summaries,
and module-to-module arrows in PlantUML under `docs/`. It works without `claims.json` or an LLM. The scan skips
symlinks and local dependency trees and reads at most 400 documents, up to 2 MiB each and 32 MiB total.
Verified imports can use workspace docs. Comparisons label the head documentation, using the selected commit for a Git head.

Catalog rows attach to boxes wholly inside the documented folder, using analysed file coverage and preferring the
higher box on a tie. README summaries attach to the deepest box with the same common folder. The inspector links
back to each source line and uses doc text when the analysis has no description. The overview lists modules without
analysed code and counts use-case steps by evidence. A recorded call means the graph contains a call edge between the
module folders, with a source link when the analysis supplies a location. HTTP marks an app-to-backend boundary,
and static analysis can miss calls. A location-only claim
displays **Path exists** and retains its original checker verdict.

### Intent, Code and Proof marks

Code is the source of truth and the only thing drawn. Documents are intent, tests are proof. Every card ends with a
three-mark strip that reads without text; hovering it spells it out (for example "Intent: documented · Code: 3 files ·
Proof: 1 test file"), and a legend sits next to the edge key.

| Mark | Shape | Filled | Hollow | Other |
|---|---|---|---|---|
| **I** intent | circle | a catalog entry, README or linked claim exists | none | red thick ring: a linked claim is contradicted |
| **C** code | square | analysed files | no analysed files | dimmed: outside the running system |
| **P** proof | diamond | at least one primary test file | none | |

Proof means a test file targets the box. It never means the tests pass.

### Explain this level (optional AI summary)

**Explain this level** (beside the caption) and **Explain this box** (inspector header) ask the CLI chosen by
`architectureAssessment.claimsEngine` (Claude or Codex, with your own account) for a short summary. It runs in the
background (Claude uses its small, cheap model), shows a running clock with **Cancel**, and the answer replaces the
button. Nothing runs on its own: a consent dialog appears the first time per tab and engine, with an estimate such as
"About 1k tokens in. Sends 39 facts (names, counts, file paths, one-line document summaries). No source code." The
answer's heading shows the tokens actually used.

- **Grounded:** the model receives only numbered facts built deterministically from the map: box names, kinds, file
  counts, catalog responsibility and the first README sentence, primary test counts, contradicted-claim counts, relation
  and runtime-flow counts, use-case step statuses, modules documented without code. No source code and no document body.
- **Cited:** every sentence cites fact IDs. Sentences without valid citations are dropped and counted ("n unsupported
  statements were removed"). Each citation is a small superscript link that shows the fact, its source line, and
  highlights the box on the canvas.
- **Secondary:** the block is titled "AI summary · engine · from n facts" and sits after the evidence (after Proof for a
  box). It also lists "Not established by the evidence" so a faster read does not replace checking.
- **Scope:** local current map only, not comparisons or unverified imports. Results are cached per panel for the same
  analysis, model and documents, and are marked stale when the map changes. **Cancel** stops a running request.

## Git tab: compare branches

Open the **Git** tab to see every local and fetched branch against `origin/HEAD` (or `main`): ahead/behind, authors,
last commit, files, the boxes it touches, overlap with other branches, and real merge conflicts (computed in memory with
`git merge-tree`). Click a branch to see the change **on the architecture map**:

- the map opens at the highest level where the change is visible with evidence (Level 0 for a new service, store or
  flow; otherwise inside the box that contains every changed file);
- each mark says how strong its claim is: *Added*, *Removed*, *Moved*, *Changed: N files (code, tests…)*, *tests only*,
  *Depends on changed code* (dashed, never "broken"), *outside the map*;
- a flow is marked new or removed only when one of its evidence lines is inside a changed hunk;
- **Open diff** opens VS Code's diff of the two commits. **Branch vs branch** compares two branches from their merge base.
- **Summarise this branch** (optional, behind consent) asks the Codex or Claude CLI you already use for at most five
  sentences. Each sentence must cite boxes or flows from the diff, or it is dropped.

**Forecast** (toolbar switch) shows the right branch as it will look once its *planned* work is built, before the code
exists. It reads the branch's new docs, specs, issues and tests. The rules baseline is free and instant; **Forecast with
AI** asks your AI CLI for a better guess. Predicted boxes and arrows are dashed and each cites its evidence. Use it to
check a plan or an early pull request: does the planned change land in the box you expect?

Agents get the same comparison through the MCP tool `compare_branches`.

## Other tools

These earlier features remain available from the Command Palette but are not part of the current map workflow:
**Architecture History**, **Open Change Review**, **Extract Intent Claims from Docs** (checks what documents claim
against code), **Pull Request Dashboard** (via the GitHub CLI), and the CodeBoarding integrations (**Generate Map With
CodeBoarding**, **Open CodeBoarding Analysis**, **Compare CodeBoarding Exports**, **Render CodeBoarding Documentation**).
The full description of these features is in this file's Git history before 2026-11-25.

## Development

```sh
npm ci
npm run check      # syntax check of every entry point
npm test           # node --test, 678 tests
npm run package    # build the .vsix
```

Source lives in `src/` (extension host, analysers, MCP server), `media/` (webviews), `bin/assessment.cjs` (CLI) and
`plugin/` (Claude Code plugin). Designs are in `docs/superpowers/specs/`.
