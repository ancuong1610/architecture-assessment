# Native structure engine: design

Date: 2026-12-12 · Status: approved by owner ("Ok", 2026-12-12) · Supersedes the runtime dependency set up in `2026-11-27-codeboarding-twin-design.md`.

## Intent

"Best of both worlds" was always meant as *learn from CodeBoarding*, never *depend on it*. Today the Architecture map needs `.codeboarding/analysis.json` from one of two sources:
- the official CodeBoarding extension: the a3se QA file since 2026-11-27 came from `codeboarding_pro` 0.14.3;
- an external checkout of our fork, `ancuong1610/CodeBoarding` branch `research-nollm`, run with `uv` and Python 3.12 plus per-language language servers (`src/cb-engine.cjs`, `src/engine-setup.cjs`).

The owner wants **our own engine inside Alpha Architecture**, built from their MIT engine's ideas and code where useful. Users should install nothing extra, and the tool should work on any repository, not just web apps.

A second reason is quality. On the hands-on trial (`master-thesis/evaluation/archify-trial/2026-12-12/notes.md`), CodeBoarding grouped click into file clusters joined by "calls" edges, even with AI naming. Archify drew the call path a reader wants (`Command.main` → `Context` → `_parse_args` → … → your function) with edges that say what flows. The owner prefers Archify's presentation.

## Goals

1. **Native engine.** A Node module inside the extension produces the structural analysis the map needs. No Python, `uv`, language servers, network or CodeBoarding install is needed at run time.
2. **Same contract.** It writes `.codeboarding/analysis.json` in the existing v1 format that `parseAnalysis` (`src/cb-analysis.cjs`) validates. The unified model, Architecture tab, contradictions, Git compare, forecast, project tree and MCP keep working unchanged.
3. **Better boxes.** Boxes are grouped by what the code does: entry points and the call paths from them, cohesive call clusters and package structure, rather than by file-name words alone.
4. **Flow edges.** Every relation carries a label that says what flows: the called function, the route, or the data passed, for example "make_context", "POST /orders/place", "kwargs". The label never stops at a bare "calls".
5. **Evidence.** Every box and relation points to file:line (`key_entities`, edge sites), as today.
6. **AI naming through our own channel.** Box names and descriptions come from Claude via the `claude` CLI (the user's subscription). The existing consent dialog is used, and the AI is labelled as AI. Without AI, names are deterministic (see 3c).
7. **Languages in v1:** Python and JS/TS, reusing `src/polyglot.cjs` (TypeScript compiler, Python `ast`).

## Non-goals

- Languages other than Python and JS/TS in v1. Repos in other languages fall back to the folder level from the project tree, with an honest "not analysed: <language>" note.
- A full Archify-style flow *view* is not in this spec. This spec delivers the data (entry points, paths, labelled edges) and keeps the current Architecture rendering. The flow view is a follow-up spec.
- Removing the CodeBoarding fork from the thesis. It stays as the **baseline** for before/after measurement, run only by thesis scripts.

## Anti-goals (failure even if it "works")

- A box or edge without a file:line source.
- Silently dropping files. Every source file is either in a box or listed as outside the map with a reason, as today's coverage summary does.
- Copying code from the proprietary CodeBoarding extension or viewer. Only the MIT engine may be used, with attribution.
- Slower than about 30 s on a3se (665 files) without AI.

## Approaches considered

| | What | Trade-off |
|---|---|---|
| A. Vendor the Python engine | Ship the fork inside the extension | Still needs Python, `uv` and language servers. Not native, and it keeps the weak grouping. |
| **B. Port to Node (chosen)** | Rebuild the static analysis plus clustering in Node on top of `polyglot.cjs`, porting the engine's algorithms where they help | No external runtime, and we own the grouping. Each language needs its own reader, so v1 has two languages. |
| C. Keep the fork as an optional "deep mode" | B by default, the fork for other languages | Rejected for the extension because it reintroduces the dependency. Kept only as the thesis baseline. |

## Design

### 1. Pipeline (`src/engine/`, new folder)

```
inventory → symbols → call graph → entry points → clusters → relations → names → analysis.json (v1)
```

**a. Inventory.** Reuse the `polyglot.cjs` and `snapshot.cjs` file walk, excludes and size limits. Honour `.codeboardingignore` for continuity, plus `.architecture-assessment/ignore` if present.

**b. Symbols.** Read functions, methods and classes with start/end lines, content hash and a stable id. This fills `files[*].methods` as `[start, end, type, hash, id]`. Python uses `ast`, run through the existing embedded Python helper in `polyglot.cjs`, which uses the system `python3` that the current snapshot path already needs. JS/TS uses the TypeScript compiler.
- *Checked 2026-12-12:* the helper (`PYTHON_INSPECTOR` in `polyglot.cjs`) is stdlib-only and runs isolated with `-I -S -B`; it never imports project code.
  - Today it prefers the managed engine's Python 3.12 (`polyglot.cjs:377`), which goes away with this spec. Its fallback is the first `python3.14` … `python3.10`, then `python3`, found on PATH.
  - The macOS `/usr/bin/python3` stub, which opens an install dialog, must stay avoided.
  - With no usable Python, the Python files are listed as "not analysed: Python interpreter not found".

**c. Call graph.**
- Resolve call sites to symbols: TS through the type checker; Python through imports, `self.`/`cls.` method lookup and module attributes, porting the resolution rules from the engine's `static_analyzer/engine/edge_builder.py` and `call_graph_builder.py`.
- Unresolved calls are counted, not guessed.
- Each edge records site (file:line) and callee name.

**d. Entry points.** These are new compared with CodeBoarding:
- HTTP routes (already detected by `polyglot.cjs`);
- CLI entry points (`[project.scripts]`, `console_scripts`, `if __name__ == "__main__"`, `bin` in `package.json`);
- framework decorators (`@click.command`, `@app.get`, …);
- package `__init__` exports.

**e. Clusters.** Port the engine's ideas: file-leaf clusters, unit links, and the name trie with frontier and replay from `static_analyzer/clustering/`. Then add flow cohesion: files that sit on the same entry-point call path are pulled together. Package boundaries cap a cluster. The hierarchy is
- level 0: about 5–9 boxes;
- children: sub-clusters, the same as today's `can_expand`.

**f. Relations.** Aggregate call edges between clusters. The label is the most frequent callee or route crossing the boundary, for example "make_context", "POST /orders/place", "+3 more". `key_edges` keep the sites.

**g. Names.**
- *Deterministic default:* the dominant package, module or entry name, for example "Command processing (core.py)". The rule must never produce "+2" file lists as a title.
- *With consent:* one `claude` CLI call per level, given only the facts (symbols, paths, entry points, labels), returns name and description per box. Facts are validated like `validateExplanation`: unknown ids are dropped.

**h. Writer.** Emit v1 JSON (`metadata.format_version: "v1"`, `file_coverage_summary`, `components`, `components_relations`, `files`) and check it with `parseAnalysis` before an atomic write. On failure the previous file stays.

### 2. Extension wiring

- `runCodeBoarding` call sites (`src/extension.cjs` around line 159, and `src/unified-compare.cjs` for revision trees) switch to `runNativeEngine(root, { signal, onProgress, llm })`.
- `cb-engine.cjs` and `engine-setup.cjs` leave the runtime path and move to `scripts/baseline/` for thesis runs.
- The settings `codeboardingEngine`, `codeboardingLlm` and `codeboardingExecutable` are deprecated, ignored and documented.
- Git compare and forecast run the native engine on each revision's tree; the extracted-tree logic stays as is.
- Provenance: `metadata.generator = "alpha-native@<version>"`. The map footer shows which engine produced the analysis, so an old CodeBoarding file is visible as such.

### 3. Licence

Ported algorithms keep an MIT header citing `CodeBoarding (MIT) © CodeBoarding contributors`, with an entry in `THIRD_PARTY_NOTICES.md`. No code comes from the proprietary extension or viewer.

## Verification (definition of done)

1. **Contract:** `parseAnalysis` accepts native output for a3se, click and the extension repo itself. The full `npm test` stays green.
2. **Coverage:** every analysed source file appears in exactly one leaf box or in the outside-the-map list with a reason.
3. **Quality, judged against Archify's click diagram and the official a3se analysis:**
   - click level 0 shows the command path (decorators → `Command.main` → `Context` / parsing → invoke) as boxes or labelled edges;
   - a3se level 0 separates the apps' API client, API routes, domain and repository, Neo4j and the advisor;
   - no title is a "+N" file list;
   - no relation label is only "calls".
4. **Speed:** a3se without AI in 30 s or less; click in 5 s or less.
5. **Real VS Code QA:** Open Map on a3se and click with no CodeBoarding installed and no `.codeboarding` folder present. Screenshots go in `master-thesis/evaluation/codeboarding-twin/<date>-native-engine/`.
6. **Thesis baseline:** the same repos run through the fork via `scripts/baseline/`, with results stored next to the native ones.

## Calls made while writing this (owner can override)

- **Where the flow data lives.** Entry points and paths go to `.architecture-assessment/flows.json`, with `{ entries: [{ id, kind, name, file, line }], paths: [{ entry, steps: [{ symbol, file, line, label }] }] }`. They are not put into the v1 JSON, so the v1 contract stays exactly as `parseAnalysis` validates it.
- **Output path.** The output stays at `.codeboarding/analysis.json` in v1 so that every consumer keeps working. Renaming the folder belongs in the flow-view follow-up.
- **An existing analysis from the official tool or the fork is never overwritten silently.**
  - Open Map uses whatever file is present and shows its generator in the footer.
  - Running "Analyze" writes native output, after the same confirmation used today for re-running.
  - With no file present, Open Map runs the native engine automatically, since it is static and local.
- **AI naming consent.** Naming reuses the "Explain this level" consent path in `level-explain.cjs` and `agent-request.cjs`. If the agent link is connected, the packet goes to the agent; otherwise the `claude` CLI is used behind the native modal.

## Left to the builder

- Exact clustering thresholds and the cohesion weight.
- Label wording rules beyond the examples.
- Module split inside `src/engine/`.
- Whether to cache per-file symbols by content hash (recommended, since Git compare runs the engine twice).
