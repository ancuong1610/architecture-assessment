# Architecture Assessment

**See what your coding agent built, at the level you think in.**

Architecture Assessment is a VS Code extension that turns a repository into a layered, evidence-backed architecture
map. It shows the running system first, with the user, apps, services, data stores and external systems, and lets you
drill down to components, files and code. Every arrow is backed by a `file:line` in the code. The map is shared with
your coding agent, so you and the agent talk about the same boxes.

![Level 0 of the Christopher Columbus Travel repository: User, Customer app and Staff app, Backend service, Neo4j and Ollama, with labelled flows and the Backend service details panel](docs/images/semantic-map-columbus.jpg)

*Level 0 of a real project (Christopher Columbus Travel: two React apps, a FastAPI backend, Neo4j and Ollama), built
with AI labels.*

> **Status:** research prototype (v0.10.0), built for a Master thesis on architecture-centric feedback in agentic
> software development. Tested on macOS with VS Code 1.95+. 495 automated tests pass.

---

## Why

Coding agents write code faster than people can read it. A file tree or an import graph does not tell you what changed
in the *system*: which service now talks to which store, or what a new flow carries. Architecture Assessment rebuilds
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
| **Git tab** | Compare a branch with `main` or another branch on the map: what it adds, changes or touches, opened at the right level, with merge conflicts and an optional AI summary. See [Git tab](#git-tab-compare-branches). |
| **Agent integration** | A Claude Code plugin adds MCP tools (`get_overview`, `get_component`, `get_element`, `get_dependencies`, `get_changes`, `compare_branches`, `focus_view`, …). With CodeBoarding analysis, agents can inspect the unified map and publish focus by unified ID. Hooks record which files each agent turn touched, shown with **Last turn**. |
| **CLI** | Everything the map uses is also available as `architecture-assessment model / snapshot / review / serve`. |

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
4. Click **Build architecture map** and choose **Build** (with AI) or **Build without AI**.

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
| `architectureAssessment.claimsEngine` | `codex` | Which CLI the AI steps use: `codex` or `claude`. |
| `architectureAssessment.codexExecutable` | `codex` | Path to the Codex CLI if VS Code cannot find it. |
| `architectureAssessment.claudeExecutable` | `claude` | Path to the Claude CLI. |
| `architectureAssessment.pythonExecutable` | *(empty)* | Python used for analysis. Empty means it is found on PATH. |

Older settings for CodeBoarding and the pull request dashboard are listed under [Other tools](#other-tools).

## Command line

```sh
node bin/assessment.cjs model   <repo> [--engine codex|claude] [--no-llm] [--dry-run]   # build or update the map model
node bin/assessment.cjs snapshot <repo> [--base main]                                  # raw graph as JSON
node bin/assessment.cjs review  <repo> --base main [--format markdown|json]            # architecture change report
node bin/assessment.cjs serve   <repo>                                                 # MCP server (used by the plugin)
node bin/assessment.cjs --help
```

## Limitations

- Static analysis only. Dynamic dispatch, framework wiring, reflection and runtime configuration can hide or change
  real behaviour.
- TS/JS and Python only. Other languages are shown but not analysed.
- AI labels depend on the model and can change between builds. Structure and evidence do not.
- Analysis has size limits, so very large repositories may be analysed only in part.
- The agent's live "push into the open chat" path exists only for the Codex VS Code extension. Claude Code uses the MCP
  plugin.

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
npm test           # node --test, 495 tests
npm run package    # build the .vsix
```

Source lives in `src/` (extension host, analysers, MCP server), `media/` (webviews), `bin/assessment.cjs` (CLI) and
`plugin/` (Claude Code plugin). Designs are in `docs/superpowers/specs/`.
