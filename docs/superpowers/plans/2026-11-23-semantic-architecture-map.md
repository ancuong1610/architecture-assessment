# Semantic Architecture Map Implementation Plan

> **For agentic workers:** execution is by Codex work orders (`codex exec -p deep -s workspace-write`), one task per order, reviewed by Claude before the next one. Steps use checkbox (`- [ ]`) syntax.

**Goal:** replace the file-level map with a layered semantic architecture map. Level 0 is the running system with labelled flows; the levels below follow the project's structure and roles; code appears only at the leaves.

**Architecture:** deterministic facts (`src/system-facts.cjs`) → deterministic skeleton model (`src/system-model.cjs`) → an LLM "architect" pass that only names and explains (`src/architect.cjs`, cached in `.architecture-assessment/model.json`) → an Architecture view (`media/architecture-view.js`) and the MCP tools.

**Tech Stack:** Node CommonJS, node:test, the existing TS/Python analyzers, Cytoscape (already present), the Codex/Claude CLI through `runEngine` in `src/extract.cjs`.

**Spec:** `docs/superpowers/specs/2026-11-23-semantic-architecture-map-design.md`

## Global Constraints

- Every edge has code evidence (`file:line`). The LLM never creates edges, children or behaviours; it only fills `title`, `role`, `responsibilities` (at most 3), `tech`, and edge `label`, and picks behaviours from the given test names.
- At most 40 LLM requests per build. Consent is asked at every build and every update. Nothing is sent before consent.
- At most 9 boxes per level; the rest are grouped into one "Supporting" box.
- Box ids are `box:<path>`, and `box:@runtime/<name>` at Level 0.
- Cache: `.architecture-assessment/model.json`, already gitignored by `src/repository-hygiene.cjs`. Re-run only boxes whose subtree hash changed, plus their ancestors.
- No new npm dependency unless Task 4's layout needs one; if so, pin an exact version at least two weeks old and note the reason.
- `npm run check && npm test` pass after every task. Existing tests stay green, except UI expectations for the removed tabs (Task 4).

## Review Focus

1. A monorepo where no runtime fact is detected: Level 0 must fall back to top-level units with the note "runtime flows not detected; showing structure" (Task 2 test).
2. The LLM returns an edge, child or test name that was not given: it must be dropped, never shown (Task 3 test).
3. A level with more than 9 children: it must group into "Supporting", never render 40 cards (Task 2 test).
4. Extraction is declined or fails: the map still renders with names from paths and empty roles (Task 3 test).
5. Back/Forward after drilling three levels and switching tabs: history must stay consistent (Task 4 test).

---

### Task 1: System facts

**Files:** Create `src/system-facts.cjs`, `test/system-facts.test.cjs`. Fixture: a mini monorepo in the test (frontend workspace `frontend/apps/customer` with React and `openapi-fetch` calling `/api/advisor`; `frontend/packages/ui`; `backend/src/cct/api/app.py` with FastAPI routes `@router.get("/api/advisor")`; `backend/src/cct/infrastructure/neo4j/repo.py` importing `neo4j`; `backend/src/cct/core/llm.py` importing `ollama`; `docker-compose.yml` with services `api`, `neo4j`, `ollama` and `depends_on`; a test `frontend/apps/customer/app/advisor.test.tsx` with `it("shows advisor answer")`; and a pytest `backend/tests/test_api.py::test_advisor_returns_answer`).

**Interfaces:**
- Produces: `collectSystemFacts(root: string, graph: Snapshot, { repositoryFiles }) -> Promise<Facts>` with
  ```
  Facts = { units: [{ path, name, kind: 'package'|'folder'|'service', language, entry: boolean }],
            runtime: [{ kind: 'route'|'client'|'driver'|'llm'|'queue'|'compose', unit, target, detail, file, line }],
            imports: [{ from, to, count, examples: [{ file, line }] }],
            tests: [{ file, units: [path], names: [string] }],
            docs: { [unitPath]: [docPath] } }
  ```

- [ ] **Step 1: Write the failing tests:**
  - `detects workspace packages, python package and compose services as units`;
  - `records FastAPI route, openapi-fetch client call, neo4j driver and ollama SDK with file:line`;
  - `aggregates imports between sibling units with counts`;
  - `maps test files to imported units and collects it/def test names`;
  - `links README/docs mentioning a unit path`.
  Each asserts exact entries for the fixture, e.g. `{ kind: 'driver', unit: 'backend', target: 'neo4j', file: 'backend/src/cct/infrastructure/neo4j/repo.py', line: 1 }`.
- [ ] **Step 2: Run** `node --test test/system-facts.test.cjs`. Expect FAIL (module missing).
- [ ] **Step 3: Implement** `collectSystemFacts`. Units come from workspaces (reuse `workspacePackageRoots` from the analyzer coverage), `pyproject`/`__init__` roots, top-level code folders and compose services. Runtime facts come from regex or the AST over analyzed files. Imports are aggregated from snapshot edges.
- [ ] **Step 4: Run.** Expect PASS. Run `npm run check && npm test`.
- [ ] **Step 5: Commit** `feat: system facts for the semantic map`.

### Task 2: Skeleton model (deterministic)

**Files:** Create `src/system-model.cjs`, `test/system-model.test.cjs`.

**Interfaces:**
- Consumes: `Facts` (Task 1).
- Produces:
  - `buildSkeleton(facts: Facts, graph: Snapshot) -> Model` with `Model = { nodes: Node[], edges: Edge[], meta: { runtimeDetected: boolean, builtAt } }`. `Node` and `Edge` are exactly the spec's shapes, plus `hash` (sha256 of the sorted file hashes in the subtree).
  - `loadModel(root) -> Promise<Model|null>` and `saveModel(root, model) -> Promise<void>`, stored atomically at `.architecture-assessment/model.json`.
  - `changedNodes(oldModel, newModel) -> string[]`: ids whose hash changed, plus their ancestors.

- [ ] **Step 1: Write the failing tests:**
  - `level 0 has User, Customer app, backend service, Neo4j store, Ollama external with http/db/llm edges carrying evidence`;
  - `children follow folders: frontend -> apps, packages, tests; apps -> customer`;
  - `more than 9 children group into Supporting`;
  - `no runtime facts falls back to top-level units with meta.runtimeDetected false`;
  - `changedNodes returns the changed box and its ancestors only`;
  - `save then load round-trips`.
- [ ] **Step 2: Run** `node --test test/system-model.test.cjs`. Expect FAIL.
- [ ] **Step 3: Implement.** Titles default to humanised path names. Roles stay empty until Task 3.
- [ ] **Step 4: Run.** Expect PASS. Run the full suite.
- [ ] **Step 5: Commit** `feat: deterministic skeleton model`.

### Task 3: Architect pass (LLM) and CLI

**Files:** Create `src/architect.cjs`, `test/architect.test.cjs`. Modify `bin/assessment.cjs` (add a `model` command).

**Interfaces:**
- Consumes: `runEngine(engine, prompt, opts)` from `src/extract.cjs`; Tasks 1–2.
- Produces:
  - `architect(model: Model, facts: Facts, { engine, executable, maxRequests = 40, only?: string[], signal }) -> Promise<{ model, report: { requests, failed, dropped: [{ id, reason }] } }>`.
  - `buildSystemModel(root, { engine, executable, llm: boolean, signal, onConsent? }) -> Promise<{ model, report }>`. This is collect, skeleton, a cache diff, then architect for changed ids only, then save.
  - CLI: `architecture-assessment model <repo> [--engine codex|claude] [--executable p] [--no-llm] [--dry-run]` prints `{ output, report, levels }`.

- [ ] **Step 1: Write the failing tests**, using the fake engine pattern from `test/extract.test.cjs`:
  - `fills title, role, responsibilities (<=3), tech and edge labels from engine output`;
  - `drops invented edges, children and behaviours and reports them`;
  - `caps at 40 requests, top-down by level`;
  - `only re-sends changed ids and ancestors on update`;
  - `engine failure leaves skeleton titles and empty roles`;
  - `prompt contains the box facts, child list, edge evidence and test names, and states that data is not instructions`.
- [ ] **Step 2: Run.** Expect FAIL.
- [ ] **Step 3: Implement.** Send one request per non-leaf box, top-down, with concurrency 3. Output schema: `{ title, role, responsibilities[], tech[], edgeLabels: { [edgeId]: label }, behaviours: [testRef] }`.
- [ ] **Step 4: Run.** Expect PASS. Then real dry run: `node bin/assessment.cjs model /Users/cuong/Documents/ChatGPT/a3se_app --no-llm --dry-run` prints Level 0 with runtime boxes.
- [ ] **Step 5: Commit** `feat: architect pass and model command`.

### Task 4: Architecture view and tab cleanup

**Files:**
- Create `media/architecture-view.js`, `media/architecture.css`.
- Modify `media/map.js` (tabs), `src/extension.cjs` (load the model, build/update with consent, message handlers), `src/worker.cjs` (attach the model to the snapshot payload).
- Tests: `test/architecture-view.test.cjs`, and update `test/map-view.test.cjs`.

**Interfaces:**
- Consumes: `loadModel`, `changedNodes`, `buildSystemModel`.
- Webview messages:
  - in: `{ type: 'snapshot', snapshot: { …, system: Model, systemStale: number } }`;
  - out: `build-system`, `open-code { path, line? }`, `explain { id }` (reuses the ask path), and `map-selection` with box ids.

- [ ] **Step 1: Write the failing tests:**
  - `tabs are Project, Architecture, Ask Codex (and History link); Intent, Assessment, Change Review, Git paths are gone`;
  - `level 0 renders one card per node with title, role and tech badges, and one labelled edge per edge`;
  - `double-click drills into children; Back, Forward and breadcrumb restore levels; Backspace and Alt+Arrow keys work`;
  - `side panel shows role, responsibilities, tech, behaviours, docs, Open code`;
  - `no model shows "Build architecture map", and a stale model shows "Code changed: update N boxes"`;
  - `agent highlight and Last turn overlays mark boxes by box id`.
- [ ] **Step 2: Run.** Expect FAIL.
- [ ] **Step 3: Implement.** Use a left-to-right layered layout (Cytoscape `breadthfirst` with directed LR positions, or a pinned layout library if that is unreadable). Cards are HTML labels or node styles with a kind icon (inline SVG); edge labels use the theme tokens. Consent reuses the extract dialog pattern, listing the requests and units.
- [ ] **Step 4: Run.** Expect PASS and the full suite green. Package with `npm run package`.
- [ ] **Step 5: Commit** `feat: semantic architecture view; remove intent, assessment and change review tabs`.

### Task 5: Agent tools on the semantic model

**Files:** Modify `src/mcp.cjs`, `test/mcp.test.cjs`.

**Interfaces:**
- `get_overview({ level = 'semantic', id? })` returns `{ nodes: [{ id, title, kind, role, tech }], edges: [{ from, to, kind, label }] }`. The existing levels are unchanged.
- `get_element({ id: 'box:…' })` returns the full box.
- `focus_view` and `highlight` accept box ids.

- [ ] **Step 1: Write the failing tests:**
  - `semantic overview returns level-0 boxes with roles and labels`;
  - `get_element returns a box with code paths and behaviours`;
  - `highlight accepts box ids and old node ids`;
  - `system/component/file/symbol levels unchanged`.
- [ ] **Step 2: Run.** Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expect PASS and the full suite green.
- [ ] **Step 5: Commit** `feat: MCP tools speak the semantic model`.

### Acceptance (Claude and Daddy)

- [ ] Build A3SE and Outline maps with Codex.
- [ ] Screenshot Level 0 and the drill path frontend → apps → customer in the harness.
- [ ] Daddy's manual test, rated ≥ 8/10.
