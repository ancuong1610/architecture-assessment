# Agentic Software Architecture Assessment

Research brief, 19 November 2026

## Thesis problem

A coding agent can produce implementation, tests, and supporting documents in the same change. The developer still has to answer what changed, how it fits the architecture, and what evidence supports accepting it. Specifications and plans make intent explicit, but repeatedly reconstructing the link between those documents and a changing codebase can be costly. Whether a visual evidence layer reduces this cost is an empirical question.

The thesis whiteboard depicts a development workflow on the left and a developer’s assessment workflow on the right. On the left, vision, glossary, goals, and functional and non-functional requirements inform specs and plans. The project advances through phases, milestones, and vertical slices. Each slice can contribute implementation artifacts and evidence from verification against acceptance criteria. In the middle, the Git repository provides the shared implementation state. On the right, the developer explores architectural views from project to component to software element, inspects dependencies and metrics, and makes an assessment against the project’s goals and requirements. The assessment can inform the next refinement or test. The diagram expresses a conceptual model from the user and supervisor.

The proposed artifact adds this right-hand workflow to the developer’s existing editor and coding harness. The spec expresses intent, the repository provides observable structure, and tests or measurements supply behavioral evidence. A visual view brings these together at a selected repository state. Human approval remains a separate decision, including when a requirement has a source link and test references. The term **slice** means a reviewable increment intended to deliver an end-to-end capability. Layout, UX, and implementation subtasks may contribute to one such slice.

## What the references actually do

### CodeBoarding

The investigation used public engine revision `b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8` dated 17 November 2026, and inspected the installed VS Code package `codeboarding.codeboarding` version `0.14.3`. This pin matters because artifact schemas and clustering algorithms have changed over time. The engine and installed product are independent evidence surfaces. [Engine revision](https://github.com/CodeBoarding/CodeBoarding/tree/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8), [VS Code listing](https://marketplace.visualstudio.com/items?itemName=Codeboarding.codeboarding)

| Stage | Mechanism observed in the pinned engine |
| --- | --- |
| Entrypoint and source state | The CLI dispatches by analysis mode. The full workflow constructs a `DiagramGenerator`. Its deterministic phase fingerprints the source tree, reuses or computes static analysis, and reports file coverage. The analyzer coordinates language adapters and LSP clients. Tree-sitter source inspection supplies syntax-level information on supported paths. [CLI](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/codeboarding_cli/main.py#L93), [static analyzer](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/static_analyzer/__init__.py#L738), [source inspector](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/static_analyzer/engine/source_inspector.py#L495) |
| Structural grouping | The current implementation creates file-level units. The default affinity grouper drafts a hierarchical `TreeSpec` from names and inter-file links derived from calls and selected references, including inheritance and type references. It drafts one level beyond the materialized depth so expandability can be recorded. A configurable alternate grouper can involve an LLM. [Clustering implementation](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/static_analyzer/clustering/service.py#L43), [grouper selection](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/diagram_analysis/diagram_generator.py#L757) |
| Semantic enrichment and drill-down | The generator assembles the root before enriching its eligible components and building child scopes. The scope agent receives a bounded scope and structured response schema. Its tools read scoped source and call information. It can enrich names, descriptions, and relation semantics. The reference resolver checks proposed references against static results, and finalization rebuilds cross-scope relations using component ownership. [Generator](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/diagram_analysis/diagram_generator.py#L1383), [scope agent](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/agents/scope_analysis_agent.py#L199), [reference resolver](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/diagram_analysis/reference_resolver.py#L216) |
| Incremental analysis | The explicit incremental workflow compares content fingerprints with a compatible baseline and replays its tree specification. It preserves unaffected subtrees and revisits changed scopes and relations when needed. Missing or incompatible artifacts have different handling for interactive and unattended workflows. This mechanism updates the map, while the product separately surfaces architecture changes on pull requests. [Incremental workflow](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/codeboarding_workflows/analysis.py#L183), [incremental generation](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/diagram_analysis/diagram_generator.py#L1659), [public product docs](https://codeboarding.org/getting-started) |
| Portable output and presentation | The engine writes a unified `analysis.json` with nested components, relations, file/symbol indexes, and provenance metadata. The document validates symbol and edge references. Related rendered documentation and file coverage are separate products. The installed extension advertises context copying, Git status refresh, web viewer, and MCP link commands. Its bundled example JSON uses a different shape with `assigned_files` in components, so importers should verify the actual format and avoid assuming fields match across releases. [Artifact schema](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/diagram_analysis/analysis_json.py#L56), [renderer](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/codeboarding_cli/render.py), [extension documentation](https://marketplace.visualstudio.com/items?itemName=Codeboarding.codeboarding) |

The design pattern worth testing is extracting evidence, assigning it to stable drill-down scopes, and adding explanations that retain their source references. CodeBoarding is a substantive baseline because it already provides architectural views, drill-down, change review, and agent context. Its open-source engine is MIT licensed. A full engine run typically needs Python 3.12, language servers, and a configured provider. Code excerpts can go to that provider. The pinned telemetry documentation describes its own opt-out, which is distinct from model-provider data transfer. An existing exported map is a reversible input for interoperability or a benchmark. An evaluation that generates new baseline maps should use public or synthetic repositories and log provider, model, depth, coverage, telemetry settings, and generated artifact digests. [Engine setup](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/README.md), [license](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/LICENSE), [telemetry](https://github.com/CodeBoarding/CodeBoarding/blob/b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8/TELEMETRY.md)

### CodeSkyline and spec-driven workflows

Fraunhofer IGD’s CodeSkyline presents files as scaled-down source, a folder dendrogram, file-level import arcs, PageRank-based centrality, and selectable overlays. The local `1.7.8` package documentation also describes Git diff and file history. The project's public documentation says analysis uses workspace files, language-server data, and optional local Git data. The installation's license reserves its implementation, so this pilot uses the interaction principle of coordinated views and changing level of detail. The evidence examined establishes file-level coupling and line-level navigation. Symbol-level call tracing for this thesis comes from the prototype’s analyzer. [Fraunhofer overview and publications](https://codeskyline.iva.igd.fraunhofer.de/), [documentation](https://codeskyline.iva.igd.fraunhofer.de/docs/), [source repository](https://github.com/fraunhofer-igd-iva/code-skyline)

GitHub Spec Kit organizes intent and evidence ahead of implementation. Superpowers supplies agents with a set of development skills that spans design, planning, implementation, and verification. These tools help teams structure the left side of the board. The assessment artifact treats existing Markdown, source, and Git state as inputs. A thin explicit mapping allows a team to start without migrating its development methodology. [Spec Kit](https://github.github.com/spec-kit/), [Superpowers](https://github.com/obra/superpowers)

This research also inherits established ideas from software architecture. Murphy, Notkin, and Sullivan’s reflexion models compare a high-level model with a source model through an explicit mapping. C4 describes multiple levels of architectural abstraction. A directory group in the pilot is an observable grouping, with a weaker semantic claim than a C4 component. The thesis contribution to test is whether **requirements-linked visual evidence helps a human review a specific agent-assisted change** beyond tools that already visualize code. A comprehensive related-work review remains a research deliverable. [Software Reflexion Models, FSE 1995](https://www.cs.ubc.ca/~murphy/papers/rm/fse95.html), [C4 model](https://c4model.com/)

## Prototype boundary and evidence model

Start with one installable slice for JavaScript and TypeScript repositories in desktop VS Code. Use the TypeScript compiler API for local source extraction and source locations, and Git for a selected baseline comparison. Present a project → component or folder → file → symbol hierarchy. Offer structure, change, and requirement evidence as viewpoints on the same workspace. An existing coding agent can use machine-readable evidence to focus the developer’s attention. Treat such a focus as a proposal bound to available evidence. A host may send data to its own model when a user chooses to involve that host, even when the extension itself runs locally.

| Evidence | What the reviewer can conclude |
| --- | --- |
| Static import or resolved call | The analyzer found a specific structural reference at a source location. Dynamic dispatch, runtime configuration, generated code, and external systems can change actual behavior. |
| Changed path relative to a Git baseline | The workspace contains a path-level change in the chosen comparison. Its architectural impact still requires interpretation. |
| Linked requirement, implementation, or test location | The reviewer can inspect the mapped evidence. A link records traceability. A test reference alone supplies zero observed test outcomes. |
| Test result or measurement | A particular assertion ran, or a metric was collected, under identified conditions. For example, a latency requirement needs workload, environment, threshold, and sample evidence. The reviewer still determines whether they match the requirement. |

This boundary keeps installation independent of a model account and avoids executing repository code to draw a map. It also exposes the trade-off of path-based grouping and local language coverage. CodeBoarding’s broader recovery pipeline is the reference for comparing richer grouping and more languages. CodeSkyline is a secondary reference for spatial navigation and view design. The specific claims the pilot can support depend on the implemented and verified paths in the repository.

## Research questions and evaluation

**RQ1.** For review of a pinned agent-assisted vertical slice, do developers using the requirements-linked architecture view reach a correct, evidence-backed assessment faster than developers using standard VS Code with the same source, diff, requirements, and test outputs?

**RQ2.** With an architecture map already available, does the requirements-and-evidence perspective improve correct identification of affected components or missing evidence relative to CodeBoarding with equivalent source and documentation access? Report cases in which the new view increases false confidence or hides relevant context.

Design an exploratory, counterbalanced within-participant comparison of three conditions.

1. **VS Code + artifacts.** Source, Git diff, requirements, and verification evidence with normal editor navigation.
2. **VS Code + artifacts + CodeBoarding.** Use the pinned version and record whether its map and change view are available for each task. Precompute maps on equivalent repository states for the timed comparison and separately report generation latency and failures.
3. **VS Code + artifacts + thesis extension.** Provide the same artifacts and a revision-bound visual evidence view. A later ablation can compare the same extension with its assessment view enabled or disabled to isolate the effect of the evidence presentation from graph layout and tool familiarity.

Choose multiple small repositories and matched changes with similar task difficulty. Freeze base and head commits and record how an agent produced or modified each change. Ask participants to locate an affected component, trace a cross-component change, and assess what the evidence supports for a requirement. Include a working change with adequate evidence, an incomplete implementation, and an NFR whose structural links exist while verification evidence is missing. Avoid repeating the same task for a participant. Use consistent training, rotate condition order and task assignments, and record familiarity with the repo, language, editor, and baselines. If free-form agent assistance is part of the study, make it equivalent across conditions or report it in a separate comparison.

Build the answer key from independent reviewer adjudication, source inspection, runnable tests or measurements, and pinned acceptance criteria. Record evidence locations and accept multiple defensible paths. Score answers without revealing the study condition where feasible. Score correctness and completeness before interpreting speed. Report time to a correct evidence-backed answer, task completion and timeout rates, localization precision/recall, unsupported approval rate, and evidence-opening counts. Treat timeouts as censored or report them explicitly as failures at the same deadline. Record paired differences and uncertainty intervals, and use a pilot to set a feasible sample size and define an accuracy threshold before analyzing the main comparison. Optional workload ratings or interview notes can help explain failures, while tool overhead should include cold and warm analysis time.

The hypothesis can fail if the architecture view produces equal or longer review times, misses relevant changes, or increases unsupported approvals. Key threats are learning effects, expertise, visualization familiarity, task selection, the quality of the requirement mapping, and graph coverage. In particular, a manually enriched evidence manifest gives the visual condition additional curation effort. Provide equivalent underlying facts in each condition and measure the time to create and maintain mappings separately. The study addresses review comprehension and evidence use on selected changes. It does not establish a general effect on defect rates or productivity.

## Packaged-artifact inspection receipts

Craft Anything CLI `0.6.1` was acquired from the signed and checksum-verified macOS release and registered with Codex as a restricted stdio server. An MCP initialize exchange returned version `0.6.1`. Inspection used `js-app-map` in per-run deep mode against the installed extensions. The CodeBoarding receipt `ev_b067037f83fc493b1dacd839a4d579889f78c594e2bc1ba803cb8474a6231f63` identified package version `0.14.3`, the declared `dist/extension.js` entry, and `webview-ui/index.html`. Its module result was limited to the first page. The CodeSkyline receipt `ev_697584f823357b566f1466e84541bab3b4c51c1e21e37991dee8c7d7e3b0a8e8` identified version `1.7.8`, `dist/extension.js`, and `dist/webview/index.html`. [Craft Anything release](https://github.com/storytold/craft-anything/releases/tag/v0.6.1)

REA `6.4.0` analyzed a temporary copy of CodeBoarding's shipped `dist/extension.js` with SHA-256 `d9d1e72e8a07c531646b73fad5cce60e44081e5db836c4059310c0daf1366549`. The evidence record `ev_5d36242f7655f00ada1553a369fc95ae43c3bbbb95ce25c6f7aa0652980d60ea` reports one parsed JavaScript file, 42,701 visited AST nodes, 124 static findings, and zero parse failures. The broader MCP analysis timed out. The successful CLI result covers this one entry bundle and establishes static artifact facts. It does not show which feature paths ran or what a hosted service receives. [REA project](https://github.com/morluto/rea)

The pilot reuses the CodeBoarding output boundary as an optional adapter instead of embedding its Python engine, model accounts, and language-server lifecycle. The first-party TypeScript compiler supplies the local, provider-free path. Cytoscape.js supplies interactive graph rendering. CodeSkyline and the current CodeBoarding product are references for user tasks and evaluation rather than distribution dependencies. [TypeScript compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API), [Cytoscape.js](https://js.cytoscape.org/)

## Pilot evidence

A local snapshot of [Express at `43fca52`](https://github.com/expressjs/express/tree/43fca52d28a422c8be48fd489cbd4f2d6152bab6) scanned 142 JavaScript files and produced 529 nodes and 1,246 resolved relationships. The analyzer recorded 245 unresolved imports and 10,581 unresolved calls, a count that includes external libraries, built-ins, and calls outside its tracked declaration types. These are analyzer totals. Recall, precision, and task completion require an independent answer key.

The CodeBoarding adapter loaded the installed extension's sample and the public engine checkout's indexed export. The public export produced 2,121 nodes and 891 mapped relationships. A focused fixture exercises the current versioned `v1` schema separately. These checks establish artifact interoperability for the exercised formats. The proposed participant study remains open.

## Tool-only newcomer pilot on A3SE

The repository was `hochschule-darmstadt/a3se_app` at
`cc44f24a0e44850bf17811b9ff3819d2201d033b`. The exercise used an isolated VS
Code profile and a disposable checkout with the hand-curated
`examples/a3se_app/requirements.json` mapping for the catalogue-search slice
of FR-005. Each evaluator received a fresh context and used only visible
extension controls. The four checks were product and users, component
responsibilities and a dependency, a cross-subsystem workflow with source
anchors, and the remaining work needed to accept a requirement.

The first evaluator passed the last three checks in about two minutes with
zero source-file opens. They inferred the travel domain from route names
and did not obtain a reliable product introduction from the landing map.
The result failed the combined gate. The implementation added a Project
Guide linked from the renderer, attributed README summaries, HTTP traces,
and typed requirement evidence. The assessment now directs the catalogue
caller reference to the `SearchResults` symbol.

A separate evaluator passed all four checks on the subsequent build in
about 2 minutes 30 seconds, including browser reconnect time, with zero
source-file opens. They explained the fictional tour operator and the
customer and staff interfaces, located the FastAPI and Neo4j responsibilities,
and traced `GET /catalogue-search` from the frontend to the backend handler
and router registration. They identified the linked test source and the
pending runtime check for anonymous access. The UI labels the HTTP match
as inferred from source and the acceptance decision as pending.

This pilot is a formative usability exercise with agent simulations and
one prepared requirement mapping. A human study is still needed to evaluate
comprehension, time, and false confidence against the planned baselines.

### Change review pilot

The v0.5 review compared the prepared checkout with `6eca44e`. Git reported
131 changed paths. The static analyzer mapped 15 paths to five components
and kept the other 116 available for path-level review. The analyzed graphs
had zero changed top-level dependency pairs. The requirement card linked
three changed FR-005 evidence paths, including one test source, and kept
acceptance pending until anonymous access is verified at runtime.

An independent technical reviewer reproduced false topology changes with
Git export attributes, incomplete syntax, and sparse checkouts. The revised
comparison uses exact baseline blobs and discloses when analysis or the
working tree is incomplete. The reviewer passed the revised local workflow
after retesting those cases. CodeBoarding's hosted GitHub automation and
collaboration remain outside the local review pilot.

The first tool-only evaluator completed the review tasks in about 95 seconds
with zero source or diff opens. They correctly located the product guide,
traced catalogue search, chose the Git baseline, and found the handoff.
They failed the stricter interpretation gate because the review did not
show how much of the inventory appears on the map, and because the FR-005
acceptance note left some outcomes unnamed. The revised review shows that
237 of 665 Git inventory paths appear on the working-tree map and explains
that changed paths outside components are still available as diffs. The
revised pilot mapping lists the remaining checks from the canonical FR-005.

A fresh evaluator passed the full review in about 70 seconds with zero
source or diff opens. They traced the same workflow with three source
anchors, explained both denominators, limited the zero-delta result to the
analyzed top-level graph, and named the remaining runtime checks. They
found the Markdown handoff without invoking it. They inferred the audience
from the guide's product summary, component names, and the requirement; an
explicit audience summary would make that detail easier to find.

### CodeBoarding parity checkpoint

The v0.6 comparison accepts two detached CodeBoarding exports. It uses the
installed CodeBoarding renderer and projects the components onto one level.
It matches component IDs and directed endpoint pairs and shows additions,
removals, and metadata changes. Detached results have no associated checkout.
An initial first-visit gate found that the native file-only modification panel
opened empty for detached inputs. The revised interface shows the actual
component and relation changes beside the graph. A fresh reviewer passed the
tool-only tasks for the Project Guide, PR dashboard, export comparison, and
A3SE Change Review after that correction.

The read-only dashboard queries GitHub via the existing GitHub CLI session.
It groups PRs from multiple repositories using GitHub's review, check, draft,
and merge states. Hosted diagram links open CodeBoarding and depend on that
service having the corresponding analysis. Live read-only checks used the
engine repository and A3SE.

The pinned official Action template covers same-repository PR comments and
baseline publication after a repository administrator enables it. The
template disables the optional closed review services. Full hosted parity
still requires verification of a live Action run, the web collaboration and
account workflows, and the provider-backed feature and language matrix.
[Official engine and formats](https://github.com/CodeBoarding/CodeBoarding) ·
[Pinned GitHub Action](https://github.com/CodeBoarding/CodeBoarding-action/tree/811bfe0b622d0f7456caf8abd0b4bb1cb7d6aefe)

| Upstream workflow | v0.6 status |
| --- | --- |
| Interactive map, drill-down, context copy, PNG | Integrated installed renderer. Built-in local source analysis covers JS, TS, and Python. |
| Git baseline, changed components, source diffs | Local review and editor map. |
| Compare standalone analysis files | Local editor comparison by component ID and directed endpoint pair. Browser upload and nested comparison are separate gaps. |
| Multi-repository PR queues | Read-only GitHub dashboard in the editor. Direct reviewer requests are known. Team membership and CodeBoarding impact rankings are outside the dashboard. |
| Automatic PR Mermaid comment and analysis artifacts | Pinned official workflow template. Hosted execution requires enabling it in a repository. |
| Hosted interactive PR review and public maps | Dashboard deep links to CodeBoarding. Tenant setup, shared annotations, and review collaboration remain upstream. |
| Documentation formats | The editor and thesis CLI call the official offline renderer for Markdown with Mermaid, HTML, MDX, and reStructuredText. |
| Provider-specific analysis, incremental and partial runs | Existing adapter calls the official full-analysis engine. Incremental and partial runs and broader provider and language support remain upstream capabilities. |

### Architecture history and agent feedback

The history pilot uses `a3se_app` on its original checked-out `main`. The
selected upstream `origin/issue-53-hierarchy-chips` is already reachable
from `main`. Its aggregate view explains that state. A disposable replay of
two existing A3SE trees as a divergent branch verifies the branch overview.
It maps the affected staff application before any individual commit is selected.

Selecting upstream commit `3cc6415` compares its exact committed tree with
first parent `760e052`. Git reports six changed paths. The map highlights
`@cct/staff-app`, and the inspector attributes the new `ProductChipLink` at
line 60 and the changed `ProductDetailPanel` at line 86 to the hunks in
`product-detail-panel.tsx`. The editor opened the two committed versions of
that file. Switching commits updates the board without checking out a branch.

In the same view, a live Codex request returned an explanation and highlighted
the changed staff architecture. The reply linked its conclusion to the map
and disclosed missing evidence about runtime behavior. The question and a
bounded map excerpt are sent to Codex. The coding sidebar is a separate
entry point and its active coding conversation is not shared automatically
with the isolated visual analysis. The prototype timeline follows a single
first-parent path with a 100-commit cap. A full ancestry graph and a human
evaluation of the combined workflow are still open.

The first-visit evaluator independently found the changed symbol in the
inspector, but the first generic Codex question omitted that evidence. The
revised adapter reserves space for confirmed changed symbols and validates
that a commit-change answer highlights and cites a confirmed location. The
same live prompt then returned `ProductChipLink` at the exact committed
path and line. If the model misses that check, the interface displays a
deterministic Git evidence summary and makes the fallback explicit.

The v0.8 board loads Git's visible ancestry with parallel lanes, connects
merge commits to their recorded parents, and keeps the selected comparison
when loading older history. On A3SE merge `132c0f0`, first-parent
`0d238ac` comparison reports nine changed paths. Second-parent `b9ec03e`
comparison reports one changed path, `AGENTS.md`. Both match direct Git.

The coding-agent handoff builds a local brief for the selected revision and
parent. It uses the installed Codex sidebar's attachment command and leaves
submission with the user. A separate publication step validates the output
fingerprint and loads the result automatically in History. Native VS Code
verified this return path with a staged response fixture. Switching the
comparison removes the incompatible result.

The v0.9 board adds local, line-numbered patch previews for files and changed
declarations. In A3SE commit `3cc6415`, the `ProductChipLink` preview shows
its 13 added lines, 60–72. An explicit Codex request sent the selected
excerpt and produced an explanation of the `Badge` rendered as a `Link`
and its forwarded `to` destination. The response explained that the
declaration alone does not show call sites or verify runtime navigation.
Re-selecting the parent cleared the preview, response, and focus marker.

The v0.10 board can continue a saved, workspace-scoped Codex chat directly.
In a disposable Git repository, the test first established a distinctive
piece of context in a Codex chat. The native VS Code board selected that
saved chat and continued it from a committed change preview. The question
did not supply the context value. The returned visual explanation recalled
it and correctly cited `api/quote.ts:3` for the newly introduced call to
`price()`. The engine verifies the session ID reported by Codex before
displaying a response.

An A3SE trial used the existing coding harness to implement an Inventory
search change in a disposable clone, commit `11e76ed7` on
`codex/thesis-staff-stock-search`. The branch comparison with `cc44f24a`
highlights `@cct/staff-app` and attributes the added helper to
`frontend/apps/staff/app/lib/inventory-search.ts:1`. Selecting the parent
changes the comparison and removes that highlight. The staff workspace
passed type checking, 96 Vitest tests, and production build under Node 22.

The evaluator opened the committed helper preview in native VS Code and
continued the same saved chat used to implement the feature. The question
asked what UI and URL behavior the user had requested before coding. The
reply recovered the prior decision to keep the raw text in the input and
shareable URL, then cited the helper's exact committed path and line. It
distinguished the conversation from Git evidence and disclosed that the
selected excerpt did not include the whole route diff. An earlier run
treated a question about prior conversation as a Git evidence query. The
adapter now directs the saved chat to use conversation history for prior
decisions and the selected revision for claims about code.

This completes the prototype workflow exercise. The newcomer evaluation
used agent simulations. A participant study is still needed to measure
human comprehension and review effort.

### Provider-backed comparison

CodeBoarding CLI `0.15.6`, pinned to engine revision
`b5341f2e2af2dd951a5bbe87cccee4c48eaf8bf8`, ran through loopback Ollama
with `qwen3:4b`. The full run on A3SE hit the 15-minute limit. A depth-one
retry produced a valid version 1 export in 217 seconds, with four top-level
components, 131 files in its artifact index, and no symbol edges. The
extension imported the result successfully. The local analyzer supplied
the HTTP source links used in the newcomer exercise. These results describe
one configuration, repository revision, and machine.

## Intent grounding and simulated participants (21 November 2026)

The hand-written `requirements.json` mapping in this brief is the main curation cost named under threats above. Design 0.3 of the thesis (`/Users/cuong/Documents/Master Thesis/docs/2026-11-15-shared-architecture-view-design.md`, section 5a) replaces it as the main intent source: statements are extracted from the project's existing Markdown, linked to graph elements, and checked against the snapshot without an LLM where a predicate expresses them. The deterministic half is implemented here as `src/intent.cjs` and the `intent` command (`node bin/assessment.cjs intent <repo> --claims <file.json> [--python PATH]`). It reports `holds`, `contradicted`, `not built` or `unchecked` per statement, with evidence, source anchoring, predicate scope and moved hints, and never reports `holds` without full import coverage. The analyzer now also reports unresolved import sites, parse failures and the Python version it used.

The participant study planned above is run, for the thesis, with simulated participants: LLM agents with a fresh context and a tool budget take the participant's place, the answer key is written from code and Git before any run, and a model from another provider grades the sheets blind. Each result is reported as a proxy; the human study remains future work.

Two pilots ran on 21 November 2026 (data and protocols in `/Users/cuong/Documents/Master Thesis/evaluation/`):

- **CodeBoarding `b5341f2`.** Its `docs/architecture.md` is wrong on 9 of 20 checkable locations. The check matched an independent annotator on 32 of 33 structural statements with no false holds. Budgeted Haiku newcomers scored 3.69 of 5 with the repository alone and 4.57 with the intent report.
- **A3SE `cc44f24`.** Structural statements all hold; the stale statements are plans already carried out. After fixes found by this pilot the check matched the annotator on 30 of 31, with no false holds. Newcomers scored 5 of 5 in both conditions.

Read together, the evidence layer helps where documents and code have diverged and adds little where they agree. The pilots also show that the tool's own evidence errors (a wrong line number, a hint into a test folder) are repeated by newcomers, so evidence precision is part of the assessment view's correctness.
