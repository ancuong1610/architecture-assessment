# Reference

[← Back to the README](../README.md)

- [How it works](#how-it-works)
- [Settings](#settings)
- [Command line](#command-line)
- [Agent tools (MCP)](#agent-tools-mcp)
- [Privacy](#privacy)
- [Documents the map reads](#documents-the-map-reads)
- [Limitations](#limitations)
- [Other commands](#other-commands)

## How it works

```
repository ──static analysis──▶ facts (imports, calls, routes, DB/LLM calls, stores, tests)
                                   │
                                   ▼
                     native engine: boxes, call flows, health
                                   │
                     optional AI pass: names, roles, sentences
                                   │   (checked against the facts; never adds an arrow)
                                   ▼
   .codeboarding/analysis.json + .architecture-assessment/ ──▶ VS Code map
                                                          └──▶ MCP server ──▶ coding agent
```

- **Static analysis.** TypeScript and JavaScript use the TypeScript compiler API; Python uses the standard-library
  AST.
- **Native engine.** It groups files into boxes, traces call flows from entry points (routes, CLI commands, `main`,
  the public API), and computes health. It writes `analysis.json` in CodeBoarding's v1 format, so maps made by
  CodeBoarding can still be opened.
- **Without AI** the map is complete: box names come from code and folder names. AI only improves the wording.
- **Updates.** About two seconds after a save, only the changed files are placed again. Boxes keep their IDs and AI
  names when at least 80% of their files are the same. More than 25% changed files triggers a full rebuild.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `architectureAssessment.claimsEngine` | `claude` | The AI CLI used for Explain, folder sentences and Forecast: `claude` or `codex`. |
| `architectureAssessment.claudeExecutable` | `claude` | Path to the Claude Code CLI if VS Code cannot find it. |
| `architectureAssessment.codexExecutable` | `codex` | Path to the Codex CLI. |
| `architectureAssessment.updateOnSave` | `true` | Refresh the map after you save a code file. |
| `architectureAssessment.pythonExecutable` | *(empty)* | Python used for analysis. Empty means it is found on PATH. |
| `architectureAssessment.codeboardingExecutable` | `codeboarding` | The official CodeBoarding CLI, used only by **Generate Map With CodeBoarding**. |

`codeboardingEngine` and `codeboardingLlm` are ignored since 0.14.

## Command line

```sh
node bin/assessment.cjs structure <repo> [--full]                            # boxes, flows, health
node bin/assessment.cjs health    <repo> [--format markdown|json]            # health report
node bin/assessment.cjs readiness [repo] [--json]                            # readiness across code, docs and tests
node bin/assessment.cjs model     <repo> [--engine claude|codex] [--no-llm]  # build the running-system model
node bin/assessment.cjs review    <repo> --base main [--format markdown|json] # architecture change report
node bin/assessment.cjs pr-report <repo> --base main [--output report.md]    # Markdown + Mermaid for a pull request
node bin/assessment.cjs snapshot  <repo> [--base main]                       # raw graph as JSON
node bin/assessment.cjs serve     <repo>                                     # MCP server (used by the plugin)
node bin/assessment.cjs --help
```

## Agent tools (MCP)

The Claude Code plugin in `plugin/` starts the MCP server and adds these tools: `get_overview`, `get_component`,
`get_element`, `get_dependencies`, `get_changes`, `compare_branches`, `focus_view` and `readiness`. Hooks record which files each
agent turn touched; **Last turn** on the map shows them.

## Privacy

| Action | What leaves your computer |
|---|---|
| Analyze, browse, health, compare, rules-based Forecast, CLI with `--no-llm` | Nothing. |
| Explain this box or level | After you confirm: numbered facts (names, kinds, counts, file paths, one-line document summaries). No source code, no document text. |
| Folder sentences (Project tab) | Runs on its own when a signed-in AI CLI is installed: folder and file names, the map's roles, and README first sentences. No source code. |
| Forecast with AI | After you confirm (the dialog shows the request size): the branch's planning evidence from docs, issues and tests, with the map's facts. No code excerpts. |
| `model` with AI (CLI) | Code excerpts and document text per box, at most 40 requests per full build, listed in a consent dialog first. |

Everything goes through the AI CLI you chose, with your own account. The extension stores no key and no model.

## Documents the map reads

The map reads Markdown under `docs/` and at the repository root, package READMEs, module arrows in PlantUML under
`docs/`, and known agentic harness outputs. It reads at most 400 documents, up to 2 MiB each and 32 MiB in total, and
skips symlinks and dependency folders. Dot-folders `.specify`, `.kiro`, `.github` and `.cursor` are walked only for the
harness paths below.

| Harness | Detected by | Files read (kind) |
|---|---|---|
| SpecKit | `.specify/` or `specs/*/spec.md` | `.specify/memory/constitution.md` (rules), `specs/*/spec.md` (spec), `specs/*/plan.md` (plan), `specs/*/data-model.md`, `specs/*/research.md`, `specs/*/quickstart.md`, `specs/*/contracts/**/*.md` (design), `specs/*/tasks.md` (tasks) |
| Kiro | `.kiro/` | `.kiro/steering/*.md` (rules), `.kiro/specs/*/requirements.md` (spec), `.kiro/specs/*/design.md` (design), `.kiro/specs/*/tasks.md` (tasks) |
| Superpowers | `docs/superpowers/` | `docs/superpowers/specs/*.md` (spec), `docs/superpowers/plans/*.md` (plan) |
| BMAD | `.bmad-core/` or `docs/prd.md` | `docs/prd.md` (spec), `docs/architecture.md` (design), `docs/stories/*.md` (tasks) |
| ADR | `docs/adr/`, `doc/adr/`, `adr/`, `docs/decisions/` | `*.md` in those folders (design) |
| Agent rules | file present | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` at any depth, `.github/copilot-instructions.md`, `.cursor/rules/*.md(c)` (rules) |

**Reading order** (applied before the 400-file cap, then sorted by path): rules (0) → spec (1) → design (2) → plan (3) →
root/`docs/` README (4) → other `docs/` or root Markdown (5) → package README (6) → tasks (7) → PlantUML (8).

- A directory catalog row attaches to the highest box that lies wholly inside the folder it describes.
- A README summary attaches to the deepest box with the same folder.
- Each attached claim keeps its `doc:line` and a status: *holds*, *contradicted*, *not built* or *unchecked*.
  Nothing is attached without a path.

## Limitations

- **Static analysis only.** Dynamic dispatch, framework wiring, reflection and runtime configuration can hide real
  calls.
- **Languages.** TypeScript, JavaScript and Python only. Other languages appear as folders marked "not analysed".
- **Health is a hint.** "Possibly unused" can be wrong for code reached through `getattr`, string configuration or
  templates, so each finding says why it may be wrong.
- **AI wording** depends on the model and can change between runs. Structure and evidence do not.
- **Size.** Very large repositories may be analysed only in part. Django 5.1 (about 2,800 files) takes about seven
  seconds.
- **Older maps.** Maps made by CodeBoarding have no file or function levels and no health.

## Other commands

These earlier tools are still in the Command Palette but are not part of the main workflow: **Architecture History**,
**Open Change Review**, **Extract Intent Claims from Docs**, **Pull Request Dashboard** (needs the GitHub CLI), and the
CodeBoarding commands (**Generate Map With CodeBoarding**, **Open CodeBoarding Analysis**, **Compare CodeBoarding
Exports**, **Render CodeBoarding Documentation**).
