# Changelog

Downloads are on the [releases page](https://github.com/ancuong1610/architecture-assessment/releases).

## Unreleased

- The older screens (Project Guide, Change Review, Architecture History, Evidence and Requirements, Pull Request Dashboard) are hidden from the Command Palette. The `architectureAssessment.showOldViews` setting brings them back.
- A health score that belongs to one file or box now names it, so it is not read as the project score.
- On a narrow canvas the step-through no longer covers its diagram, and the legend no longer covers the search bar.
- A call path no longer stops at a local callback: `self` inside it resolves, and handing the callback on counts as using it.
- A library that imports a Bluetooth, serial or USB package now shows that device as an outside box, with the import line as proof.
- A box with one coordinating file is now named after it, not after the busiest part it uses.
- A `README.rst` now gives the project description and counts as documentation.
- Git tab: a repository without recognised apps or services now compares its folders, not one "Project" box, and
  boxes without arrows wrap instead of sitting in one long row.
- A dark look on every tab when VS Code uses a dark theme.
- Architecture map, Meaning view: each top-level box has its own colour, and its arrows take that colour.
- Pointing at an arrow lights it, runs its dashes towards the arrowhead and says that an arrow shows which side calls
  or uses which, not the direction of data.

## 0.15.1 (2026-12-14)

- The Git tab finds the clone inside the opened folder, or says which folder to open.
- The Project tab describes a project without a root README, from a README in a subfolder or from the scan, without
  AI.

## 0.15.0 (2026-12-14)

- A light, paper-like look on every tab.
- **Explain this box** runs in the background and shows its token count.
- Inside a box, files and functions are drawn as a numbered call sequence; clicking a file opens its code.
- The Project tab lists files and writes deeper folder sentences when you open them.
- Git tab: **Forecast with AI**, a "What is Forecast?" guide and a step-by-step tour.

## 0.14.1 (2026-12-14)

- On a fresh clone, Level 0 shows the running system right away instead of raw folders.

## 0.14.0 (2026-12-13)

- Native structure engine: the extension draws the map itself, without CodeBoarding (a3se in under a second, Django
  5.1 in about seven seconds).
- Health: long functions, package cycles, possibly unused code and unused imports, with `file:line` links and the
  change between branches.
- The map updates two seconds after a save, and boxes keep their place and AI names.
- Up to ten levels: box levels, then file and function levels.
- CLI: `pr-report` writes Markdown and Mermaid for a pull request.

## 0.13.0 (2026-12-12)

- Project tab: the folder tree with one sentence per folder.
- Git tab: architecture forecast, and base, head and changes side by side.
- Agent link: Claude Code reads the map, its evidence and forecasts through MCP.

## 0.11.0 to 0.11.1 (2026-11-30)

- Unified map with **Explain this level**, **Ask Claude**, compare with a branch, and data journeys with `file:line`
  per step.
- Claude is the default AI CLI when it is installed; the map remembers what you had open.
