<div align="center">

# Alpha Architecture

**See what your coding agent built, at the level you think in.**

A VS Code extension that turns any repository into a layered architecture map,
where every box and arrow points back to the code that proves it.

[Download the latest release](https://github.com/ancuong1610/architecture-assessment/releases/latest) ·
[User guide](docs/user-guide.md) ·
[Reference](docs/reference.md) ·
[Changelog](CHANGELOG.md)

![Level 0 of a real project: the user, two React apps, a FastAPI backend, Neo4j and Ollama, with labelled flows and a details panel](docs/images/semantic-map-columbus.jpg)

</div>

---

## Why

Coding agents write code faster than people can read it. A file tree or an import graph does not tell you what
changed in the *system*: which service now talks to which store, or what a new flow carries.

Alpha Architecture rebuilds that picture on demand and keeps it honest.

- **Code is the backbone.** Boxes and arrows come from static analysis. AI may name and explain them. It never
  invents a relation.
- **Evidence or nothing.** Every arrow links to the `file:line` that creates it. What cannot be checked is shown as
  unchecked, never as fine.
- **One map for you and your agent.** The same model is available to Claude Code through MCP, so you both talk
  about the same boxes.

## Three tabs

| | |
|---|---|
| **Project** | The real folder tree, with one plain sentence per folder and a short description of the whole project. Open a folder to see its files; click a file to open it. |
| **Architecture** | Level 0 is the running system: users, apps, services, data stores and external systems, joined by labelled flows (HTTP, database, LLM, files, events). **+** opens a box, down to files and functions drawn as a numbered call sequence. A health score and an optional AI explanation sit beside each box. |
| **Git** | Two branches side by side, with the boxes and flows each one adds, changes or removes. **Forecast** predicts the architecture a branch is planning, from its docs and tests, before the code exists. |

## Highlights

- **Fast and local.** The built-in engine maps a repository in about a second, on your computer, without AI.
- **Up to ten levels deep.** Box levels first, then files, then functions, and every level is capped at 12 boxes so
  it stays readable.
- **Health.** Long functions, package cycles, possibly unused code and unused imports, each with a link to the line.
- **Stays current.** The map updates about two seconds after you save, and boxes keep their place and names.
- **AI where it helps.** *Explain this box*, folder sentences and *Forecast with AI* run in the background through
  the Claude Code CLI you already use. No source code is sent, and Explain shows its token cost first.
- **Agent link.** A Claude Code plugin exposes the map as MCP tools: `get_overview`, `get_component`,
  `compare_branches`, `focus_view` and more.

## Get started

1. Download `architecture-assessment-<version>.vsix` from the
   [latest release](https://github.com/ancuong1610/architecture-assessment/releases/latest).
2. In VS Code, run **Extensions: Install from VSIX…** and pick the file.
3. Open a repository you cloned with Git and **trust** the folder.
4. Click **Architecture** in the status bar, then **Analyze repository**.

**You need:** VS Code 1.95 or later and Git. Python repositories also need `python3` on your PATH. For the AI
features, install the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) and sign in once.

New here? The [user guide](docs/user-guide.md) walks through the first five minutes and lists fixes for common
problems.

## Privacy

| You do | What leaves your computer |
|---|---|
| Analyze, browse, compare branches, health | Nothing. |
| Explain this box, Forecast with AI | Only after you confirm: facts from the map (names, counts, file paths, one-line doc summaries), sent to your own AI CLI. No source code. |
| Project tab folder sentences | When a signed-in AI CLI is installed: folder and file names and README first sentences. No source code. |

The extension stores no API key. It writes only to `.architecture-assessment/` and `.codeboarding/` in the opened
repository. Delete them to reset. Details are in the [reference](docs/reference.md#privacy).

## Supported languages

TypeScript, JavaScript and Python are analysed in full. Other languages show up as folders marked "not analysed".
The [limitations](docs/reference.md#limitations) section says what static analysis can miss.

## Project status

Research prototype (v0.15.1), built for a Master thesis on architecture-centric feedback in agentic software
development. Tested on macOS with VS Code 1.95 and later, with 1394 automated tests.

## Develop

```sh
git clone https://github.com/ancuong1610/architecture-assessment.git
cd architecture-assessment
npm ci
npm test            # node --test
npm run check       # syntax check of every entry point
npm run package     # build the .vsix
```

To try a change without installing it, run
`code --extensionDevelopmentPath="$PWD" /path/to/a/repo`. The code layout and design notes are in
[docs/](docs/README.md).

## Credits

The structure engine derives parts of its approach from [CodeBoarding](https://github.com/CodeBoarding/CodeBoarding)
(MIT). Layout uses [elkjs](https://github.com/kieler/elkjs) (EPL-2.0). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
