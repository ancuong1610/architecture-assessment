# Semantic architecture map: design

Status: draft for approval (2026-11-23). Project 1 of 2; project 2 is the Git graph and change review.

## Intent

A developer opening a project should understand it at a glance, the way Daddy's hand-drawn Miro diagram explains the RFP scorer: boxes with a clear role (User, Proposer Scorer, RFP Analyst Agent, Scoring Agent, Knowledge base), arrows that say what flows (`RFP.md`, `result.json`, `createTicket()`), and the tools used. The tool reverse-engineers the project:
- **code and its structure are the backbone**;
- documents and tests are supporting evidence that explain roles and behaviour.

The user rated today's map 4/10. It draws file-level import graphs that carry no meaning ("client.ts ↔ errors.ts ↔ generated"), and the Intent tab reports too much to read. The goal is a mental model in layers, not a display of all facts.

## Goals

1. **Level 0, the running system.** Actors, applications, services, data stores and external systems, with labelled flows: what moves and how (HTTP route, DB query, LLM call, file, event). Example for A3SE:

   ```
   User → Customer app / Staff app —HTTP /api/*→ FastAPI backend —Cypher→ Neo4j
                                                       FastAPI backend —LLM→ Ollama
   ```

2. **Level 1 and below, meaningful decomposition.** Opening a box shows its parts by role, following the project's own structure. Example: frontend → apps, packages, tests; apps → customer, staff; and so on down to files. Code appears only at the last level.
3. **Every box** shows a role (one sentence), responsibilities (≤3 bullets), the tech it uses (badges), "verified behaviours" taken from its tests, links to its documents, and **Open code**.
4. **Navigation like a browser:**
   - double-click a box to go in;
   - Back and Forward buttons;
   - a clickable breadcrumb;
   - Fit;
   - keyboard: Backspace or Alt+← for back, Alt+→ for forward.
5. **One model for human and agent.** The MCP tools `get_overview` and `get_element` return this semantic model, so the agent and the developer talk about the same boxes.
6. **Visual quality.** Readable at a glance in both themes:
   - left-to-right layered layout;
   - cards with a kind icon, a title, a role line and tech badges;
   - arrows that carry labels;
   - no more than about 9 boxes per level; when a level has more, group the rest as "Supporting".

## Non-goals

- The Git graph and change review. This is project 2.
- Editing code from the map.
- Showing claim accuracy or intent statuses in the UI. The intent engine stays in the codebase, but its tab is removed.
- Ask Codex and the agent side panel stay unchanged.

## Anti-goals

- An arrow without code evidence. The LLM may name and explain, but it never invents a relation.
- Walls of text. Each box gets one role sentence and at most 3 bullets on screen; more goes in the side panel.
- File-level spaghetti above the leaf level.

## Constraints

- A VS Code webview in CommonJS, rendered with Cytoscape (already a dependency). No new dependency without a reason. A layout library such as cytoscape-dagre or ELK may be added if a simple custom layered layout is not good enough: the builder's call, pinned exactly.
- The LLM runs through the existing engine runner in `src/extract.cjs` (Codex or Claude CLI, no tools, consent before sending). Documents and code excerpts are sent, and the consent dialog says so.
- Cost: the model is cached in `.architecture-assessment/model.json` and keyed by a content hash of each box's subtree. Only boxes whose code changed are regenerated. At most 40 LLM requests per full build.
- Analysis languages: TS/JS and Python (existing analyzers). Other languages appear as folders with an "not analysed" badge.

## Approaches

1. **Build on CodeBoarding output.** Fast. But it groups by code structure only (no runtime flows), depends on an external tool, and the A3SE run left no output. Rejected.
2. **Hybrid pipeline: deterministic skeleton plus an LLM "architect" pass.** *Chosen* (Daddy, 2026-11-23). Structure and relations come from code facts, so they are always correct and linked to code. The LLM only names, explains and labels.
3. **An agent explores the repository freely.** Quick to start, but it varies between runs, can invent relations, is slow on large repositories, and gives unstable drill-down. Rejected.

## Design

### Facts (deterministic, new `src/system-facts.cjs`, reusing the snapshot)

- **Units:** workspace packages (npm, pnpm or yarn workspaces; `pyproject` packages), top-level folders with code, and docker-compose services.
- **Runtime facts:**
  - HTTP server routes: FastAPI and Flask decorators, Express, Next and React Router route files;
  - HTTP client calls: fetch/axios/openapi-fetch base URLs and paths;
  - DB drivers and clients by import: neo4j, pg, prisma, sqlalchemy, redis, mongodb…;
  - LLM SDKs: openai, anthropic, ollama, langchain…;
  - message queues;
  - docker-compose `depends_on`, ports and environment URLs.
  Each fact records `file:line`.
- **Static structure:** the existing file, component and import graph, aggregated between sibling units, with counts and example import sites.
- **Tests:** each test file is mapped to the units it imports, and its test names are collected (`describe`/`it`/`test`, pytest `def test_*`).
- **Docs:** per unit, the README or documents that mention its path or name (the existing discovery helps here).

### Model (`.architecture-assessment/model.json`)

```
Node  { id, level, kind: actor|app|service|store|external|package|folder|file, title, role, responsibilities[≤3],
        tech[], code[paths], docs[refs], behaviours[{text, test:"path::name"}], children[ids], hash }
Edge  { from, to, kind: http|db|llm|queue|file|imports|runs, label, evidence[{file,line}] }
```

Level 0 nodes are runtime elements:
- an actor `User` when a UI app exists;
- apps and services from units with entry points or routes;
- stores and externals from driver/SDK facts and compose services.

Lower levels follow the unit and folder hierarchy.

### Architect pass (LLM, top-down)

- **Per non-leaf box, one request.** The input is the box's facts, its children's facts, aggregated edges, test names, and short excerpts from documents.
- **The output** is a title, a role, responsibilities, tech, a label for each existing edge, and behaviours chosen from the given test names.
- **Validation:** the output may only reference given children, edges and tests. Anything else is dropped. Edges never come from the LLM.
- **Without an LLM** (declined or failed), the model is still built with titles from names and roles left empty.

### UI

- The tabs become **Project** (kept), **Architecture** (new; replaces Map and Agent view), **Ask Codex** (kept), and **Git** (project 2; today's history view stays until then).
- Intent, Assessment, Change Review and Git paths are removed from the UI.
- The Architecture view:
  - a breadcrumb plus Back, Forward and Fit above the canvas;
  - cards and labelled arrows on the canvas;
  - a side panel for the selected box: role, responsibilities, tech, behaviours from tests, docs, Open code, and children;
  - **Explain** asks the agent or Codex about the box, reusing the existing ask path;
  - Last turn and agent highlights keep working as overlays on boxes.
- First open: "Build architecture map" with the consent dialog. After that the map loads from the cache, and a "Code changed: update N boxes" banner appears when hashes differ.

### Agent tools

- `get_overview(level, id)` returns the semantic model's boxes and edges.
- `get_element` returns a box with its role, code and behaviours.
- `focus_view` and `highlight` address box ids.
- The other tools stay unchanged.

## Success criteria

- On A3SE and Outline, the Level-0 map fits on one screen without scrolling. Every arrow has a label and code evidence, and the drill path frontend → apps → customer works.
- Daddy rates the map at least 8/10 in a manual test. This is the acceptance gate.
- Build time with the LLM is at most 5 minutes for A3SE; a rebuild after a one-file change takes at most 30 s.
- Tests cover fact extraction for each runtime fact kind, model validation (no invented edges), cache invalidation, and navigation.

## Left to the builder

- The layout algorithm or library.
- The icon set (inline SVG).
- Prompt wording.
- Exact regex and AST rules for each framework, starting with the frameworks used by A3SE, Outline, Continue and CodeBoarding.

## Builder's questions and the calls made (Claude, 2026-11-23)

1. **Consent:** asked at every build and every update, as with today's extract. The dialog lists the engine, the number of requests, the units, and states that document and code excerpts are sent. Facts are collected locally before consent; nothing leaves the machine before Extract is clicked.
2. **Multi-root workspaces:** one selected root per map, using the existing folder picker. The cache lives in that root.
3. **Runtime facts not found:** Level 0 shows only what has evidence. If no runtime element is detected, Level 0 falls back to the top-level units with a note "runtime flows not detected; showing structure", and the edges are aggregated imports. No manual curation in this version.
4. **Update after code changes:** the boxes whose subtree hash changed, and their ancestors, go back to the LLM. Edges and facts are recomputed deterministically every time, without the LLM. The update asks for consent again and shows the number of requests.
5. **MCP compatibility:** box ids are `box:<path>` (`box:@runtime/<name>` at Level 0). `get_overview` gains `level: "semantic"` as the default and keeps `system|component|file|symbol` as they are. `focus_view` and `highlight` accept box ids and the existing node ids. Responses keep their current fields and add `role`, `tech` and `label` where they apply.
