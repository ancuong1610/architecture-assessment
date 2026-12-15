# Features first — design (F)

Date: 2026-12-15 · From the owner's review of the Structural view the same day · Status: approved direction
("Hãy làm đi")

## Why

We are past the stage of extracting trustworthy facts. The map now shows facts, but it does not help anyone
understand the project: green dots, I/C/P glyphs, `in 0 · out 0`, numbered badges on every arrow. The owner's
question is: *what do we do with what we harvested?* The answer: help the user understand **what the code does at
runtime**, and let a developer who just had an agent build a feature **point at code and watch that feature run**
— a debug console for AI-written code. Our sequence diagram is our strongest asset; it becomes the centre.

On SampleLib the engine's "entries" are 18 class names with one-step paths (`DemoHub`, `DemoHubTimeoutError`,
`HubState`…). That is a list, not features. Real features of a library are the things a user does with it
(connect to a hub, set the light, drive the train), and the best evidence of them is the code that *uses* the
library: examples and tests.

## Goals

### A. Features are the home of the Architecture tab
- A left rail "What this code does" (280 px, collapsible, search box) lists the main runtime features, top 12 by
  rank, then "Show all (N)". Each row: a verb-phrase name, one muted line of description, and "touches N files".
- Clicking a feature shows its **sequence diagram** in the canvas (the existing flow/sequence renderer and
  step-through). Header above it: feature name, entry symbol as a link to code, `Steps n · Files m`, and a
  "Back to map" button.
- When no feature can be found, the rail says so in one line and offers "Trace from a function…".

### B. Feature discovery (`src/features.cjs`, pure, deterministic, no AI)
Candidates, in priority order:
1. **Used by examples and tests.** Calls from files under `example/`, `examples/`, `demo/`, `samples/`, and test
   files, into non-test project code. Each distinct public function/method called is a candidate; keep the caller
   files as "Used in …" evidence. With SpecKit's tests this yields the features the spec describes.
2. **Runtime entries** the engine already detects whose kind is not `api` (HTTP route, CLI, `main`, handlers).
3. **Public methods of exported classes** whose reachable call tree spans ≥ 2 project files or ≥ 3 calls.

Exclude: private (`_x`) and dunder names, exception classes (name ends in `Error`/`Exception` or subclasses one),
enums and plain data classes without outgoing calls, anything under harness dot-folders (`.specify`, `.kiro`,
`.claude`, `.github`, `.cursor`).

Rank: `2 × filesTouched + callDepth + 5 if used in examples + 3 if used in tests`. Ties by name.

Name: first sentence of the symbol's docstring (≤ 60 chars); else humanised: `set_speed` → "Set speed",
`DemoHub.connect` → "Connect (DemoHub)". Description: the rest of the docstring's first sentence, or
"Used in example/demo.py" evidence.

The engine must also stop analysing harness dot-folders (the SpecKit copy shows an entry
`.specify.scripts.bash.markdown_sections`).

### C. Point at code → see the feature
- Info panel, for a selected file, box or symbol: "Part of these features" — clickable feature names; clicking opens
  that feature's sequence with the matching step highlighted. Replaces the current symbol lists as the first thing
  shown.
- Editor command **"Alpha Architecture: Show features through this function"** (editor context menu and command
  palette): finds the function at the cursor, opens the Architecture tab on the feature(s) whose path contains it
  (highlighting the step); if none, traces from that function.

### D. Map perspective as a real switch
A pill toggle switch with a sliding thumb, labels **Structure** (left) and **Meaning** (right), 30 px tall,
`role="switch"` with `aria-checked`, keyboard operable, animated 150 ms. Replaces the two-button group. Lives in the
toolbar next to "Back to map"/the map controls; hidden while a feature sequence is shown.

### E. Declutter (both perspectives)
- **No green dots anywhere.** A healthy box shows nothing. Only a box scoring < 80 shows a small amber (50–79) or red
  (< 50) triangle with a tooltip naming the main finding.
- **No I/C/P glyphs on cards.** They stay in the Info panel only.
- **Structural file cards:** file name + one muted line from its docstring (ellipsis). No `in N · out M` text — fan-in
  and fan-out live in the Info panel.
- **Arrows:** no numbered badges by default. Thickness 1–4 px scales with call count; the count shows on hover.
- **Folder header:** name and "N files" only.
- **Health** appears only in the Info panel's at-a-glance card and the caption badge.

### F. Visible dotted canvas
Dots at ~35 % of the foreground colour, ~1.4 px radius, 24 px grid, moving with pan/zoom; the cytoscape canvas and
compound nodes must be transparent enough for the dots to show between cards.

## Non-goals
No AI in discovery (an optional AI naming pass can come later). No change to the Project and Git tabs.

## Testing
- `features.cjs` on the SampleLib fixture and on a fixture with an `example/` caller: example-used methods rank first;
  error classes and enums are excluded; names come from docstrings; harness dot-folders excluded.
- Webview: rail lists features; clicking shows the sequence and header; Back to map; switch is a `role=switch` that
  toggles perspective; no `.unified-health-dot` and no I/C/P glyph elements on cards; no edge badges until hover.
- Info panel "Part of these features" opens the sequence with the step highlighted.
- Editor command resolves the function at a given position and posts the right message.
