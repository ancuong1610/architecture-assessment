# User guide

[← Back to the README](../README.md)

- [Your first five minutes](#your-first-five-minutes)
- [Project tab](#project-tab)
- [Architecture tab](#architecture-tab)
- [Git tab](#git-tab)
- [Use it with Claude Code](#use-it-with-claude-code)
- [If something looks wrong](#if-something-looks-wrong)

## Your first five minutes

| Tab | Do this first | You get |
|---|---|---|
| **Project** | Open it. The folder tree appears at once. | One sentence per folder. AI writes the first three levels, and deeper folders when you open them. |
| **Architecture** | Click **Analyze repository** if no map is shown. Take the **?** tour once. | Level 0, the running system. **+** on a box opens it. |
| **Git** | Pick two branches, or click a branch in the graph. | Both architectures side by side, changed boxes marked. |

## Project tab

- **Project description.** It is taken from the project's README. When there is none, a short sentence is written
  from the scan, without AI.
- **Folder tree.** Chains of single folders are shown on one row, such as `backend/src/cct`. Each row says what the
  folder is for, and the links under it show which README or document the sentence is based on.
- **Files.** Files appear as tree rows under their folder, sorted after subfolders. Each file row shows a one-line
  description from its own docstring or header comment when present, or written by AI from its name and top-level
  symbols. Files in the first three levels are preloaded, and deeper folders are explained when you open them. Click a
  file to open it in the editor.
- **Rewrite.** Asks the AI to write every sentence again. Folders that are not described yet are written the next
  time you open them.

## Architecture tab

### What this code does (Features)

The collapsible **What this code does** rail on the left lists the main runtime features discovered from examples,
tests, entry points and public methods. It shows the top 12 by rank, with a search box and **Show all** when more
exist.

- **Click a feature** to open its sequence diagram in the canvas. The header shows the feature name, a link to its entry
  symbol, the step and file counts, and **Back to map**.
- **Point at code to see its features.** Selecting a file, folder or box shows **Part of these features** at the top of
  the **Info** panel. Clicking a feature opens its sequence with that file highlighted.
- **Jump from the editor.** Right-click inside any function (or use the Command Palette) and run **Alpha Architecture:
  Show features through this function**. The Architecture tab opens the feature that calls that function with the step
  highlighted, or traces directly from that function if no feature reaches it.
- When no feature can be found automatically, the rail offers **Trace from a function…**.

### Levels

| Level | What it shows |
|---|---|
| **Level 0** | The running system: users, apps, services, data stores and external systems, with labelled flows. |
| **Inside a box** | Its components, with only the main arrows. **Arrows → All** shows every relation. |
| **Inside a file** | Its functions, hooks, classes and methods as a sequence: each call is a numbered arrow, in the order it happens. Click a name to open the code. |

Arrows scale in thickness with call count, and hovering an arrow shows its count and label. Click an arrow to see the
`file:line` that creates it. Use Back, Forward, the breadcrumb, **Fit**, Backspace, Alt+← and Alt+→ to move around.

### Structure and Meaning views

Use the **Structure / Meaning** switch in the toolbar to change perspectives. Your choice is remembered per workspace,
and the switch hides while a feature sequence is open.

- **Structure** shows folders and files exactly as they sit on disk, with no AI text. Folder headers show the folder
  name and file count, and file cards show a one-line docstring. Click **+** on a folder to expand it in place; click a
  file to open it and inspect its features, dependency counts, symbols, imports and callers in the **Info** panel.
- **Meaning** groups files into named architecture boxes for a high-level overview.
- When a repository has no docs, the Architecture tab opens in **Structure** by default and says so in the caption.

### Trace from anywhere

Click **Trace…** in the toolbar to pick any function, method or class from the codebase. Detected entry points appear at
the top, and you can type to filter by name or file. Picking a symbol draws a sequence diagram of the calls reachable
from it (up to depth 8), with one lifeline per file. **Trace…** works in both Structure and Meaning views.

### Info panel

The **Info** panel on the right shows the repository overview when nothing is selected, or the selected file's or box's
details. In the repository view, the top card shows Health and Readiness at a glance, followed by a short description
and folded sections you can open when needed. For a selected file or box, **Part of these features** appears first,
followed by its role, connections, documents, tests, **Open code**, and **Explain this box**. Drag its left edge to
make it wider.

Healthy cards stay clean with no green dots; only boxes scoring under 80 show a small amber (50–79) or red (< 50)
warning triangle naming the main finding. The **Info** panel also shows three status marks for a selected box:

| Mark | Filled means | Notes |
|---|---|---|
| **I** intent (circle) | A document, README or catalog entry describes the box. | A thick red ring means a document contradicts the code. |
| **C** code (square) | The box has analysed files. | Dimmed means outside the running system. |
| **P** proof (diamond) | At least one test file targets the box. | It does not mean the tests pass. |

### Health and Readiness

The compact badge above the map shows the Health ring and three dots for Readiness. Click it to jump to the at-a-glance
card in the **Info** panel.

- **Health** is a 0 to 100 ring gauge; higher means fewer risks. Open the **Health details** fold to see long functions
  (over 150 lines), package cycles, possibly unused code and unused imports. Each finding links to its line and says
  why it may be wrong. Add paths to `.healthignore` to leave them out.
- **Readiness** is a three-segment bar for **Code**, **Docs** and **Tests**, coloured green (ok), amber (thin) or red
  (missing). Click a segment to see its evidence and how to improve it. Clicking **Docs** also shows the document
  reading order.

### Explain this box

**Explain this box** and **Explain this level** write a short summary in the background, with a running clock and a
**Cancel** button. The first time, a dialog shows the estimated tokens and what will be sent. The answer shows the
tokens actually used.

- Only numbered facts built from the map are sent: names, counts, file paths and one-line document summaries. No
  source code and no document text.
- Every sentence cites its facts. A sentence without a valid citation is removed.
- **Copy question for your agent** gives you a ready prompt for a deeper look in your own coding agent.

### Comparing on the map

**Compare with** puts another branch or analysis on the map. Boxes are marked green (added), amber (changed) or red
(removed). **Swap** flips before and after; **Stop comparing** returns to your working copy.

## Git tab

- **Branches.** Every local and fetched branch, with ahead and behind counts, authors, files, the boxes it touches,
  and real merge conflicts.
- **Side by side.** Base and head architectures with the changes between them. Each mark says how strong its claim
  is: *Added*, *Removed*, *Moved*, *Changed: N files*, *tests only*, or *Depends on changed code*.
- **Show on the architecture map** opens the same comparison in the Architecture tab, at the highest level where the
  change is visible.
- **Open diff** opens VS Code's diff of the two commits.

### Forecast

Forecast shows a branch as it will look once its *planned* work is built, before the code exists. It reads the
branch's new docs, specs, issues and tests. The rules-based forecast is free and instant; **Forecast with AI** asks
your AI CLI for a better guess. Predicted boxes and arrows are dashed, and each cites its evidence.

Use it to check a plan or an early pull request: does the planned change land in the box you expect? **What is
Forecast? → Show me how, step by step** walks you through it on your own branches.

## Use it with Claude Code

```sh
cd /path/to/your/repo
claude --plugin-dir /path/to/architecture-assessment/plugin
```

Then ask, for example: *"Use the architecture tools to show me Level 0 and focus the view on the backend."* The map
in VS Code follows the agent's focus, and the box you select is visible to the agent on its next turn.

## If something looks wrong

| You see | Do this |
|---|---|
| **"not a Git repository"** in the Git tab | Open a folder you cloned with `git clone`, not a ZIP download. If the folder you opened holds exactly one clone, the Git tab finds it by itself; with several, it lists them. |
| **Only folders, no Level 0** | Click **Add the running system (apps, services, databases)** on the Architecture tab. |
| **Explain or Forecast is greyed out** | Install the Claude Code CLI, run `claude` once in a terminal to sign in, then reload the window. |
| **A Python repository draws an empty map** | Make sure `python3` is on your PATH, or set `architectureAssessment.pythonExecutable`. |
| **Folders say "not described yet"** | Open them; the sentence is written on demand. Or click **Rewrite**. |
| **The map looks stale** | Save a file, or run **Analyze Structure** from the Command Palette. |
