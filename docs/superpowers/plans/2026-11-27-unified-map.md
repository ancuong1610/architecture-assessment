# Unified map: CodeBoarding structure + our runtime, evidence, intent and Git layers

**Spec:** `docs/superpowers/specs/2026-11-27-codeboarding-twin-design.md`. Approved with "best of both worlds" by Daddy,
2026-11-27.

**Execution:** Codex work orders (`codex exec -p deep -s workspace-write`), one task per order. Claude reviews the
real diff and reruns the checks before the next order starts.

## Shape

- **Level 0** is our runtime view, from `.architecture-assessment/model.json`: actor, apps, services, stores,
  externals, and our evidenced flows (`runs`, `http`, `db`, `llm`…).
- **Inside a runtime box** sits CodeBoarding's component tree (`.codeboarding/analysis.json`, format `v1`), restricted
  to that box's folder. It shows the maximal components whose files all lie under the folder.
  - A component that spans several boxes is replaced by its children.
  - A leaf that spans several boxes goes to the box holding most of its files, flagged `split`.
- **Components covered by no runtime box** go under one Level-0 group, "Outside the running system" (id
  `box:@cb-outside`).
- **Without runtime facts** (`meta.runtimeDetected` false), Level 0 is CodeBoarding's root components.
- **Edges:**
  - CodeBoarding relations are `calls` edges, with their label and call sites;
  - our flows keep their evidence; each evidence `file:line` is attributed to the component owning the method that
    contains that line (or the file's owner);
  - when boxes expand, edges are lifted to the deepest visible ancestor of each end.
- **Clean-room rule:** nothing from CodeBoarding's proprietary extension, webview or viewer is opened or copied.
  - The engine is MIT, and the format and the relation-filing rule come from it.
  - Attribution goes in `THIRD_PARTY_NOTICES.md`.

## Global constraints

- Pure modules have no `vscode` import, and come with node:test coverage. New modules are added to `npm run check`.
- The only new dependency is `elkjs` (EPL-2.0), approved by Daddy on 2026-11-27. It is loaded only by the map
  webview.
- No mark without a basis:
  - a component's status, a flow, or an intent line always cites `file:line` or `doc:line`;
  - unknown is shown as unknown.
- The existing views keep working when `.codeboarding/analysis.json` is absent: the old Architecture view is the
  fallback.
- `npm run check && npm test` pass after every task.

## Tasks

### T1. `src/cb-analysis.cjs`: reader and index (pure)
- `readAnalysis(file)` and `parseAnalysis(json)`:
  - check `format_version === "v1"`, with an error that names the faulty field;
  - index files and methods (`[start, end, type, hash, id]`);
  - build the component tree (`parent`, `children`, `depth`, `canExpand`), leaf membership from `file_methods`
    (method ids), and parent membership as the union of the children;
  - `keyEntities`, coverage, metadata.
- Method-level edges come from `edges`: `[src, dst, [[line, col]], description?]`. Call sites are in the caller's
  file.
- Relation filing (the engine rule, `diagram_analysis/analysis_json.py`):
  - for each method edge, take the owner lineages of both ends and find the lowest common ancestor;
  - file the edge under the declared relation between the two children where the lineages diverge (scope = the LCA,
    or the root);
  - attach the edge to that declared relation as `edges`;
  - resolve `key_edges` to `{from, to, label}` with `file`/`line`;
  - count edges with no declared relation as `undeclared`; never invent a relation.
- `ownerOfMethod(id)`, `ownerOfLine(file, line)` (the innermost method span, else the file's owners) and
  `ownersOfFile(file)`.
- Tests: a hand-written fixture with two levels, a cross-scope edge, an undeclared edge, a bad version, a missing
  field.

### T2. `src/unified-model.cjs`: compose and lift (pure)
- `composeUnified({ model, analysis })` implements the shape above. It returns nodes (`id`, `parent`, `kind`, `title`,
  `description`, `files`, `methods`, `canExpand`, `source: 'runtime' | 'codeboarding'`, `split`), relations and flows.
- `visibleGraph(unified, { expanded, selected, mode })`:
  - returns compound nodes and lifted, deduplicated edges;
  - modes are `same-level`, `focused` (the default) and `all`;
  - numbers the edges of the selected node 1…n in a stable order;
  - each lifted edge keeps its underlying relations or flows, with their sites and evidence.
- Tests:
  - the cover rule (whole component, spanning component split into children, split leaf);
  - the outside group;
  - fallback without runtime;
  - lifting through expansion, the three modes, stable numbering.

### T3. Map webview with the CodeBoarding-style interaction (behaviour checks 1–11, 14, 15 of the spec)
- New `media/unified-view.js` and `media/unified.css`; `elkjs` (`lib/elk.bundled.js`) for the layered layout, with
  model order and orthogonal routing.
- Host side: `src/unified-tab.cjs`.
  - It loads `model.json` and `analysis.json`, then sends `visibleGraph` inputs.
  - It handles `open-code(file, line)` after checking the path against the analysis.
  - It reloads when `.codeboarding/analysis.json` changes.
- The Architecture tab uses the unified view when the analysis exists, and the old view otherwise.
- Dev harness `media/unified-harness.html`: the same script, a stubbed `acquireVsCodeApi`, and the data from a JSON
  file. Screenshots come from headless Chrome.

### T4. Engine runner
- Command **Analyze with CodeBoarding engine**, and the setting `architectureAssessment.codeboardingEngine` (the path
  to the engine checkout).
- A consent modal: code excerpts go to the LLM provider configured in `~/.codeboarding/config.toml`, which the
  extension never reads.
- It runs `uv run --directory <engine> codeboarding full --local <repo> --output-dir <repo>/.codeboarding`:
  - with `DO_NOT_TRACK=1` and `CODEBOARDING_TELEMETRY=false`;
  - with progress and cancel;
  - with a readable error when the engine or the key is missing.

### T5. Compare two analyses
- Components are matched by membership (method ids, then file paths), not by name. Statuses are added, modified,
  deleted, unchanged, rolled up to the parents.
- A Changes edge mode, a legend naming both files, Swap, and Stop comparing.

### T6. Git on the unified map
- A branch comparison uses the existing changed-file and changed-line computation (`compareRefs`) and maps it onto
  components and flows of the unified map.
- Each mark keeps its evidence rule and its "why it is here" sentence.

### T7. Intent panel
- Claims from the existing intent pipeline are attributed to components through their element paths.
- An **Intent** section per component: why (decision docs), requires (requirements), rules (agent instructions),
  status, each with `doc:line`.

### T8. Agent tools
- `get_component` and `focus_view` accept unified ids.
- `compare_branches` reports component statuses on the unified map.

## Acceptance
- On A3SE with Daddy's `analysis.json` (2026-11-27) and our `model.json`:
  - Level 0 shows User, the customer app, the staff app, the backend, Neo4j and Ollama, plus the outside group
    holding "Diagram Rendering Tools" and "Architecture Dependency Validator";
  - expanding the backend shows CodeBoarding's backend components.
- Side-by-side screenshots against CodeBoarding go in `master-thesis/evaluation/codeboarding-twin/`.
- Daddy's manual test on the laptop.
