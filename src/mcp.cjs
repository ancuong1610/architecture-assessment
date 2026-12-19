'use strict';

const path = require('node:path');
const readline = require('node:readline');
const { snapshot, git, localFile, readJson, validateFocus, VIEW } = require('./snapshot.cjs');
const { qualifiedName } = require('./intent.cjs');
const { intentFixPrompt } = require('./map-state.cjs');
const { writeFocusDraft } = require('./visual-focus.cjs');
const { readTurns, latestTurn, readCurrentIntent, LOCAL_GIT, SELECTION } = require('./turns.cjs');
const { OPERATIONS, textOperands } = require('./intent-text.cjs');
const { loadModel } = require('./system-model.cjs');
const { unifiedFingerprints, hasUnifiedBinding, matchesUnifiedBinding } = require('./cb-analysis.cjs');
const { loadAnalysis, loadFlows, callGraphOf, meaningData } = require('./unified-tab.cjs');
const { discoverFeatures, collectFeatureSources } = require('./features.cjs');
const { composeUnified, visibleGraph } = require('./unified-model.cjs');
const { branchComparison, composeComparison } = require('./unified-compare.cjs');
const { resolveTarget, assertKnownRef, compareRefs, comparisonCommits } = require('./branch-overview.cjs');
const { modelAt } = require('./model-at.cjs');
const { claimStrength } = require('./model-diff.cjs');
const { validateSummary, sentenceSchema, GIT_FOCUS_FILE, SUMMARY_FILE, writeBranchArtifact } = require('./branch-summary.cjs');
const { latestForecast } = require('./forecast.cjs');
const { localGit } = require('./architecture-history.cjs');
const { heartbeatFile } = require('./agent-link.cjs');
const { validateExplanation, readExplainRequest, explainInstructions, EXPLANATION_DIR } = require('./level-explain.cjs');
const { validateNames, readNamingRequest, writeBoxNames, namingInstructions, NAMING_DIR } = require('./engine/ai-names.cjs');
const { readiness } = require('./readiness.cjs');

const LIMIT = 200;
const DETAIL_LIMIT = 12;
const FILE_LIMIT = 50;
const CALL_SITE_LIMIT = 10;
const OPERAND_LIMIT = 1024;
const MAX_COMPARISON_BYTES = 8 * 1024 * 1024;
const ANALYSIS_PATH = '.codeboarding/analysis.json';
const LEVELS = ['semantic', 'system', 'component', 'file', 'symbol'];
const SYMBOLS = new Set(['function', 'class', 'method']);
const isBoxId = id => typeof id === 'string' && id.startsWith('box:');
const isRuntimeId = id => typeof id === 'string' && id.startsWith('box:@runtime/');
const isUnifiedId = id => typeof id === 'string' &&
  (id.startsWith('cb:') || id.startsWith('box:@cb-') || isRuntimeId(id));

const string = (description, maxLength = 1024) => ({ type: 'string', minLength: 1, maxLength, description });
const choice = (description, values) => ({ type: 'string', enum: values, description });
const nodeId = { type: 'string', minLength: 1, description: 'An exact architecture element ID.' };
const unifiedId = { ...nodeId, description: 'An exact unified map ID, such as cb:2.1 or box:@runtime/backend.' };
const session = { ...string('The recorded session ID.', 100), pattern: '^[a-zA-Z0-9_-]+$' };
const index = { type: 'integer', minimum: 0, description: 'The turn index within the session.' };
const level = choice('Architecture level.', LEVELS);
const note = string('A short note to display with the highlighted nodes.', 500);
const ref = string('An exact local or remote-tracking branch ref, such as refs/heads/main.');
const bindingFingerprint = description => ({ ...string(description, 64), pattern: '^[a-f0-9]{64}$' });

function tool(description, properties, run, required = []) {
  return { description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, run };
}

const explanationKey = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'The explanation request key from the chat request.' };
const explanationSteps = { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false,
  required: ['text', 'boxes', 'refs'], properties: { text: string('One step of how the work flows, at most 240 characters.', 240),
    boxes: { type: 'array', minItems: 1, maxItems: 6, items: string('Box ID from the boxes list.', 200) },
    refs: { type: 'array', minItems: 1, maxItems: 12, items: string('Fact ID.', 40) } } } };
const explanationItems = maxItems => ({ type: 'array', maxItems: maxItems * 3, items: { type: 'object', additionalProperties: false,
  required: ['text', 'refs'], properties: { text: string('One plain sentence.', 600),
    refs: { type: 'array', minItems: 1, maxItems: 12, items: string('Fact ID.', 40) } } } });

const TOOLS = new Map(Object.entries({
  get_overview: tool('List architecture elements and their relations at a level, optionally inside a node. Includes the unified map overview when CodeBoarding analysis is available.',
    { level: { ...level, default: 'semantic' }, id: nodeId }, getOverview),
  get_component: tool('Inspect a unified map component, runtime box, or group with its files, calls, runtime evidence, and children.',
    { id: unifiedId }, getComponent, ['id']),
  get_element: tool('Inspect an element, its facts, relations, evidence, and available Git attribution.',
    { id: nodeId }, getElement, ['id']),
  get_dependencies: tool('List outgoing dependencies and incoming dependents of an element.',
    { id: nodeId }, getDependencies, ['id']),
  get_changes: tool('Read the latest completed turn, a session or turn, or changes since a recorded Git commit.',
    { session, index, sinceCommit: string('A local Git commit or revision. Cannot be combined with session or index.', 256) }, getChanges),
  get_intent: tool('Read checked claims, including unlinked claims. Optionally filter or read a completed turn.',
    { element: nodeId, document: string('Workspace-relative source document path.'),
      status: choice('Claim status.', ['pending', 'unchecked', 'not built', 'holds', 'contradicted']),
      time: choice('Whether the claim describes current or forward intent.', ['current', 'forward']), session, index }, getIntent),
  get_view_state: tool('Read the published focus and the current shared developer selection when available.',
    {}, getViewState),
  focus_view: tool('Publish architecture focus on an element or unified map ID. Set view to git to open a box from the last branch comparison.',
    { id: nodeId, level, perspective: string('The requested perspective.', 80), type: string('The requested view type.', 80),
      note, view: choice('The requested tab.', ['git']),
      analysisFingerprint: bindingFingerprint('Expected unified analysis fingerprint from get_component or get_overview.'),
      modelFingerprint: { ...bindingFingerprint('Expected unified model fingerprint, or null when no model was loaded.'),
        type: ['string', 'null'] } },
    focusView, ['id']),
  highlight: tool('Highlight up to 40 elements in the architecture view with an optional note.',
    { nodes: { type: 'array', minItems: 1, maxItems: 40, items: nodeId }, note }, highlight, ['nodes']),
  list_features: tool('List the features of the project (key, title, description, files, evidence of examples and tests), ranked like the map rail.',
    {}, listFeatures),
  show_feature: tool('Open a feature on the map: the open map switches to Meaning, opens the feature\'s sequence diagram and shows the note as "Your agent: ...". Use a key from list_features.',
    { key: string('A feature key from list_features.', 1000), note }, showFeature, ['key']),
  show_file: tool('Open a file on the map: the open map switches to Structure and opens the inside-a-file view. Use a workspace-relative path of an analysed file.',
    { file: string('Workspace-relative path of an analysed file.', 1000), note }, showFile, ['file']),
  get_insights: tool('Read the documentation and test gaps (documented-untested, tested-undocumented, neither, docs-overpromise) with a next step and a ready agent prompt each. Optionally narrow to a file path or feature key.',
    { scope: string('A workspace-relative file path or a feature key.', 1000) }, getInsights),
  compare_branches: tool('Compare committed architecture on local Git branches. Unified mode uses the merge base. Repeat marks with their exact claim text.',
    { target: ref, branch: ref, other: ref, mode: choice('Comparison mode.', ['three-dot', 'two-dot', 'unified']),
      level: { type: 'integer', minimum: 0, description: 'Only show changes at this box depth.' },
      id: { ...nodeId, description: 'Limit changes to descendants of this box ID.' } }, compareBranches, ['branch']),
  post_branch_summary: tool('Publish up to five AI summary sentences citing box IDs or flow keys from the last compare_branches call in this session.',
    { branch: ref, base: string('Exact base commit returned by compare_branches.', 64),
      sentences: { type: 'array', maxItems: LIMIT, items: sentenceSchema } }, postBranchSummary, ['branch', 'base', 'sentences']),
  get_forecast: tool('Read the latest stored architecture forecast of a branch (made from its docs and tests, no code read). Read-only: it never computes one. stale is true when the branch head moved since the forecast was made. Defaults to the branch of the last compare_branches call.',
    { branch: ref }, getForecast),
  get_level_facts: tool('Read the facts of the map level the user asked you to explain. The key comes from the request in your chat.',
    { key: explanationKey }, getLevelFacts, ['key']),
  post_explanation: tool('Publish your explanation of that level to the map: eli5 (1-2 plain sentences first), then sentences, gaps, box role names and up to 8 steps through the boxes. Every item cites fact IDs from get_level_facts.',
    { key: explanationKey, eli5: explanationItems(2), sentences: explanationItems(6), gaps: explanationItems(4), steps: explanationSteps,
      names: { type: 'array', maxItems: 30, items: { type: 'object', additionalProperties: false, required: ['box', 'label', 'refs'],
        properties: { box: string('Box ID from the boxes list.', 200), label: string('Role label, at most 40 characters.', 80),
          refs: { type: 'array', minItems: 1, maxItems: 12, items: string('Fact ID.', 40) } } } } },
    postExplanation, ['key', 'eli5']),
  get_naming_facts: tool('Read the facts of the boxes the user asked you to name after a structure analysis. The key comes from the request in your chat. Names, paths, entry names and arrow labels only; no source code.',
    { key: explanationKey }, getNamingFacts, ['key']),
  post_box_names: tool('Publish names for the boxes of get_naming_facts: one {id, name, description} per box, a name of 2-5 words and at most 60 characters, unique among siblings.',
    { key: explanationKey, names: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', additionalProperties: false,
      required: ['id', 'name'], properties: { id: string('Box ID from the boxes list.', 200), name: string('Box name, at most 60 characters.', 120),
        description: string('One sentence about what the box is for.', 400) } } } }, postBoxNames, ['key', 'names']),
  readiness: tool('Check repository readiness across Code + docstrings, Docs + git, and Tests, plus the harness-aware document reading order.',
    {}, getReadiness)
}));

class ToolError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valid(value, schema) {
  if (value === null) return Array.isArray(schema.type) && schema.type.includes('null');
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum;
  if (schema.type === 'array') {
    return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity) &&
      value.every(item => valid(item, schema.items));
  }
  if (schema.type === 'object') {
    return object(value) && schema.required.every(name => Object.hasOwn(value, name)) &&
      Object.entries(value).every(([name, item]) => Object.hasOwn(schema.properties, name) && valid(item, schema.properties[name]));
  }
  if (typeof value !== 'string' || !value.trim()) return false;
  if (schema.enum) return schema.enum.includes(value);
  return (schema.maxLength === undefined || [...value].length <= schema.maxLength) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value));
}

function validateArguments(args, schema) {
  if (!object(args)) throw new ToolError('Tool arguments must be an object.');
  for (const name of schema.required) {
    if (!Object.hasOwn(args, name)) throw new ToolError('Missing required argument: ' + name);
  }
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, name) || !valid(value, schema.properties[name])) {
      throw new ToolError('Invalid argument: ' + name);
    }
  }
  return args;
}

function bigrams(value) {
  const sample = value.length > 1024 ? value.slice(0, 512) + value.slice(-512) : value;
  const text = ' ' + sample.toLowerCase() + ' ';
  const pairs = new Set();
  for (let index = 1; index < text.length; index++) pairs.add(text.slice(index - 1, index + 1));
  return pairs;
}

function suggestions(id, graph) {
  const search = bigrams(id);
  return graph.nodes.map(node => {
    const pairs = bigrams(node.id);
    let shared = 0;
    for (const pair of pairs) if (search.has(pair)) shared++;
    return { id: node.id, score: shared * 2 / (search.size + pairs.size) };
  }).sort((left, right) => right.score - left.score || left.id.localeCompare(right.id)).slice(0, 5).map(entry => entry.id);
}

function requireNode(context, id) {
  const node = context.nodes.get(id);
  if (!node) {
    throw new ToolError('Unknown architecture node ID: ' + id, { unknownId: id, suggestions: suggestions(id, context.graph) });
  }
  return node;
}

function ancestors(context, node) {
  const result = [];
  const seen = new Set();
  while (node && !seen.has(node.id)) {
    result.push(node.id);
    seen.add(node.id);
    node = context.nodes.get(node.parent);
  }
  return result;
}

function atLevel(node, selectedLevel, scope) {
  if (selectedLevel === 'system') return node.parent === scope;
  if (selectedLevel === 'symbol') return SYMBOLS.has(node.kind);
  if (selectedLevel === 'component' && node.kind === 'file' && node.parent === scope) return true;
  return node.kind === selectedLevel;
}

function overviewRelations(context, selected) {
  const groups = new Map();
  const projected = new Map();
  function project(id) {
    if (!projected.has(id)) {
      projected.set(id, ancestors(context, context.nodes.get(id)).find(parent => selected.has(parent)));
    }
    return projected.get(id);
  }
  for (const edge of context.graph.edges) {
    const source = project(edge.source);
    const target = project(edge.target);
    if (!source || !target || source === target) continue;
    const key = JSON.stringify([source, target, edge.kind]);
    if (!groups.has(key)) groups.set(key, { source, target, kind: edge.kind, count: 0, evidence: [] });
    const relation = groups.get(key);
    relation.count++;
    if (edge.file && relation.evidence.length < DETAIL_LIMIT) relation.evidence.push({ file: edge.file, line: edge.line });
  }
  return [...groups.values()];
}

async function requireBox(context, id) {
  const nodes = (await context.model())?.nodes ?? [];
  const box = nodes.find(node => node.id === id);
  if (!box) throw new ToolError('Unknown architecture box ID: ' + id, { unknownId: id, suggestions: suggestions(id, { nodes }) });
  return box;
}

async function loadUnified(context) {
  let analysis;
  try {
    analysis = await loadAnalysis(context.root);
  } catch (error) {
    throw new ToolError('Could not read ' + ANALYSIS_PATH + '. ' + error.message);
  }
  if (!analysis) return null;
  const model = await context.model();
  return { ...composeUnified({ model, analysis }), ...unifiedFingerprints(analysis, model) };
}

function requireUnifiedNode(unified, id) {
  if (!unified) throw new ToolError('Missing ' + ANALYSIS_PATH + '. Run Analyze Structure.');
  const node = unified.nodes.find(node => node.id === id);
  if (!node) throw new ToolError('Unknown unified map ID: ' + id, { unknownId: id, suggestions: suggestions(id, unified) });
  return node;
}

function unifiedOverview(unified) {
  const { nodes, edges } = visibleGraph(unified, { mode: 'all' });
  const shown = nodes.slice(0, LIMIT);
  const ids = new Set(shown.map(node => node.id));
  const shownEdges = edges.filter(({ from, to }) => ids.has(from) && ids.has(to)).slice(0, LIMIT - shown.length);
  return {
    nodes: shown.map(({ id, title, kind, files, methods }) => ({
      id, title, kind, counts: { files: files.length, methods: methods.length }
    })),
    edges: shownEdges.map(({ from, to, kind, label }) => ({ from, to, kind, label })),
    truncated: nodes.length > shown.length || edges.length > shownEdges.length
  };
}

async function getOverview(context, { level = 'semantic', id }) {
  const overview = await architectureOverview(context, level, id);
  try {
    const unified = await context.unified();
    return unified ? { ...overview, ...unifiedBinding(unified), map: unifiedOverview(unified) } : overview;
  } catch (error) {
    return { ...overview, mapError: error.message };
  }
}

async function architectureOverview(context, selectedLevel, id) {
  if (selectedLevel !== 'semantic') return legacyOverview(context, selectedLevel, id);
  const model = await context.model();
  if (!model) {
    return { ...legacyOverview(context, 'system', isBoxId(id) ? undefined : id),
      note: 'Use Build architecture map in the Architecture view to generate the semantic map. Showing the system overview.' };
  }
  const scope = id === undefined ? undefined : await requireBox(context, id);
  const boxes = scope ? new Set(scope.children) : undefined;
  const nodes = model.nodes.filter(node => boxes ? boxes.has(node.id) : node.level === 0)
    .map(({ id, title, kind, role, tech }) => ({ id, title, kind, role, tech }));
  const ids = new Set(nodes.map(node => node.id));
  const edges = model.edges.filter(({ from, to }) => ids.has(from) && ids.has(to))
    .map(({ from, to, kind, label }) => ({ from, to, kind, label }));
  return { level: selectedLevel, scope: id, nodes, edges };
}

function keyEntities(unified, id) {
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  const pending = [id];
  const entities = new Map();
  while (pending.length) {
    const node = nodes.get(pending.pop());
    for (const { qualifiedName, file, line } of node.keyEntities ?? []) {
      entities.set(JSON.stringify([qualifiedName, file, line]), { qualifiedName, file, line });
    }
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  return [...entities.values()];
}

const location = ({ file, line }) => ({ file, line });

function unifiedBinding({ analysisFingerprint, modelFingerprint }) {
  return { analysisFingerprint, modelFingerprint };
}

async function getComponent(context, { id }) {
  const unified = await context.unified();
  const node = requireUnifiedNode(unified, id);
  const { title, kind, source, description, componentDescription, files, methods, children } = node;
  const entities = keyEntities(unified, id);
  // Collapse the selected subtree while retaining the exact external endpoints.
  const expanded = unified.nodes.filter(candidate => candidate.canExpand && candidate.id !== id).map(candidate => candidate.id);
  const { edges } = visibleGraph(unified, { expanded, mode: 'all', separateInferred: true, preserveRelationProvenance: true });
  const touching = edges.filter(edge => edge.from === id || edge.to === id);
  const relations = { calls: [], calledBy: [], inferred: [] };
  const runtimeFlows = [];
  let truncated = files.length > FILE_LIMIT || entities.length > DETAIL_LIMIT ||
    children.length > LIMIT || touching.length > LIMIT;
  for (const edge of touching.slice(0, LIMIT)) {
    const { from, to, kind, label, sites, siteCount, isStatic, hasCallSites, evidence, evidenceCount } = edge;
    if (kind === 'calls' || kind === 'inferred') {
      const outgoing = from === id;
      const relation = { other: outgoing ? to : from, label, isStatic, hasCallSites,
        callSites: sites.slice(0, CALL_SITE_LIMIT).map(location) };
      if (kind === 'inferred') relations.inferred.push({ direction: outgoing ? 'outgoing' : 'incoming', ...relation });
      else relations[outgoing ? 'calls' : 'calledBy'].push(relation);
      truncated ||= siteCount > CALL_SITE_LIMIT;
    } else {
      runtimeFlows.push({ from, to, kind, label, evidence: evidence.slice(0, DETAIL_LIMIT).map(location) });
      truncated ||= evidenceCount > DETAIL_LIMIT;
    }
  }
  return { id, ...unifiedBinding(unified), title, kind, source, description, componentDescription: componentDescription ?? null,
    fileCount: files.length, files: files.slice(0, FILE_LIMIT), methodCount: methods.length,
    keyEntities: entities.slice(0, DETAIL_LIMIT), relations, runtimeFlows, children: children.slice(0, LIMIT), truncated };
}

function legacyOverview(context, selectedLevel, id) {
  const scope = id === undefined ? undefined : requireNode(context, id).id;
  const all = context.graph.nodes.filter(node => node.id !== scope && atLevel(node, selectedLevel, scope) &&
    (scope === undefined || ancestors(context, node).includes(scope)));
  const nodes = all.slice(0, LIMIT);
  const relations = overviewRelations(context, new Set(nodes.map(node => node.id)));
  const available = LIMIT - nodes.length;
  return { project: context.graph.project, overview: context.graph.overview, level: selectedLevel, scope,
    nodes, relations: relations.slice(0, available), truncated: all.length > LIMIT || relations.length > available };
}

function compactEdge({ source, target, kind, file, line, callSites }) {
  return { source, target, kind, file, line, callSites: callSites?.slice(0, DETAIL_LIMIT) };
}

function connections(context, node) {
  const members = node.kind === 'component'
    ? new Set(context.graph.nodes.filter(candidate => ancestors(context, candidate).includes(node.id)).map(candidate => candidate.id))
    : new Set([node.id]);
  const dependencies = [];
  const dependents = [];
  for (const edge of context.graph.edges) {
    if (members.has(edge.source) && !members.has(edge.target)) dependencies.push(compactEdge(edge));
    if (members.has(edge.target) && !members.has(edge.source)) dependents.push(compactEdge(edge));
  }
  return { dependencies, dependents };
}

async function getElement(context, { id }) {
  if (isBoxId(id)) return { element: await requireBox(context, id) };
  const element = requireNode(context, id);
  const facts = context.graph.nodes.filter(node => node.parent === id);
  const { dependencies, dependents } = connections(context, element);
  const relations = [...dependencies, ...dependents];
  const evidence = element.file ? [{ file: element.file, line: element.line, endLine: element.endLine }] :
    element.overview?.source ? [element.overview.source] : [];
  let attribution;
  let history;
  if (element.file) {
    const turns = await readTurns(context.root);
    const recent = turns.filter(turn => Object.hasOwn(turn.attribution, element.file))
      .sort((left, right) => right.endedAt - left.endedAt)[0];
    attribution = recent?.attribution[element.file] ??
      turns.find(turn => Object.hasOwn(turn.baselineAttribution ?? {}, element.file))?.baselineAttribution[element.file];
    const output = await git(context.root, ['log', '-1', '--no-show-signature', '--format=%H%x00%an%x00%aI',
      '--', element.file], LOCAL_GIT).catch(() => '');
    if (output) {
      const [revision, author, date] = output.trimEnd().split('\0');
      history = { revision, author, date };
    }
    if (!turns.length) attribution = { source: 'unknown', author: history?.author ?? null };
  }
  const visibleFacts = facts.slice(0, LIMIT - 1);
  const available = LIMIT - 1 - visibleFacts.length;
  return { element, facts: visibleFacts, relations: relations.slice(0, available), evidence,
    attribution, history, truncated: facts.length > visibleFacts.length || relations.length > available };
}

function getDependencies(context, { id }) {
  const { dependencies, dependents } = connections(context, requireNode(context, id));
  const outgoing = dependencies.slice(0, LIMIT - Math.min(dependents.length, LIMIT / 2));
  const incoming = dependents.slice(0, LIMIT - outgoing.length);
  return { id, dependencies: outgoing, dependents: incoming,
    truncated: dependencies.length > outgoing.length || dependents.length > incoming.length };
}

async function changesSince(root, turns, sinceCommit) {
  const commit = (await git(root, ['rev-parse', '--verify', '--end-of-options', sinceCommit + '^{commit}'], LOCAL_GIT)
    .catch(() => '')).trim();
  if (!commit) throw new ToolError('Unknown local Git commit: ' + sinceCommit);
  const ancestry = new Map();
  async function atOrAfter(revision) {
    if (revision === commit) return true;
    if (!revision) return false;
    if (!ancestry.has(revision)) {
      ancestry.set(revision, await git(root, ['merge-base', '--is-ancestor', commit, revision], LOCAL_GIT).then(() => true, error => {
        if (error.code === 1) return false;
        throw error;
      }));
    }
    return ancestry.get(revision);
  }
  if (turns[0]?.startRevision && turns[0].startRevision !== commit && await atOrAfter(turns[0].startRevision)) {
    return { turns: [], commit, note: 'The requested commit predates recorded snapshots.' };
  }
  const snapshots = turns.flatMap(turn => [
    { at: turn.startedAt, revision: turn.startRevision, phase: 'start', turn },
    { at: turn.endedAt, revision: turn.revision, phase: 'end', turn }
  ]).sort((left, right) => left.at - right.at);
  for (const entry of snapshots) {
    if (!await atOrAfter(entry.revision)) continue;
    return { turns: turns.filter(turn => turn.startedAt >= entry.at && (entry.phase === 'start' || turn !== entry.turn)),
      commit, anchor: { session: entry.turn.session, index: entry.turn.index, phase: entry.phase, revision: entry.revision } };
  }
  return { turns: [], commit, note: 'No recorded snapshot is at or after the requested commit.' };
}

function trimStatus(status) {
  if (!status) return status;
  const result = { ...status, evidence: status.evidence?.slice(0, DETAIL_LIMIT).map(item => item.slice(0, 1000)) };
  if (status.resolvedArgs?.length > DETAIL_LIMIT || status.resolvedArgs?.some(arg => arg.length > OPERAND_LIMIT)) {
    delete result.resolvedArgs;
    result.truncated = true;
  }
  return result;
}

function summarizeChanges(turns) {
  let remaining = LIMIT;
  let remainingPaths = LIMIT;
  let truncated = turns.length > LIMIT;
  const take = values => {
    const result = values.slice(0, remaining);
    remaining -= result.length;
    truncated ||= values.length > result.length;
    return result;
  };
  const summaries = turns.slice(-LIMIT).reverse().map(turn => {
    const { added, removed, changed, addedEdges, removedEdges, statusChanges, touchedPaths, attribution,
      session, index, fingerprint, startFingerprint, startRevision, revision } = turn;
    const paths = [...new Set([...touchedPaths, ...Object.keys(attribution)])];
    const emitted = new Set(paths.slice(0, remainingPaths));
    remainingPaths -= emitted.size;
    truncated ||= paths.length > emitted.size;
    return { session, index, fingerprint, startFingerprint, startRevision, revision,
      added: take(added), removed: take(removed), changed: take(changed),
      addedEdges: take(addedEdges).map(compactEdge), removedEdges: take(removedEdges).map(compactEdge),
      statusChanges: take(statusChanges).map(status => ({ ...status, before: trimStatus(status.before), after: trimStatus(status.after) })),
      touchedPaths: touchedPaths.filter(file => emitted.has(file)),
      attribution: Object.fromEntries(Object.entries(attribution).filter(([file]) => emitted.has(file)))
    };
  });
  return { turns: summaries.reverse(), truncated };
}

async function getChanges(context, { session, index, sinceCommit }) {
  if (index !== undefined && session === undefined) throw new ToolError('A turn index requires a session.');
  if (sinceCommit !== undefined && session !== undefined) throw new ToolError('Choose either a commit or a session.');
  const turns = await readTurns(context.root);
  if (sinceCommit !== undefined) {
    const { turns: selected, ...origin } = await changesSince(context.root, turns, sinceCommit);
    return { ...origin, ...summarizeChanges(selected) };
  }
  const latest = latestTurn(turns);
  const selected = session === undefined ? (latest ? [latest] : []) :
    turns.filter(turn => turn.session === session && (index === undefined || turn.index === index));
  return { ...summarizeChanges(selected), note: selected.length ? undefined : 'No matching completed turns.' };
}

function claimFilterForElement(context, node) {
  const aliases = new Set();
  const files = new Set();
  const directories = new Set();
  const componentDirectory = node.kind === 'component' ? node.id.slice('component:'.length) + '/' : null;
  const descendants = node.kind === 'component'
    ? context.graph.nodes.filter(candidate => ancestors(context, candidate).includes(node.id)) : [node];
  for (const candidate of descendants) {
    aliases.add(candidate.id);
    if (!candidate.file) continue;
    if (candidate.kind === 'file') files.add(candidate.file);
    if (SYMBOLS.has(candidate.kind)) aliases.add(candidate.file + '#' + qualifiedName(candidate));
    for (let slash = candidate.file.indexOf('/'); slash !== -1; slash = candidate.file.indexOf('/', slash + 1)) {
      directories.add(candidate.file.slice(0, slash + 1));
    }
  }
  function matches(operand) {
    if (typeof operand !== 'string') return false;
    if (aliases.has(operand) || files.has(operand) || directories.has(operand) ||
        (componentDirectory && operand.startsWith(componentDirectory))) return true;
    for (let hash = operand.lastIndexOf('#'); hash > 0; hash = operand.lastIndexOf('#', hash - 1)) {
      if (files.has(operand.slice(0, hash))) return true;
    }
    return false;
  }
  function matchesPredicate(predicate) {
    if (!Array.isArray(predicate?.args)) return false;
    if (predicate.op === 'defines' && predicate.args.length === 2) {
      return matches(predicate.args[0]) || matches(predicate.args.join('#'));
    }
    if (OPERATIONS.has(predicate.op)) return textOperands(predicate).some(matches);
    return predicate.args.some(matches);
  }
  return (claim, resolvedArgs) => (Array.isArray(claim.elements) && claim.elements.some(matches)) ||
    matchesPredicate(claim.predicate) ||
    (resolvedArgs && matchesPredicate({ ...claim.predicate, args: resolvedArgs }));
}

async function getIntent(context, { element, document, status, time, session, index }) {
  if (index !== undefined && session === undefined) throw new ToolError('A turn index requires a session.');
  let intent;
  let snapshotFingerprint = context.graph.fingerprint;
  if (session === undefined) intent = await readCurrentIntent(context.root, context.graph);
  else {
    const turns = await readTurns(context.root);
    const turn = latestTurn(turns.filter(turn => turn.session === session && (index === undefined || turn.index === index)));
    if (!turn) return { claims: [], note: 'No matching completed turn.' };
    intent = turn.intent;
    snapshotFingerprint = turn.fingerprint;
  }
  const matchesElement = element === undefined ? () => true : claimFilterForElement(context, requireNode(context, element));
  const statuses = new Map(intent.statuses.map(item => [item.claimId, item]));
  const matches = intent.claims.filter(claim => {
    const checked = statuses.get(claim.id);
    return (document === undefined || claim.doc === document) &&
      (status === undefined || checked.value === status) && (time === undefined || checked.time === time) &&
      matchesElement(claim, checked.resolvedArgs);
  });
  const claims = matches.slice(0, LIMIT).map(claim => {
    const status = statuses.get(claim.id);
    const checked = trimStatus(status);
    return { id: claim.id, text: String(claim.text ?? claim.quote ?? '').slice(0, 2500), document: claim.doc,
      kind: claim.kind, predicate: claim.predicate && { op: claim.predicate.op, args: Array.isArray(claim.predicate.args)
        ? claim.predicate.args.slice(0, DETAIL_LIMIT).map(arg => String(arg).slice(0, OPERAND_LIMIT)) : undefined },
      resolvedArgs: checked.resolvedArgs, truncated: checked.truncated,
      lines: checked.lines, unanchored: checked.unanchored, status: checked.value, reason: checked.reason,
      stale: checked.stale ?? null, staleReason: checked.staleReason, staleEvidence: checked.staleEvidence,
      evidence: checked.evidence, time: checked.time, scope: claim.scope, hints: checked.hints,
      fixPrompt: intentFixPrompt(claim, status) };
  });
  return { claims, snapshotFingerprint, truncated: matches.length > LIMIT,
    note: intent.available ? undefined : 'No claims file at .architecture-assessment/claims.json.' };
}

async function viewDocument(context, file) {
  const target = await localFile(context.root, file);
  if (!target) return undefined;
  const report = await readJson(target, 128 * 1024).catch(() => undefined);
  if (report?.fingerprint === context.graph.fingerprint) return report;
}

async function viewNodes(context, ids) {
  const [model, unified] = await Promise.all([
    ids.some(isBoxId) ? context.model() : null,
    ids.some(isUnifiedId) ? context.unified().catch(() => null) : null
  ]);
  return new Map([...(model?.nodes ?? []), ...(unified?.nodes ?? [])].map(node => [node.id, node]));
}

async function getViewState(context) {
  const [selection, report] = await Promise.all([viewDocument(context, SELECTION), viewDocument(context, VIEW)]);
  let focus;
  try {
    if (report && (!hasUnifiedBinding(report) || matchesUnifiedBinding(report, await context.unified()))) {
      const extra = Array.isArray(report.nodes) ? await viewNodes(context, report.nodes) : new Map();
      focus = validateFocus(report, { ...context.graph, nodes: [...context.graph.nodes, ...extra.values()] });
    }
  } catch {
    // Ignore a malformed or stale focus draft in the same way as the snapshot loader.
  }
  const draft = focus ? report : undefined;
  const selected = selection?.nodes ?? selection?.selection;
  const selectionId = entry => typeof entry === 'string' ? entry : entry?.id;
  const boxes = Array.isArray(selected) ? await viewNodes(context, selected.map(selectionId)) : new Map();
  const nodes = Array.isArray(selected) ? selected.flatMap(entry => {
    const id = selectionId(entry);
    const node = context.nodes.get(id) ?? boxes.get(id);
    return node ? [{ id: node.id, label: node.label ?? node.title,
      file: node.file ?? node.files?.[0] ?? node.code?.[0], line: node.line }] : [];
  }) : [];
  const notes = Array.isArray(draft?.notes) ? draft.notes.filter(item => typeof item === 'string')
    .slice(0, DETAIL_LIMIT).map(item => item.slice(0, 500)) : [];
  const setting = value => typeof value === 'string' ? value.slice(0, 80) : null;
  return { level: setting(draft?.level ?? selection?.level), perspective: setting(draft?.perspective ?? selection?.perspective),
    type: setting(draft?.type ?? selection?.type), selection: nodes.slice(0, LIMIT), focus: focus ?? null,
    target: focus?.target ?? null,
    highlights: draft?.action === 'highlight' ? focus.nodes : [], notes,
    truncated: nodes.length > LIMIT, note: selection ? undefined : 'No developer selection is published for this snapshot.' };
}

async function loadMeaning(context, scope) {
  let analysis;
  try {
    analysis = await loadAnalysis(context.root);
  } catch (error) {
    throw new ToolError('Could not read ' + ANALYSIS_PATH + '. ' + error.message);
  }
  if (!analysis) throw new ToolError('Missing ' + ANALYSIS_PATH + '. Run Analyze Structure.');
  const flows = await loadFlows(context.root);
  const callGraph = flows ? callGraphOf(analysis, flows.calls) : null;
  const sources = await collectFeatureSources(context.root, analysis.files.keys());
  const features = discoverFeatures({ analysis, flows, callGraph, sources });
  return { analysis, features, sources, ...(scope === undefined ? {} : { scope }) };
}

const featureEntry = feature => ({ key: feature.id, title: feature.name, description: feature.description ?? '',
  symbol: feature.qualifiedName, file: feature.file, line: feature.line, files: feature.files, rank: feature.rank,
  evidence: { examples: feature.usedInExamples ?? [], tests: feature.usedInTests ?? [] } });

async function listFeatures(context) {
  const { features } = await loadMeaning(context);
  return { features: features.slice(0, LIMIT).map(featureEntry), truncated: features.length > LIMIT };
}

async function showFeature(context, { key, note }) {
  const { features } = await loadMeaning(context);
  const feature = features.find(item => item.id === key);
  if (!feature) throw new ToolError('Unknown feature key: ' + key + '. Use list_features.', { unknownKey: key });
  return publishView(context, { nodes: [], target: { kind: 'feature', key }, note,
    title: 'Feature: ' + feature.name.slice(0, 140), action: 'focus' });
}

async function showFile(context, { file, note }) {
  const { analysis } = await loadMeaning(context);
  if (!analysis.files.has(file)) throw new ToolError('Unknown file: ' + file + '. Use a path from the analysed files.', { unknownFile: file });
  return publishView(context, { nodes: [], target: { kind: 'file', file }, note,
    title: 'File: ' + file.slice(0, 150), action: 'focus' });
}

async function getInsights(context, { scope }) {
  const loaded = await loadMeaning(context, scope);
  const { insights } = await meaningData({ root: context.root, analysis: loaded.analysis, features: loaded.features,
    sources: loaded.sources, scope });
  return { insights };
}

async function publishView(context, { nodes, note, title, target, ...view }) {
  const ids = [...new Set(nodes)];
  const resolved = [];
  let binding;
  for (const id of ids) {
    if (view.action === 'focus' && isUnifiedId(id)) {
      const unified = await (isRuntimeId(id) ? context.unified().catch(() => null) : context.unified());
      if (unified || !isRuntimeId(id)) {
        resolved.push(requireUnifiedNode(unified, id));
        binding = unifiedBinding(unified);
        continue;
      }
    }
    resolved.push(isBoxId(id) ? await requireBox(context, id) : requireNode(context, id));
  }
  const graph = { ...context.graph, nodes: resolved };
  const result = await writeFocusDraft(context.root, graph,
    { version: 1, fingerprint: graph.fingerprint, title, summary: note, nodes: ids, ...(target && { target }) },
    { ...view, ...binding, notes: note === undefined ? [] : [note] });
  return { ...result, ...binding };
}

async function focusView(context, { id, note, view, analysisFingerprint, modelFingerprint, ...settings }) {
  const expected = Object.entries({ analysisFingerprint, modelFingerprint }).filter(([, value]) => value !== undefined);
  if (view === 'git') {
    if (expected.length) {
      throw new ToolError('Unified map fingerprints apply only to live unified focus. Use the last branch comparison for Git focus.');
    }
    const last = context.session.lastCompare;
    if (!last?.result.diff.boxes.some(box => box.id === id)) throw new ToolError('Select a box from the last branch comparison.');
    const { base, head, mode } = last.result;
    await writeBranchArtifact(context.root, GIT_FOCUS_FILE, { version: 1, view, action: 'focus', nodes: [id],
      ...last.refs, base, head, mode, note, publishedAt: Date.now() });
    return { focus: GIT_FOCUS_FILE, nodes: 1 };
  }
  if (expected.length) {
    const unified = isUnifiedId(id) ? await context.unified() : null;
    for (const [key, value] of expected) {
      if (unified?.[key] !== value) {
        throw new ToolError(key + ' does not match the current unified map. Refresh with get_component or get_overview.');
      }
    }
  }
  const result = await publishView(context, { ...settings, nodes: [id], note, title: 'Architecture focus', action: 'focus' });
  if (result.analysisFingerprint && !expected.length) {
    result.note = 'Bound to the current unified analysis and model identified by the returned fingerprints.';
  }
  return result;
}

async function compareBranches(context, { target, branch, other, mode, level, id }) {
  const { root } = context;
  const comparedAt = Date.now();
  await Promise.all([target, branch, other].filter(value => value !== undefined).map(value => assertKnownRef(root, value)));
  if (target === undefined && other === undefined) target = (await resolveTarget(root)).ref;
  const refs = { target, branch, other };
  if (mode === 'unified') return compareUnified(context, refs, { level, id });
  const result = await compareRefs(root, { ...refs, mode });
  const { base, head, diff } = result;
  const { counts, notAnalysed, openAt, regrouped, testOnlyFlows, unmappedCount, unmappedGroups } = diff.summary;
  let inScope = () => true;
  if (id !== undefined || level !== undefined) {
    const [before, after] = await Promise.all([modelAt(root, base), modelAt(root, head)]);
    const models = [before, after].map(model => new Map(model.nodes.map(node => [node.id, node])));
    if (id !== undefined && !models.some(nodes => nodes.has(id))) throw new ToolError('Unknown comparison box ID: ' + id);
    const visible = new Set();
    for (const nodes of models) {
      const candidates = id === undefined ? [...nodes.keys()] : [...(nodes.get(id)?.children ?? [])];
      const visited = new Set();
      while (candidates.length) {
        const key = candidates.pop();
        const node = nodes.get(key);
        if (!node || visited.has(key)) continue;
        visited.add(key);
        if (level === undefined || level === node.level) visible.add(key);
        if (id !== undefined) candidates.push(...node.children);
      }
    }
    inScope = key => visible.has(key);
  }
  const boxes = diff.boxes.filter(box => box.status !== 'unchanged' && (inScope(box.id) || inScope(box.from)));
  const flows = diff.flows.filter(flow => inScope(flow.from) || inScope(flow.to));
  const boxLimit = LIMIT - Math.min(flows.length, LIMIT / 2);
  const unanalysedLimit = 50;
  let truncated = diff.summary.truncated || notAnalysed.length > unanalysedLimit ||
    boxes.length > boxLimit || boxes.length + flows.length > LIMIT;
  const limitDetails = items => {
    if (items.length > DETAIL_LIMIT) truncated = true;
    return items.slice(0, DETAIL_LIMIT);
  };
  const limitSides = (sides, first, second) => ({ [first]: limitDetails(sides[first]), [second]: limitDetails(sides[second]) });
  const shownBoxes = boxes.slice(0, boxLimit).map(box => ({ ...box, claim: claimStrength(box),
    files: limitDetails(box.files), behaviours: limitSides(box.behaviours, 'added', 'removed'),
    facts: limitSides(box.facts, 'added', 'removed'),
    ...(box.via ? { via: limitDetails(box.via).map(edge => ({ ...edge, evidence: limitDetails(edge.evidence) })) } : {}) }));
  const shownFlows = flows.slice(0, LIMIT - shownBoxes.length).map(flow => ({ ...flow, claim: claimStrength(flow),
    evidence: limitSides(flow.evidence, 'base', 'head') }));
  context.session.lastCompare = { result, refs, comparedAt };
  return { base, head, mode: result.mode, openAt, boxes: shownBoxes, flows: shownFlows, counts, truncated,
    notAnalysed: notAnalysed.slice(0, unanalysedLimit), unmapped: unmappedCount, unmappedGroups, testOnlyFlows, regrouped };
}

async function compareUnified(context, refs, { level, id }) {
  const { base, head, fork } = await comparisonCommits(context.root, refs);
  const baseLabel = 'Merge base · ' + base.slice(0, 7);
  const headLabel = (refs.other ?? refs.branch) + ' · ' + head.slice(0, 7);
  const sides = await branchComparison(context.root, { base, head, baseLabel, headLabel });
  let map = composeComparison(sides.base, sides.head, sides.lines);
  if (id !== undefined || level !== undefined) {
    const nodes = new Map(map.nodes.map(node => [node.id, node]));
    if (id !== undefined && !nodes.has(id)) throw new ToolError('Unknown comparison box ID: ' + id);
    const keep = new Set();
    const visited = new Set();
    const depth = new Map();
    function depthOf(key) {
      if (!nodes.has(key)) return -1;
      if (!depth.has(key)) depth.set(key, 1 + depthOf(nodes.get(key).parent));
      return depth.get(key);
    }
    const remaining = id === undefined ? [...nodes.keys()] : [id];
    while (remaining.length) {
      const key = remaining.pop();
      const node = nodes.get(key);
      if (!node || visited.has(key)) continue;
      visited.add(key);
      if (level === undefined || level === depthOf(key)) keep.add(key);
      if (id !== undefined) remaining.push(...node.children);
    }
    const touchesScope = ({ from, to }) => keep.has(from) || keep.has(to);
    const filterEdges = edges => edges.filter(edge => touchesScope(edge) || edge.projections?.some(touchesScope));
    map = { ...map, nodes: map.nodes.filter(node => keep.has(node.id)),
      relations: filterEdges(map.relations), flows: filterEdges(map.flows) };
  }
  if (Buffer.byteLength(JSON.stringify(map)) > MAX_COMPARISON_BYTES) {
    throw new ToolError('The unified comparison exceeds 8 MiB. Specify an exact box ID or level to narrow the scope.');
  }
  context.session.lastCompare = undefined;
  return { base, head, fork, mode: 'unified', scope: id, level, map };
}

async function postBranchSummary(context, { branch, base, sentences }) {
  const last = context.session.lastCompare;
  if (!last || branch !== last.refs.branch || base !== last.result.base) {
    throw new ToolError('Use the branch and base from the last comparison in this session.');
  }
  const summary = validateSummary({ sentences }, last.result);
  if (!summary.sentences.length && summary.dropped) throw new ToolError('Every summary sentence must cite known comparison refs.');
  await writeBranchArtifact(context.root, SUMMARY_FILE, { branch, base, head: last.result.head, comparedAt: last.comparedAt, ...summary });
  return { summary: SUMMARY_FILE, kept: summary.sentences.length, dropped: summary.dropped };
}

async function getForecast(context, { branch }) {
  const { root } = context;
  const last = context.session.lastCompare;
  const name = branch ?? last?.refs.other ?? last?.refs.branch;
  if (name === undefined) throw new ToolError('Pass a branch or run compare_branches first.');
  await assertKnownRef(root, name);
  const head = (await localGit(root, ['rev-parse', '--verify', '--end-of-options', name + '^{commit}'])).trim();
  const found = await latestForecast(root, { branch: name, head });
  if (!found) return { branch: name, head, message: 'No forecast yet for this branch. The user can start one from the Forecast switch in the Git tab.' };
  const { record, stale } = found;
  return { branch: name, base: record.base, head: record.head, currentHead: head, stale, method: record.method,
    createdAt: record.createdAt, forecast: record.forecast, dropped: record.dropped.length };
}

async function currentRequest(context, key) {
  const request = await readExplainRequest(context.root, key);
  if (!request) throw new ToolError('No explanation request for this key. Ask from the map first.');
  const unified = await context.unified();
  if (!unified || unified.analysisFingerprint !== request.fingerprint?.analysisFingerprint ||
      unified.modelFingerprint !== request.fingerprint?.modelFingerprint) {
    throw new ToolError('The map changed. Ask again from the map.');
  }
  return request;
}

async function getLevelFacts(context, { key }) {
  const request = await currentRequest(context, key);
  context.session.lastFacts = key;
  return { key, level: request.level, boxes: request.boxes ?? [],
    facts: (request.facts ?? []).map(({ id, kind, text }) => ({ id, kind, text })), instructions: explainInstructions };
}

async function postExplanation(context, { key, ...raw }) {
  if (context.session.lastFacts !== key) throw new ToolError('Call get_level_facts first.');
  const request = await currentRequest(context, key);
  const result = validateExplanation(raw, request.facts, request.boxes);
  if (!result.eli5.length) throw new ToolError('Every ELI5 sentence must cite known fact IDs.');
  const file = path.posix.join(EXPLANATION_DIR, key + '.json');
  await writeBranchArtifact(context.root, file, { key, fingerprint: request.fingerprint, postedAt: Date.now(), ...result });
  const kept = result.eli5.length + result.sentences.length + result.gaps.length + result.names.length + result.steps.length;
  return { explanation: file, kept, dropped: result.dropped };
}

async function getNamingFacts(context, { key }) {
  const request = await readNamingRequest(context.root, key);
  if (!request) throw new ToolError('No naming request for this key. Run Analyze and choose AI names first.');
  context.session.lastNamingFacts = key;
  return { key, boxes: request.boxes ?? [], facts: (request.facts ?? []).map(({ id, kind, text }) => ({ id, kind, text })),
    instructions: namingInstructions };
}

async function postBoxNames(context, { key, names }) {
  if (context.session.lastNamingFacts !== key) throw new ToolError('Call get_naming_facts first.');
  const request = await readNamingRequest(context.root, key);
  if (!request) throw new ToolError('The naming request is gone. Run Analyze again.');
  const kept = validateNames(names, request.boxes ?? []);
  if (!kept.size) throw new ToolError('No name is usable: use box IDs from the list, at most 60 characters, no "+N", unique among siblings.');
  const file = path.posix.join(NAMING_DIR, key + '.json');
  await writeBoxNames(context.root, key, { key, postedAt: Date.now(),
    names: [...kept].map(([id, value]) => ({ id, ...value })) });
  return { names: file, kept: kept.size, dropped: names.length - kept.size };
}

async function highlight(context, { nodes, note }) {
  const view = await getViewState(context);
  return publishView(context, { level: view.level, perspective: view.perspective, type: view.type,
    nodes, note, title: 'Architecture highlights', action: 'highlight' });
}

async function getReadiness(context) {
  return readiness(context.root);
}

function toolResult(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError };
}

async function callTool(root, session, { name, arguments: args }) {
  let fingerprint = null;
  try {
    const graph = await snapshot(root, { loadFocus: false });
    fingerprint = graph.fingerprint;
    const entry = TOOLS.get(name);
    if (!entry) throw new ToolError('Unknown tool: ' + name);
    let model, unified;
    const context = { root, graph, session, nodes: new Map(graph.nodes.map(node => [node.id, node])),
      model: () => model ??= loadModel(root),
      unified: () => unified ??= loadUnified(context) };
    const result = await entry.run(context, validateArguments(args === undefined ? {} : args, entry.inputSchema));
    return toolResult({ ...result, fingerprint });
  } catch (error) {
    return toolResult({ fingerprint, error: error.message, ...error.details }, true);
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function dispatch(root, session, line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (!Object.hasOwn(request, 'id')) return undefined;
  const { id, method, params } = request;
  if (id !== null && typeof id !== 'string' && !Number.isFinite(id)) return rpcError(null, -32600, 'Invalid Request');
  let result;
  if (method === 'initialize') {
    session.client = typeof params?.clientInfo?.name === 'string' ? params.clientInfo.name.slice(0, 80) : null;
    await beat(root, session);
    result = { protocolVersion: '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'architecture-assessment', version: require('../package.json').version } };
  } else if (method === 'tools/list') {
    result = { tools: [...TOOLS].map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
  } else if (method === 'tools/call') {
    if (!object(params) || typeof params.name !== 'string') return rpcError(id, -32602, 'Invalid params');
    result = await callTool(root, session, params);
    session.lastCallAt = Date.now();
    await beat(root, session);
  } else {
    return rpcError(id, -32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

// Lets the extension see that a coding agent is connected. Best effort: a failed write never fails a request.
async function beat(root, session) {
  await writeBranchArtifact(root, heartbeatFile(process.pid), { pid: process.pid, client: session.client ?? null,
    startedAt: session.startedAt, lastCallAt: session.lastCallAt ?? null }).catch(() => {});
}

async function serve(root, input = process.stdin, output = process.stdout) {
  const session = { startedAt: Date.now() };
  // The heartbeat lives as long as this session: removed when the agent closes the connection or the process exits.
  const heartbeat = path.join(root, heartbeatFile(process.pid));
  const forget = () => { try { require('node:fs').rmSync(heartbeat, { force: true }); } catch {} };
  process.once('exit', forget);
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      const response = await dispatch(root, session, line);
      if (response) await new Promise((resolve, reject) => {
        output.write(JSON.stringify(response) + '\n', error => error ? reject(error) : resolve());
      });
    }
  } finally {
    process.removeListener('exit', forget);
    forget();
  }
}

module.exports = { serve };
