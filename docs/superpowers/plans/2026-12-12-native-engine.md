# Native Structure Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the CodeBoarding runtime dependency with a Node engine inside the extension. It writes the same `.codeboarding/analysis.json` (v1), groups code into boxes by flow and package, and labels every relation with what flows across it.

**Architecture:** `src/engine/` turns the existing static analysis (`snapshot.sourceGraph` = `analyze.cjs` for JS/TS plus `polyglot.augment` for Python) into normalised facts. It then finds entry points and their call paths, clusters files into a box hierarchy, aggregates labelled relations, names boxes, and writes v1 JSON (validated by `parseAnalysis`) plus `.architecture-assessment/flows.json`. The extension, Git compare and forecast call `runNativeEngine`. The CodeBoarding fork runner moves to `scripts/baseline/` for thesis runs only.

**Tech Stack:** Node (CommonJS `.cjs`), `node:test`, TypeScript compiler API (already in `analyze.cjs`), system `python3` stdlib helper (already in `polyglot.cjs`), VS Code extension API.

**Spec:** `docs/superpowers/specs/2026-12-12-native-engine-design.md` (approved 2026-12-12).

**Execution (owner's standing policy):**
- Sonnet subagents implement in the isolated worktree `../MasterThesis-native-engine`, on branch `feat/native-engine` cut from `main`.
- Per-task reviews: Sonnet task reviewer.
- Whole-branch review: Antigravity `agy -p … --model gemini-4-neon-medium --sandbox`, read-only. If the Gemini quota is exhausted, the most capable Claude model reviews instead, and that is recorded in the ledger.
- Task 11 (real-repo QA) is run by the controller (Opus).

## Global Constraints

- **No new runtime dependencies.** Allowed: Node built-ins, the `typescript` package already used, and the system `python3` found by `polyglot.interpreter` without the managed-engine branch. No `uv`, language servers, network or CodeBoarding install at run time.
- **Output contract:** `.codeboarding/analysis.json` with `metadata.format_version: "v1"` must pass `parseAnalysis` (`src/cb-analysis.cjs`) unchanged. Do not edit `parseAnalysis` to make output pass.
- **Provenance:** `metadata.generator = "alpha-native@<package.json version>"` (today `alpha-native@0.13.0`).
- **Flows file:** `.architecture-assessment/flows.json` = `{ entries: [{ id, kind, name, file, line }], paths: [{ entry, steps: [{ symbol, file, line, label }] }] }`.
- **Evidence:** every box has ≥1 `key_entities` entry with `reference_file` and `reference_start_line`. Every relation has ≥1 `key_edges` row that resolves to an `edges` entry with sites.
- **Coverage:** every analysed source file appears in exactly one leaf box's `file_methods`. Every other repository file is listed in `metadata.file_coverage_summary.not_analyzed_files` as `{ file, reason }`. Source files of unsupported languages are in both: folder-level leaves (module pseudo-symbol only, no edges) and `not_analyzed_files` with `"not analysed: <Language>"`. This is the spec's folder-level fallback. `analyzed` counts supported files only, so `analyzed + not_analyzed === total_files` still holds.
- **Titles:** no box `name` matches `/\+\s*\d/` (no "+N" file lists). Sibling names are unique.
- **Relation labels:** never empty and never exactly `"calls"` or `"references"`. Format: top callee or route, then `" +K more"` when K further distinct callees cross the same boundary.
- **Licence:** every file porting MIT engine logic starts with `// Ported from CodeBoarding (MIT) © CodeBoarding contributors — <source path> @ 2fbae6b7`. Add an entry to `THIRD_PARTY_NOTICES.md`. Never open or copy the proprietary CodeBoarding extension or viewer.
- **MIT engine source:** read-only via `git -C /Users/cuong/Documents/ChatGPT/codeboarding-engine show research-nollm:<path>`. Never check out or modify that repo.
- **Python helper:** stays stdlib-only, isolated with `-I -S -B`, and never imports project code. No Python means Python files go to `not_analyzed_files` with reason `"not analysed: Python interpreter not found"`.
- **Languages v1:** Python and JS/TS. Every other language's files get reason `"not analysed: <Language>"`, for example `"not analysed: Go"`.
- **Speed (no AI):** a3se (665 files) ≤ 30 s, click ≤ 5 s.
- **Atomic write:** write to a temp file in the same folder, run `parseAnalysis`, then `rename`. On any failure or abort the previous file stays byte-identical.
- **Tests:** `npm test` (`node --test test/*.test.cjs`) and `npm run check` must be green at the end of every task.
- **Commits:** commit by path. Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Use `git -c user.email="$(git log -1 --format=%ae)"`. Never push.

## Review Focus

1. **Repo with no Python files and no `package.json`** (pure Go or Rust): the engine must still write a valid analysis with folder-level boxes. Every file goes to `not_analyzed_files` with its language reason, the engine does not throw, and the map opens. Test in Task 7.
2. **Huge single-module package** (click's `core.py` is about 3 000 lines; a package of 17 files in one folder): level 0 must still give 5–9 boxes by call cohesion, not one box. Test in Task 4.
3. **Abort mid-run** (the user cancels the progress notification): no partial `analysis.json` and no stray temp files. The previous analysis stays. Test in Task 7.
4. **A repo with an existing official CodeBoarding analysis:** Open Map shows it with the "CodeBoarding" provenance label and never overwrites it silently. Analyze asks before replacing it. Tests in Task 8.
5. **Unresolvable calls everywhere** (dynamic code, `getattr`, untyped JS): there are no invented edges. Boxes still form from package structure and imports, and the unresolved count is reported in `metadata`. Test in Task 5.

---

### Task 1: Facts adapter

**Files:**
- Create: `src/engine/facts.cjs`
- Create: `test/fixtures/native-engine/pyapp/` (see Step 1)
- Create: `test/fixtures/native-engine/tsapp/` (see Step 1)
- Test: `test/engine-facts.test.cjs`

**Interfaces:**
- Consumes: `sourceGraph(root, pythonOptions, { signal })` from `src/snapshot.cjs`; `listWorkspaceFiles(root)` from `src/project-tree.cjs`.
- Produces:
  ```
  collectFacts(root, { signal, python } = {}) -> Promise<Facts>
  Facts = {
    root,
    files: Map<file, { file, language: 'python'|'typescript'|'javascript', hash, lineCount, module }>,
    shallow: Map<file, { file, language, lineCount }>,   // unsupported-language source files, folder level only
    symbols: Map<id, { id, file, name, qualifiedName, kind: 'module'|'class'|'function'|'method', start, end, hash, owner: id|null }>,
    calls: [{ from: id, to: id, file, line, column, callee }],
    imports: [{ fromFile, toFile, line }],
    routes: [{ method, path, symbol: id|null, file, line }],
    unresolvedCalls: number,
    notAnalysed: [{ file, reason }],
    totalFiles: number,
    warnings: string[] }
  symbolKey(file, qualifiedName) -> string
  ```
  - `symbolKey` is a 12-char base64url SHA-1 prefix of `file + '#' + qualifiedName`.
  - `module` is the file path without its extension, with `/` turned into `.` (`src/click/core.py` → `src.click.core`).
  - Every analysed file has exactly one `kind: 'module'` pseudo-symbol (`qualifiedName = module`, `start = 1`, `end = lineCount`). Module-level calls use it as `from`.
  - `hash` is the SHA-256 hex of the symbol's source lines.

- [ ] **Step 1: Write the fixtures.**
  - `pyapp/`:
    - `pyproject.toml` with `[project.scripts] pyapp = "pyapp.cli:main"`.
    - `pyapp/__init__.py` with `__all__ = ["Command"]` and `from .core import Command`.
    - `pyapp/cli.py`: `@command()` decorated `main()` calling `Command().run()`.
    - `pyapp/core.py`: `class BaseCommand` with `invoke()`, plus `class Command(BaseCommand)` with `run()` calling `self.make_context()` then `self.invoke()`, and `make_context()` returning `Context()`.
    - `pyapp/context.py`: `class Context` with `parse_args()`.
    - `pyapp/decorators.py`: `def command()`.
    - `README.md`.
    - `tool.go`, a one-line Go file.
  - `tsapp/`:
    - `package.json` with `"bin": { "tsapp": "bin/cli.js" }`.
    - `bin/cli.js` with `require.main === module` calling `run()`.
    - `src/server.ts`: an Express-style `app.get('/orders', listOrders)`.
    - `src/orders.ts` with `listOrders` calling `repo.findAll()`.
    - `src/repo.ts` with `findAll`.
- [ ] **Step 2: Write failing tests** in `test/engine-facts.test.cjs`:
  - `collectFacts(pyapp)`:
    - `files` has the 5 `.py` files;
    - `notAnalysed` contains `{ file: 'tool.go', reason: 'not analysed: Go' }`, and `shallow` has `tool.go`;
    - `README.md` and `pyproject.toml` are in `notAnalysed` with reason `'not source'`;
    - each `.py` file has one module symbol;
    - `Command.run` exists with `kind: 'method'` and `start <= end`;
    - `totalFiles === files.size + notAnalysed.length`.
  - `collectFacts(tsapp)`: `listOrders → findAll` is in `calls` with `callee: 'findAll'` and a line > 0.
  - With `python: '/nonexistent'` and PATH set to empty: every `.py` file's reason is `'not analysed: Python interpreter not found'`, and the function does not throw.
  - `.codeboardingignore` containing `pyapp/decorators.py` makes that file's reason `'ignored'`. `.architecture-assessment/ignore` works the same way. Glob lines follow gitignore basics: `*`, `**`, trailing `/`.
- [ ] **Step 3: Run** `node --test test/engine-facts.test.cjs`. Expected: FAIL, `Cannot find module '../src/engine/facts.cjs'`.
- [ ] **Step 4: Implement `collectFacts`.**
  - Map `sourceGraph` nodes and edges: `call` → calls, `import` → imports, `route` → routes. The callee is the target node `label`. Column is 0 when unknown.
  - Pass `{ python }` only. Never pass `engine`.
  - When `listWorkspaceFiles` rejects (no Git, for example a materialised tree), fall back to a recursive walk that skips `.git` and `node_modules`.
  - Language names for reasons come from an extension table (`.go` Go, `.rs` Rust, `.java` Java, `.kt` Kotlin, `.cs` C#, `.cpp/.cc/.h/.hpp` C++, `.rb` Ruby, `.php` PHP, `.swift` Swift). Any other file gets `'not source'`.
- [ ] **Step 5: Run** the file's tests. Expected: PASS. Then run `npm test`. Expected: all green.
- [ ] **Step 6: Commit** `src/engine/facts.cjs`, `test/engine-facts.test.cjs` and `test/fixtures/native-engine/` with message `Native engine: normalised facts from the existing analyzers`.

### Task 2: Python call resolution (inheritance, constructor-typed locals, super)

**Files:**
- Modify: `src/polyglot.cjs` (the `resolve` function inside `appendPython`, about line 593, and the inspector if new facts are needed)
- Test: `test/polyglot.test.cjs`

**Interfaces:**
- Consumes: nothing new.
- Produces: more `kind: 'call'` edges in `augment` output. There is no API change. `coverage.unresolvedCalls` drops by the number newly resolved.

These are the resolution rules the MIT engine's `static_analyzer/engine/edge_builder.py` and `call_graph_builder.py` apply and `polyglot` lacks. Read both files first (Global Constraints, MIT engine source).

- [ ] **Step 1: Write failing tests** in `test/polyglot.test.cjs`, using the Task 1 `pyapp` fixture:
  - `self.invoke()` inside `Command.run` resolves to `BaseCommand.invoke`. This is an inherited method; the class base is resolved within the project, and lookup follows the bases left to right, depth first.
  - In `x = Context(); x.parse_args()`, the call resolves to `Context.parse_args`. This is a local variable assigned from a project class constructor, within the same function.
  - `super().invoke()` resolves to the base method.
  - A call on an unknown receiver (`obj.thing()` where `obj` is a parameter without an annotation) stays unresolved and increments `unresolvedCalls`.
- [ ] **Step 2: Run** `node --test test/polyglot.test.cjs`. Expected: the 3 new resolution tests FAIL and the unresolved test PASSes.
- [ ] **Step 3: Implement.** Extend `resolve` with:
  - base-class lookup, with a depth cap of 12 and cycle guard;
  - a per-function map from local name to the resolved constructor class, built from the `assignments` facts the inspector already emits; add `value` to the facts if it is missing;
  - `super()` handling.
  Add the MIT attribution comment above the new block.
- [ ] **Step 4: Run** `node --test test/polyglot.test.cjs`, then `npm test`. Expected: PASS, all green.
- [ ] **Step 5: Commit** with message `Python calls: inherited methods, constructor-typed locals, super()`.

### Task 3: Entry points and call paths

**Files:**
- Create: `src/engine/entries.cjs`
- Test: `test/engine-entries.test.cjs`

**Interfaces:**
- Consumes: `Facts` (Task 1).
- Produces:
  ```
  findEntries(facts) -> Promise<Entry[]>
  Entry = { id, kind: 'route'|'cli'|'main'|'decorator'|'export', name, file, line, symbol: id|null }
  tracePaths(facts, entries, { maxDepth = 8 } = {}) -> { paths: Path[], reach: Map<entryId, Set<file>> }
  Path = { entry: entryId, steps: [{ symbol: id, file, line, label }] }
  ```
  - Entry `id` = `kind + ':' + file + ':' + line`.
  - Both functions are pure apart from reading files under `facts.root`.

- [ ] **Step 1: Write failing tests** in `test/engine-entries.test.cjs`:
  - `pyapp` entries include:
    - `{ kind: 'cli', name: 'pyapp' }`, from `[project.scripts]`, pointing at `cli.main`;
    - `{ kind: 'decorator', name: 'command' }` on `cli.main`;
    - `{ kind: 'export', name: 'Command' }`, from `__all__`.
  - A file with `if __name__ == "__main__":` gives `kind: 'main'` at that line. Add a fixture file `pyapp/__main__.py` for this.
  - `tsapp` entries include:
    - `{ kind: 'cli', name: 'tsapp', file: 'bin/cli.js' }`, from `package.json` `bin`;
    - `{ kind: 'main' }` for `require.main === module`;
    - `{ kind: 'route', name: 'GET /orders' }`.
  - `tracePaths` on `pyapp`:
    - the path from the `cli` entry has steps in call order `main → run → make_context …`;
    - each step label is the callee name;
    - `reach.get(cliEntry.id)` contains `pyapp/core.py` and `pyapp/context.py`.
  - A call cycle (`a → b → a`) terminates, and the path has no repeated symbol.
- [ ] **Step 2: Run** `node --test test/engine-entries.test.cjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
  - **Python decorators:** regex on the lines directly above a symbol's `start`. Recognise `@<name>.(command|group|get|post|put|patch|delete|route|websocket)` and `@command`/`@group`; the entry name is the decorator's last identifier.
  - **Console scripts:** `setup.cfg` `console_scripts` and `setup.py` `entry_points` are matched by regex only and never executed.
  - **Paths:** BFS from the entry symbol over `calls`, up to depth 8, with no revisits. `reach` = the files of every reached symbol. The saved `Path` is the BFS-tree branch that reaches the most distinct files; ties break lexically by symbol id.
- [ ] **Step 4: Run** the test file, then `npm test`. Expected: PASS, green.
- [ ] **Step 5: Commit** with message `Native engine: entry points and call paths`.

### Task 4: Clustering into a box hierarchy

**Files:**
- Create: `src/engine/cluster.cjs`
- Test: `test/engine-cluster.test.cjs`

**Interfaces:**
- Consumes: `Facts`; `reach` from `tracePaths`.
- Produces:
  ```
  clusterFiles(facts, reach, { min = 5, max = 9, leafMax = 12 } = {}) -> Cluster[]
  Cluster = { id, files: string[], children: Cluster[] }
  ```
  - `id` is a stable short string. Its leaves partition exactly `[...facts.files.keys(), ...facts.shallow.keys()]`. Shallow files have no edges, so they group by directory only.

Read the MIT engine's `static_analyzer/clustering/service.py` and `names/{frontier,replay,inventory}.py` first, and port the trie, frontier and replay mechanics.

**Algorithm.** The thresholds beyond the defaults are the builder's call.

1. **Build a directory trie** over the analysed files. Single-child directory chains are collapsed (as the project tree does).
2. **Weight file pairs:**
   - call edges count 1.0 each;
   - import edges count 0.5;
   - flow cohesion adds 0.5 for each entry whose `reach` contains both files.
3. **Frontier:** start with the trie root's children.
   - While the frontier has fewer than `min` units, split the largest unit that is a directory into its children.
   - A unit that is one directory of files with no subdirectories splits with step 4.
   - Stop when nothing can split.
4. **Splitting a flat directory** uses deterministic greedy modularity agglomeration (Clauset–Newman–Moore) over its files. Start from singletons, merge the pair with the best ΔQ, and stop when ΔQ ≤ 0 and the count is ≤ `max`. Ties break by lexically smallest file.
5. **Too many units:** while the frontier has more than `max` units, merge the smallest unit into the sibling it shares the most weight with. Ties go to the sibling in the same parent directory, then lexically.
6. **Recurse:** every frontier unit with more than `leafMax` files becomes a parent, and steps 3–5 run inside it. Units with `leafMax` files or fewer become leaves.

- [ ] **Step 1: Write failing tests** in `test/engine-cluster.test.cjs`, with synthetic `Facts` built in the test:
  - **Partition:** a 40-file repo across 3 top directories gives a top level of length between 5 and 9 inclusive. Every file appears in exactly one leaf.
  - **Flat folder:** 17 files in one folder, made of 4 tightly-calling groups with sparse links between them, gives 4–9 top clusters, and each tight group sits whole in one cluster.
  - **Cohesion:** two files with no direct edge, both in one entry's reach, land in the same leaf when their folder splits.
  - **Determinism:** running twice on the same input gives deep-equal output, and so does shuffling the input order.
  - **Tiny repo:** a 3-file repo gives 1–3 leaves with no empty clusters and does not throw.
- [ ] **Step 2: Run** `node --test test/engine-cluster.test.cjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** with the MIT attribution header.
- [ ] **Step 4: Run** the test file, then `npm test`. Expected: PASS, green.
- [ ] **Step 5: Commit** with message `Native engine: flow-aware clustering (ported trie/frontier, CNM split)`.

### Task 5: Relations, labels and edges

**Files:**
- Create: `src/engine/relations.cjs`
- Test: `test/engine-relations.test.cjs`

**Interfaces:**
- Consumes: `Facts`; `Cluster[]` (Task 4).
- Produces:
  ```
  buildRelations(facts, clusters) -> { edges: EdgeRow[], rootRelations: Relation[], scoped: Map<clusterId, Relation[]> }
  EdgeRow = [fromSymbolId, toSymbolId, [[line, column], …], callee]   // unique per symbol pair
  Relation = { src_id, dst_id, relation, is_static: true, key_edges: [[fromId, toId, callee], …] }   // ≤ 5 key_edges
  relationLabel(crossings) -> string
  ```
  - `crossings` = `[{ callee, route? }]`.

Scoping must match `parseAnalysis`:
- root `components_relations` hold relations between **leaf** ids;
- each parent's `components_relations` hold relations between its **direct children**.
After composing (Task 7), `analysis.undeclared` must be 0.

- [ ] **Step 1: Write failing tests** in `test/engine-relations.test.cjs`:
  - `relationLabel` values:
    - `[{ callee: 'make_context' } ×3, { callee: 'invoke' }]` → `'make_context +1 more'`;
    - `[{ callee: 'x', route: 'POST /orders/place' }]` → `'POST /orders/place'`;
    - an import-only crossing `[{ importOf: 'pyapp.core' }]` → `'imports pyapp.core'`;
    - a result is never `'calls'` and never empty.
  - On `pyapp` facts with hand-made clusters:
    - every call edge between different leaves appears in `edges` and is covered by a root relation between those leaves;
    - for each parent, the child relations cover cross-child edges;
    - `key_edges` length is ≤ 5 and every row exists in `edges`.
  - **Unresolved-heavy input** (Review Focus 5): with facts that have zero calls but import edges, relations come from imports. No `edges` rows are invented: rows are only emitted for real calls, and import-only relations carry `key_edges: []`.
    - First check that `parseAnalysis` accepts an empty `key_edges`. It is validated as an array, so it does; assert this in the test.
- [ ] **Step 2: Run** `node --test test/engine-relations.test.cjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
  - Route crossings come from `facts.routes`, matched to the edge's target symbol.
  - The top callee is chosen by count, with lexical ties.
- [ ] **Step 4: Run** the test file, then `npm test`. Expected: PASS, green.
- [ ] **Step 5: Commit** with message `Native engine: flow-labelled relations`.

### Task 6: Deterministic names

**Files:**
- Create: `src/engine/names.cjs`
- Test: `test/engine-names.test.cjs`

**Interfaces:**
- Consumes: `Facts`, `Cluster[]`, `Entry[]`.
- Produces: `nameClusters(facts, clusters, entries) -> Map<clusterId, { name, description, keyEntities: [{ qualified_name, reference_file, reference_start_line, reference_end_line }] }>`

**Rules:**
- **Anchor symbol:** the symbol with the highest number of incoming calls from outside the cluster (ties lexical). If no symbol is called from outside, use the first entry in the cluster, then the largest class.
- **Name:**
  - With an entry in the cluster: `"<Humanised entry name> entry (<file basename>)"`. Use the first entry by kind priority cli > route > main > decorator > export, then lexically.
  - Otherwise, a cluster that equals one whole directory gets that directory path, for example `"backend/app/repository"`.
  - Otherwise: `"<Humanised anchor> (<dominant file basename>)"`, for example `"Command (core.py)"`. Humanised means splitting snake_case and CamelCase, with the first letter upper case.
- **Description:** `"<F> files · <S> functions"`, plus `" · entry points: a, b"` when there are any, plus `" · most used: x, y, z"` (top 3 anchors).
- **Key entities:** the top 3 anchors with file and lines.
- **Uniqueness:** a duplicate sibling name gets `" — <first differing file basename>"` appended.

- [ ] **Step 1: Write failing tests** in `test/engine-names.test.cjs`:
  - On `pyapp`, the cluster holding `core.py` is named `'Command (core.py)'`, and the cluster holding `cli.py` with its entry is named `'Pyapp entry (cli.py)'`.
  - No name matches `/\+\s*\d/`.
  - Siblings are unique, including a forced collision case.
  - Every cluster has ≥1 key entity with a file and a positive line.
- [ ] **Step 2: Run** `node --test test/engine-names.test.cjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test file, then `npm test`. Expected: PASS, green.
- [ ] **Step 5: Commit** with message `Native engine: deterministic box names`.

### Task 7: Writer, orchestrator and CLI

**Files:**
- Create: `src/engine/index.cjs`
- Modify: `bin/assessment.cjs` (add a `structure` command)
- Test: `test/engine-run.test.cjs`

**Interfaces:**
- Consumes: Tasks 1, 3, 4, 5 and 6; `parseAnalysis` from `src/cb-analysis.cjs`.
- Produces:
  ```
  runNativeEngine(root, { signal, onProgress, python, outputDir, naming } = {}) -> Promise<{ analysis, flows, stats }>
  ```
  - **Output location:** writes to `outputDir ?? <root>/.codeboarding`, as `analysis.json`. Writes `flows.json` to `<root>/.architecture-assessment/` when `outputDir` is unset, or into `outputDir` when it is set.
  - **`naming`:** an optional `async (levels) => Map<clusterId, { name, description }>` used by Task 9. Unknown ids are ignored, and missing ids keep their deterministic names.
  - **`stats`:** `{ ms, files, boxes, edges, unresolvedCalls }`.
  - **Generator name:** `GENERATOR` = `'alpha-native@' + require('../../package.json').version`, exported.
- CLI: `node bin/assessment.cjs structure <dir> [--json]` prints `stats` and the generator.

**Metadata written:**
- `format_version: 'v1'`
- `generator`
- `generated_at` (ISO)
- `repo_name` (root basename)
- `unresolved_calls`
- `file_coverage_summary`:
  - `total_files`
  - `analyzed`
  - `not_analyzed`
  - `not_analyzed_by_reason`: `{ reason: count }`
  - `not_analyzed_files`: `[{ file, reason }]`

**Components:**
- each component carries `component_id`, `name`, `description`, `key_entities`, `can_expand` (`children.length > 0`) and `components`;
- leaves carry `file_methods` (the symbol ids of their files, module pseudo-symbols included);
- parents carry `components_relations`.

`files[file] = { methods: { qualifiedName: [start, end, kind, hash, id] }, content_hash }`.

- [ ] **Step 1: Write failing tests** in `test/engine-run.test.cjs`:
  - **Contract:** `runNativeEngine(copyOf(pyapp))` writes a file that `parseAnalysis` accepts; `composeUnified` on it gives `undeclared === 0`; and `metadata.generator === GENERATOR`.
  - **Coverage:** every analysed file is in exactly one leaf; `not_analyzed_files` contains `tool.go` and `README.md`; `analyzed + not_analyzed === total_files`.
  - **Flows:** `flows.json` matches the shape in Global Constraints, and `entries` contains the `cli` entry.
  - **No supported language** (Review Focus 1):
    - a temp repo with `cmd/main.go`, `pkg/util.go` and `README.md` gives a valid analysis with ≥1 folder-level box holding the Go files as module pseudo-symbols; all three files are in `not_analyzed_files`, the Go ones with `'not analysed: Go'`; the run does not throw;
    - a repo with only `README.md` writes `components: []`, and `parseAnalysis` accepts it. The empty-map view is checked in Task 8.
  - **Abort** (Review Focus 3): when the signal aborts after the facts stage (via the `onProgress` hook), the run rejects with `AbortError`. A pre-existing `analysis.json` is byte-identical afterwards, and there are no `*.tmp` files in the folder.
  - **Validation failure:** a stubbed composer that produces an invalid document causes a rejection, and the previous file is kept.
  - **`naming`:** a stub returning `{ id: { name: 'X' } }` plus an unknown id gives `X` for that box and deterministic names elsewhere.
  - **CLI:** `structure` on `pyapp` exits 0 and prints the generator.
- [ ] **Step 2: Run** `node --test test/engine-run.test.cjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
  - Progress messages, in order: `'Reading code'`, `'Finding entry points'`, `'Grouping into boxes'`, `'Linking boxes'`, `'Writing the map'`.
  - Call `signal?.throwIfAborted()` between stages.
- [ ] **Step 4: Run** the test file, then `npm test` and `npm run check`. Expected: PASS, green.
- [ ] **Step 5: Commit** with message `Native engine: v1 writer, flows.json, structure CLI`.

### Task 8: Extension wiring, provenance label, baseline move

**Files:**
- Modify: `src/extension.cjs`, about lines 19–50 (engine resolver), 120–200 (`analyzeCodeBoarding`) and 1018–1060 (commands).
- Modify: `src/unified-tab.cjs`, about lines 225–235: the missing analysis now auto-runs.
- Modify: `src/cb-at-commit.cjs`: the default runner becomes native.
- Modify: `src/polyglot.cjs`, about lines 376–382: remove the managed-engine Python branch.
- Modify: `media/unified-view.js`: provenance label.
- Modify: `package.json`: command titles, deprecations, removed commands.
- Move: `src/cb-engine.cjs` → `scripts/baseline/cb-engine.cjs` and `src/engine-setup.cjs` → `scripts/baseline/engine-setup.cjs` (`git mv`).
- Create: `scripts/baseline/run-baseline.cjs`
- Modify: `THIRD_PARTY_NOTICES.md`
- Test:
  - `test/cb-at-commit.test.cjs`
  - `test/unified-tab.test.cjs`
  - `test/unified-view.test.cjs`
  - `test/cb-engine.test.cjs` and `test/engine-setup.test.cjs`: update the require paths to `../scripts/baseline/…`
  - `test/engine-activation.test.cjs`

**Interfaces:**
- Consumes: `runNativeEngine` and `GENERATOR` (Task 7).
- Produces:
  - **`provenance(metadata)`**, exported from `src/unified-tab.cjs`, returns:
    - `'Alpha native <version>'` when `generator` starts with `alpha-native@`;
    - `'CodeBoarding'` otherwise.
    The map posts it as `structureSource` with the unified payload.
  - **`analysisAt(root, commit, { runEngine = nativeRunner, … })`:** `nativeRunner(temp, { signal, outputDir, onProgress })` calls `runNativeEngine(temp, { signal, outputDir, onProgress })`. The cache key uses `GENERATOR` in place of `engineRevision`.
  - **`run-baseline.cjs <repo> <outDir> --engine <fork checkout>`:** runs the fork with `--no-llm --safe-static` through `scripts/baseline/cb-engine.cjs` and copies `analysis.json` into `outDir`.

- [ ] **Step 1: Write failing tests.**
  - `test/unified-tab.test.cjs`:
    - `provenance({ generator: 'alpha-native@0.13.0' }) === 'Alpha native 0.13.0'`;
    - `provenance({ codeboarding_version: 'x' }) === 'CodeBoarding'`;
    - with no `analysis.json`, `refresh` calls an injected `runNative` once, and then publishes a unified map instead of `unified-missing`;
    - a run failure publishes `unified-missing` with the error message;
    - an existing CodeBoarding file (Review Focus 4) is loaded as is, `runNative` is **not** called, and `structureSource === 'CodeBoarding'`.
  - `test/unified-view.test.cjs`: the map renders `Structure: Alpha native 0.13.0` in the level header area (element `#structure-source`). With `components: []`, the view shows "No supported source files to group (only <reasons>)" instead of an empty canvas.
  - `test/cb-at-commit.test.cjs`: the default runner is native, and an analysis at a commit of the `pyapp` fixture repo (a temp `git init`) parses with `generator` `alpha-native@…`.
  - `test/engine-activation.test.cjs`: no command or require references `cb-engine.cjs` or `engine-setup.cjs` from `src/`. Assert by reading `src/*.cjs` text.
- [ ] **Step 2: Run** the four test files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - **Analyze command (`analyzeCodeBoarding`):**
    - It runs `runNativeEngine` inside the same progress or cancel wrapper, titled `'Analyzing structure (local, no AI)'`.
    - Before writing over an analysis whose generator is not `alpha-native@`, it asks: `"Replace the existing CodeBoarding analysis with Alpha's native analysis?"`, a modal with a `Replace` button.
    - On success it keeps today's post-steps (running-system layer, reload tabs).
  - **Command changes (`package.json`):**
    - Rename the analyze command's title to `Analyze Structure`, keeping the command id.
    - Remove `setUpEngine` and `resetEngine`, including their registrations.
    - Mark `codeboardingEngine`, `codeboardingLlm` and `codeboardingExecutable` with `deprecationMessage: "Ignored since 0.14: Alpha Architecture uses its native engine."`.
  - **Compare and forecast:** remove `engineFor` and `setEngineResolver` usage. `branchComparison` callers stop passing `engine`, and `mcp.cjs:710` stops passing it too.
  - **`THIRD_PARTY_NOTICES.md`:** add a CodeBoarding (MIT) section listing `src/engine/cluster.cjs` and the `polyglot.cjs` resolution block.
- [ ] **Step 4: Run** `npm test` and `npm run check`. Expected: all green.
- [ ] **Step 5: Run** `grep -rn "cb-engine\|engine-setup\|runCodeBoarding" src/ media/`. Expected: no matches.
- [ ] **Step 6: Commit** with message `Wire the native engine; CodeBoarding runner moves to scripts/baseline`.

### Task 9: AI box naming (consent, CLI or agent link)

**Files:**
- Create: `src/engine/ai-names.cjs`
- Modify:
  - `src/extension.cjs` (Analyze command: naming choice)
  - `src/mcp.cjs` (tools `get_naming_facts` and `post_box_names`)
  - `src/level-explain.cjs` (export the request-file helpers if they are not already reusable)
- Test: `test/engine-ai-names.test.cjs`, `test/mcp.test.cjs`

**Interfaces:**
- Consumes:
  - `runNativeEngine({ naming })` (Task 7);
  - `askAgent` from `src/agent-request.cjs`;
  - `selectEngine` and the `runEngine` CLI runner as used in `unified-tab.cjs:570`;
  - the request-file pattern of `writeExplainRequest` and `readExplanation`.
- Produces:
  ```
  namingFacts(levels) -> { facts, boxes }
  validateNames(answer, boxes) -> Map<clusterId, { name, description }>
  namingPrompt({ facts, boxes }) -> string
  NAMES_SCHEMA
  ```
  - `levels` is the per-parent list of clusters with deterministic names, key entities, entry names and relation labels. It contains no source code.
  - `validateNames` drops unknown ids, names longer than 60 characters, and names that match `/\+\s*\d/`.

- [ ] **Step 1: Write failing tests:**
  - `namingFacts` on the `pyapp` result holds only names, paths, symbol names, entry names and labels. No fact text contains a newline, `'def '`, `'function '` or `'return '`.
  - `validateNames` drops an unknown id, a `'+2 files'` name and a 61-character name.
  - The MCP `get_naming_facts` and `post_box_names` round trip by key mirrors the `get_level_facts` and `post_explanation` tests.
  - The extension test (`test/engine-activation.test.cjs` style) asserts that:
    - the Analyze QuickPick has the items `Local names (no AI)` and `Name boxes with AI`;
    - choosing AI shows the consent modal `"Name boxes with <Claude>? Sends <N> facts (box, file and function names, entry points, arrow labels). No source code."` before any request;
    - declining falls back to local names.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The agent link goes first, as in `explainWithAgent`. When no agent takes it, the CLI runs behind the modal, with one call covering all levels.
  - Results carry `via: 'agent'|'cli'`.
  - `metadata.naming` = `'ai:<engine>'` or `'local'`. The map's provenance label appends `" · names by AI"` when the value is not `'local'`.
- [ ] **Step 4: Run** `npm test` and `npm run check`. Expected: all green.
- [ ] **Step 5: Commit** with message `Native engine: AI box naming through consent, agent link or CLI`.

### Task 10: Speed guard

**Files:**
- Modify: `src/engine/*` (only when needed)
- Test: `test/engine-run.test.cjs` (add a perf test)

**Interfaces:** none new. A per-file symbol cache keyed by content hash (`<root>/.architecture-assessment/cache/native-symbols.json`) is added **only** if Step 2 fails.

- [ ] **Step 1: Add a test** that generates a synthetic repo of 600 Python plus 100 TS files in a temp folder, each with 5 functions and cross-calls, and asserts that `runNativeEngine` finishes in under 20 s on the dev machine. The 20 s budget leaves headroom under the 30 s target for a3se.
- [ ] **Step 2: Run** `node --test test/engine-run.test.cjs`. If it passes, commit the test alone. If it fails, profile with `--cpu-prof` and fix the hottest stage. CNM is the likely suspect: use a heap of ΔQ values instead of a full rescan. Re-run.
- [ ] **Step 3: Commit** with message `Native engine: speed guard`.

### Task 11: Real-repo verification and QA (controller-run)

**Files:**
- Create: `/Users/cuong/Documents/Master Thesis/evaluation/codeboarding-twin/2026-12-<dd>-native-engine/` containing `notes.md`, screenshots, the `stats` JSON and the baseline outputs.

- [ ] **Step 1: Run the CLI.** Run `node bin/assessment.cjs structure <repo> --json` on fresh copies of:
  - a3se: `/private/tmp/claude-501/s/644148814623/scratchpad/archify-run/a3se`, with `.codeboarding/` removed first;
  - click: `…/archify-run/click`;
  - the extension repo itself.

  Expected:
  - a3se ≤ 30 s and click ≤ 5 s;
  - `parseAnalysis` passes for all three.
- [ ] **Step 2: Check quality against spec §Verification 3, writing each check in `notes.md`:**
  - click level 0 shows the command path (decorators → `Command.main` → `Context`/parsing → invoke) as boxes or labelled edges;
  - a3se level 0 separates the API client, API routes, domain and repository, Neo4j and the advisor;
  - no "+N" titles;
  - no `"calls"` labels.

  If a check fails, file the cause as a ledger ruling and fix it in the owning task's module, with a test, before continuing.
- [ ] **Step 3: Real VS Code QA.** Package the vsix and install it into the QA profile (`$Q/vsc`) with no CodeBoarding extension installed. Then:
  - Open Map on a3se and on click with no `.codeboarding` folder. Expected: it auto-runs and shows the map with `Structure: Alpha native 0.13.x`.
  - Open Map on a repo that has an official analysis. Expected: the label reads `CodeBoarding`.
  - Run Analyze. Expected: the replace prompt appears; choosing Cancel keeps the file.

  Screenshots go into the evidence folder. Leave Workspace Trust and AI-consent dialogs for the owner; never approve them.
- [ ] **Step 4: Baseline.** Run `node scripts/baseline/run-baseline.cjs <repo> <evidence>/baseline/<repo>` for a3se and click, and record the box counts side by side in `notes.md`.
- [ ] **Step 5: Commit** the evidence in the thesis repo, by path, with message `QA evidence: native structure engine`.
