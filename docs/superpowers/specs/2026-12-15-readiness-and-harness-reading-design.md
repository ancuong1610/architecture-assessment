# Repository readiness and harness-aware reading — design

Date: 2026-12-15 · Owner approved scope "A + B" the same day · Status: approved for implementation

## Why

The map is only as good as what a repository gives it. In the supervisor meeting (2026-12-14) we named three layers
a repository needs before the semantic map can be trusted:

1. **Code + docstrings** (core) — the code, and the intent its own comments state.
2. **Docs + git** — written intent (README, specs, plans) and the commit history. Agentic harnesses
   (SpecKit, superpowers, Kiro, BMAD, ADRs, agent rule files) produce this layer as a side effect.
3. **Tests + examples** — proof that the code does what the docs say.

The more layers are present, the better the outcome (the "slope" from poor to better outcome). Two problems today:

- **A.** The map never tells the user which layers are missing, so on a code-only repository (the supervisor's
  SampleLib) it presents a confident semantic map that is wrong.
- **B.** The document reader (`src/doc-structure.cjs` `docKind`) reads only `.md` at the root, under `docs/`, or
  named `README.md`. SpecKit's `specs/<n>-<feature>/spec.md|plan.md|tasks.md`, `.specify/memory/constitution.md`,
  Kiro's `.kiro/specs/*`, nested `AGENTS.md` and similar are skipped, so applying SpecKit made the map worse, not
  better. Reading order is alphabetical within two buckets, so under the 400-file cap the important files can be cut.

## Goals

- **A — Readiness check.** A deterministic, no-AI report of the three layers for the open repository, shown at the
  top of the Architecture tab and returned by the CLI and MCP. Each layer: `ok`, `thin` or `missing`, the evidence
  (counts and example paths), and one plain hint on how to fill it. When the docs layer is `missing` or `thin`, the
  semantic view says plainly that its labels are guesses from code.
- **B — Harness-aware reading.** Known harness outputs are detected, read, and read first. The reading order is
  explicit, documented, and shown in the readiness detail ("Read first: constitution.md, 3 specs, 3 plans…").

## Non-goals

- No AI calls for readiness. No new views (structural view, file-level Project tab and Git progress are later work:
  C, D, E).
- No running tests or measuring coverage; we count test files only.
- We do not install or recommend one harness over another; the hint names SpecKit as one example.

## A. Readiness

New module `src/readiness.cjs`, pure function over an inventory plus a small amount of file reading:

```
readiness(root, { inventory, git }) -> {
  version: 1,
  layers: [
    { id: 'code',  label: 'Code + docstrings', status, evidence: { sourceFiles, documentedFiles, ratio, examples[] }, hint },
    { id: 'docs',  label: 'Docs + git',        status, evidence: { intentDocs, harness: [ids], commits, examples[] }, hint },
    { id: 'tests', label: 'Tests',             status, evidence: { testFiles, sourceFiles, ratio, examples[] }, hint }
  ],
  outcome: 'good' | 'partial' | 'poor',   // good = all ok; poor = docs or tests missing; else partial
  readingOrder: [{ file, kind, harness }]  // first 20 of the ordered list from B
}
```

Rules (exact values):

- **Code + docstrings.** Source files = the languages the engine analyses. A file is *documented* when it has a
  module docstring/header comment or at least one doc comment on a function/class: Python `"""`/`'''` docstring;
  JS/TS/Java/Kotlin/C#/PHP `/** … */`; Go/Rust/Swift `//`/`///` line directly above a `func`/`fn`/`type`/`struct`.
  Read at most the first 64 KiB of at most 2,000 source files. `ok` ≥ 50 % documented, `thin` 10–50 %, `missing`
  < 10 %. Status is never worse than `thin` while source files exist; `missing` only means "no docstrings", and the
  label says so.
- **Docs + git.** Intent docs = files the reader in B accepts, excluding a root README under 20 non-blank lines.
  `ok` when a harness is detected or ≥ 3 intent docs and ≥ 10 commits; `thin` when only a README or < 10 commits;
  `missing` when no intent doc at all. No `.git` → commits 0, evidence says "not a git repository".
- **Tests.** Test files = files in a folder matching the existing `TEST_FOLDER` regex or named
  `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `*_test.go`, `*Test.java`. `ok` ratio ≥ 0.2 test/source, `thin`
  > 0, `missing` 0.
- **Hints** (plain English, one line): code — "Add docstrings to public functions; the map uses them as intent.";
  docs — "Write down what the code is for: a README section per module, or a spec-first workflow such as SpecKit.";
  tests — "Add tests; the map uses them as proof that a box does what its docs claim."

Surfaces:

- **Architecture tab:** a one-line strip above the Health strip: `Readiness: Code ✓ · Docs ✗ · Tests ~` with the
  outcome word. Click opens a small panel: each layer, its evidence, its hint, and the reading order. Same style as
  the Health strip (light theme).
- **Semantic caveat:** when docs is `missing`, the level caption reads "No docs found — box names and descriptions
  are guessed from code." (`thin`: "Few docs found — some names are guessed from code.").
- **CLI:** `alpha readiness [dir] [--json]`. **MCP:** tool `readiness` with the same JSON.
- Computed on analysis and cached beside `health.json` as `.architecture-assessment/readiness.json`.

## B. Harness-aware reading

New module `src/harness-profiles.cjs` exporting `PROFILES` and `classifyDoc(file) -> { kind, harness, rank } | null`.
`docKind` in `src/doc-structure.cjs` accepts everything `classifyDoc` accepts (keeping today's rules), and the loader
sorts candidates by `rank`, then path, before applying `MAX_FILES`.

Profiles (detection marker → files read):

| Harness | Detected by | Files (kind) |
|---|---|---|
| SpecKit | `.specify/` dir or `specs/*/spec.md` | `.specify/memory/constitution.md` (rules), `specs/*/spec.md` (spec), `specs/*/plan.md` (plan), `specs/*/data-model.md`, `specs/*/research.md`, `specs/*/quickstart.md`, `specs/*/contracts/**/*.md` (design), `specs/*/tasks.md` (tasks) |
| Kiro | `.kiro/` dir | `.kiro/steering/*.md` (rules), `.kiro/specs/*/requirements.md` (spec), `.kiro/specs/*/design.md` (design), `.kiro/specs/*/tasks.md` (tasks) |
| Superpowers | `docs/superpowers/` | `docs/superpowers/specs/*.md` (spec), `docs/superpowers/plans/*.md` (plan) |
| BMAD | `.bmad-core/` or `docs/prd.md` | `docs/prd.md` (spec), `docs/architecture.md` (design), `docs/stories/*.md` (tasks) |
| ADR | `docs/adr/`, `doc/adr/`, `adr/`, `docs/decisions/` | `*.md` in those (design) |
| Agent rules | file present | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` at any depth, `.github/copilot-instructions.md`, `.cursor/rules/*.md(c)` (rules) |

Rank (lower is read first): rules 0 · spec 1 · design 2 · plan 3 · root/`docs/` README 4 · other `docs/` markdown 5 ·
package README 6 · tasks 7 · uml 8. Dot-folders `.specify`, `.kiro`, `.github`, `.cursor` are walked only for these
paths; `SKIP` is unchanged otherwise. Limits (400 files, 2 MiB, 32 MiB) are unchanged.

What the existing parsers do with the new files is unchanged (catalog tables, README paragraphs, use-case steps);
the AI intent extraction already reads whatever the loader returns. This change is about *which* files and *in what
order*.

## Testing

- `test/readiness.test.cjs`: fixture repos for code-only (SampleLib shape), README-only, SpecKit, full; exact statuses
  and outcome; docstring detection per language; no `.git`.
- `test/harness-profiles.test.cjs`: `classifyDoc` table for every row above; ranks; a non-harness path returns null.
- `test/doc-structure.test.cjs`: a SpecKit fixture's `specs/001-x/spec.md` and `.specify/memory/constitution.md` are
  read; with > 400 candidates the rules/spec files survive the cap.
- Webview: readiness strip renders three marks, caveat text appears when docs is missing.

## Left to the builder

Exact CSS, the panel layout, and where the readiness computation hooks into the analysis pipeline (next to
`health.json` is the expected place).
