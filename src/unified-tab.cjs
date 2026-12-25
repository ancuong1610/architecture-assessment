'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { open, realpath, readdir, stat, readFile } = require('node:fs/promises');
const { parseAnalysis, readAnalysis, readAnalysisText, unifiedFingerprints } = require('./cb-analysis.cjs');
const { localFile, localStat, readJson, validateTarget, VIEW } = require('./snapshot.cjs');
const { loadModel, MODEL_PATH } = require('./system-model.cjs');
const { loadUnifiedIntent } = require('./unified-intent.cjs');
const { createDocStructureLoader, attachDocStructure } = require('./doc-structure.cjs');
const { CLAIMS, STATE } = require('./turns.cjs');
const { composeUnified } = require('./unified-model.cjs');
const { rstToMarkdown } = require('./rst.cjs');
const { prepareUnifiedSide, attachTestFiles, attachUnanalysedFiles, unifiedOverview, sourceHash, evidenceSourcePath } = require('./unified-evidence.cjs');
const { attachDeviceNodes } = require('./device-nodes.cjs');
const { composeComparison, branchComparison, reverseComparisonLines } = require('./unified-compare.cjs');
const { comparisonCommits, listBranches } = require('./branch-overview.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { historyDocument, historyDocuments } = require('./history-view.cjs');
const { selectEngine } = require('./engine-select.cjs');
const { explainLevel, levelFacts, levelKey, writeExplainRequest, readExplanation, validateExplanation } = require('./level-explain.cjs');
const { askAgent: defaultAskAgent } = require('./agent-request.cjs');
const { buildDataJourneys } = require('./data-journey.cjs');
const { sourceGraph } = require('./snapshot.cjs');
const { runNativeEngineInWorker } = require('./engine/worker-run.cjs');
const { HEALTH_VERSION } = require('./engine/health.cjs');
const { READINESS_VERSION, readiness: computeReadiness } = require('./readiness.cjs');
const { buildStructuralModel, extractDocstring } = require('./structural-model.cjs');
const { listWorkspaceFiles } = require('./project-tree.cjs');
const { discoverFeatures, collectFeatureSources, isTestFile } = require('./features.cjs');
const { detectLayers } = require('./layers.cjs');
const { buildInsights } = require('./insights.cjs');
const { symbolDocs } = require('./symbol-docs.cjs');

const ANALYSIS_PATH = '.codeboarding/analysis.json';
const STATE_PATH = '.architecture-assessment/boxes-state.json';
const UPDATE_DELAY_MS = 2000;
// The source files the engine analyses; saving anything else cannot change the map.
const ENGINE_SOURCE = /\.(?:py|[cm]?[jt]sx?)$/i;
const MAX_MODEL_BYTES = 8 * 1024 * 1024;
const DOCUMENT_SAMPLE_SIZE = 20;
const SOURCE_HASH = /^[a-f0-9]{16}$/;

function sourceLineWarning(document, expected) {
  if (!SOURCE_HASH.test(expected ?? '')) return 'The content hash is unavailable for this file. The source line could not be verified.';
  const text = document.getText();
  // CodeBoarding hashes the UTF-8 source by joining Python splitlines() with LF.
  // Python also counts these separators as lines, while the editor does not.
  if (/[\v\f\x1c-\x1e\x85\u2028\u2029\uFFFD]/u.test(text)) return 'The source line could not be verified against the analysis.';
  if (sourceHash(text) !== expected) return 'The file changed since the analysis.';
}

async function verifiesWorkspaceImport(root, { analysis, importPath }) {
  if (!importPath) return true;
  root = await realpath(root);
  if (path.resolve(importPath) === await localFile(root, ANALYSIS_PATH).catch(() => null)) return true;
  const required = Math.min(analysis.files.size, DOCUMENT_SAMPLE_SIZE);
  const candidates = [...analysis.files.keys()].filter(file => SOURCE_HASH.test(analysis.files.get(file).contentHash ?? '')).sort();
  if (!required || candidates.length < required) return false;
  for (let index = 0; index < required; index++) {
    // Spread the sample over the sorted paths and keep it independent of export order.
    const file = candidates[Math.floor(index * candidates.length / required)];
    try {
      const target = await localFile(root, file);
      if (!target) return false;
      const text = await readAnalysisText(target, { preserveBOM: true });
      if (!text || sourceHash(text) !== analysis.files.get(file).contentHash) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const HEALTH_PATH = '.architecture-assessment/health.json';
const MAX_HEALTH_BYTES = 8 * 1024 * 1024;
const READINESS_PATH = '.architecture-assessment/readiness.json';
const MAX_READINESS_BYTES = 2 * 1024 * 1024;

const isNativeAnalysis = analysis => typeof analysis?.metadata?.generator === 'string' && analysis.metadata.generator.startsWith('alpha-native@');
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const scoreOrNull = value => value === null || Number.isFinite(value);

// The shape the view reads: a score (or null), count, box and file maps, findings as arrays, skipped as a list.
function healthShapeOk(report) {
  if (!plainObject(report) || report.version !== HEALTH_VERSION || !scoreOrNull(report.score) || !plainObject(report.counts) ||
      !plainObject(report.boxes) || !plainObject(report.files)) return false;
  if (report.skipped !== undefined && !Array.isArray(report.skipped)) return false;
  if (report.skippedReasons !== undefined && !plainObject(report.skippedReasons)) return false;
  return Object.values(report.boxes).every(box => plainObject(box) && scoreOrNull(box.score)) &&
    Object.values(report.files).every(file => plainObject(file) && Number.isFinite(file.score) && Array.isArray(file.findings));
}

// The engine's health report for the working tree. Missing, unreadable, an unknown version or a wrong shape is just
// "no health", never an error.
async function loadHealth(root) {
  try {
    const file = await localFile(root, HEALTH_PATH);
    const report = file && await readJson(file, MAX_HEALTH_BYTES);
    return healthShapeOk(report) ? report : null;
  } catch {
    return null;
  }
}

const READINESS_STATUSES = new Set(['ok', 'thin', 'missing']);
const READINESS_OUTCOMES = new Set(['good', 'partial', 'poor']);

function readinessShapeOk(report) {
  if (!plainObject(report) || report.version !== READINESS_VERSION || !Array.isArray(report.layers) ||
      !READINESS_OUTCOMES.has(report.outcome) || !Array.isArray(report.readingOrder)) return false;
  return report.layers.every(layer => plainObject(layer) && typeof layer.id === 'string' &&
    typeof layer.label === 'string' && READINESS_STATUSES.has(layer.status) &&
    plainObject(layer.evidence) && typeof layer.hint === 'string');
}

// The cached report from the last analysis, else a fresh one: readiness needs no AI and no analysis, so a map
// analysed before readiness existed still shows it.
async function loadReadiness(root) {
  try {
    const file = await localFile(root, READINESS_PATH);
    const report = file && await readJson(file, MAX_READINESS_BYTES);
    if (readinessShapeOk(report)) return report;
  } catch {}
  try {
    return await computeReadiness(root);
  } catch {
    return null;
  }
}

const FLOWS_PATH = '.architecture-assessment/flows.json';
const MAX_FLOWS_BYTES = 8 * 1024 * 1024;
const MAX_CALL_GRAPH_BYTES = 8 * 1024 * 1024;
const shortText = (value, max = 4096) => typeof value === 'string' && value.length > 0 && value.length <= max;
const lineNumber = value => Number.isSafeInteger(value) && value >= 1;

// The engine's entry points and traced call paths (format version 1). Missing, malformed, another or no version, or a
// symlink is just "no flows".
async function loadFlows(root) {
  try {
    const file = await localFile(root, FLOWS_PATH);
    const flows = file && await readJson(file, MAX_FLOWS_BYTES);
    if (!flows || typeof flows !== 'object' || Array.isArray(flows) || flows.version !== 1 ||
        !Array.isArray(flows.entries) || !Array.isArray(flows.paths)) return null;
    const entries = flows.entries.filter(entry => entry && shortText(entry.id) && shortText(entry.file) && lineNumber(entry.line))
      .map(({ id, kind, name, file, line }) => ({ id, kind: shortText(kind, 40) ? kind : 'entry', name: shortText(name, 1000) ? name : id, file, line }));
    const paths = flows.paths.filter(item => item && shortText(item.entry) && Array.isArray(item.steps)).map(item => ({
      entry: item.entry,
      steps: item.steps.filter(step => step && shortText(step.symbol, 1000) && shortText(step.file) && lineNumber(step.line))
        .map(({ symbol, file, line, label }) => ({ symbol, file, line, ...(shortText(label, 1000) && { label }) }))
    }));
    // Calls inside one box (analysis.json keeps only calls between boxes); older files have none.
    const calls = (Array.isArray(flows.calls) ? flows.calls : []).filter(row => Array.isArray(row) && row.length === 3 &&
      shortText(row[0], 1000) && shortText(row[1], 1000) && lineNumber(row[2])).map(([from, to, line]) => [from, to, line]);
    return { entries, paths, calls };
  } catch {
    return null;
  }
}

// Symbols and calls of the analysis (plus the calls inside boxes from flows.json), for the file and symbol levels the
// map draws below a leaf box.
function callGraphOf(analysis, insideCalls = []) {
  const methods = [...analysis.methods.values()].map(({ id, qualifiedName, file, start, end, type }) =>
    [id, qualifiedName, file, start, end, type]);
  const seen = new Set(analysis.edges.map(edge => edge.id));
  const edges = analysis.edges.map(edge => [edge.from.id, edge.to.id, edge.sites[0]?.line ?? 0]);
  for (const [from, to, line] of insideCalls) {
    const key = JSON.stringify([from, to]);
    if (analysis.methods.has(from) && analysis.methods.has(to) && !seen.has(key)) {
      seen.add(key);
      edges.push([from, to, line]);
    }
  }
  const graph = { methods, edges };
  return Buffer.byteLength(JSON.stringify(graph)) <= MAX_CALL_GRAPH_BYTES ? graph : null;
}

async function loadAnalysis(root) {
  const file = await localFile(root, ANALYSIS_PATH);
  if (!file) {
    if (await localStat(root, ANALYSIS_PATH)) {
      throw new Error('The saved analysis must be a readable regular file in the workspace.');
    }
    return null;
  }
  try {
    return await readAnalysis(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('The saved analysis must contain valid JSON.');
    if (error.message.startsWith('CodeBoarding analysis: ')) throw error;
    throw new Error('Could not read the saved analysis.');
  }
}

function indexedFiles(analysis, model, unified) {
  const files = new Set(analysis.files.keys());
  for (const node of model?.nodes ?? []) {
    for (const file of node.code ?? []) files.add(file);
    for (const file of node.runtimeEvidence ?? []) files.add(file);
    for (const site of node.establishingSites ?? []) files.add(site.file);
  }
  for (const edge of model?.edges ?? []) {
    for (const site of edge.evidence ?? []) {
      files.add(site.file);
      if (site.handler) files.add(site.handler.file);
    }
  }
  for (const node of unified?.nodes ?? []) for (const test of node.testFiles ?? []) files.add(test.file);
  for (const test of unified?.testFiles?.unattached ?? []) files.add(test.file);
  return files;
}

const MAX_INSIGHT_DOCS = 60;
const MAX_INSIGHT_DOC_BYTES = 128 * 1024;
const DOC_SKIP = new Set(['node_modules', '.git', '.venv', 'venv', 'dist', 'build', 'coverage', '__pycache__']);

// Project documents (README, top-level and docs/ markdown) as {file, text}, read only from inside the workspace.
async function loadInsightDocs(root) {
  const docs = [];
  const visit = async (directory, depth) => {
    let entries;
    try { entries = await readdir(path.join(root, directory), { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (docs.length >= MAX_INSIGHT_DOCS || entry.isSymbolicLink() || DOC_SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      const relative = directory ? directory + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (depth < 3 && (directory || entry.name === 'docs')) await visit(relative, depth + 1);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        try {
          const target = await localFile(root, relative);
          const text = target && await readAnalysisText(target);
          if (typeof text === 'string' && text.length <= MAX_INSIGHT_DOC_BYTES) docs.push({ file: relative, text });
        } catch { /* unreadable document */ }
      }
    }
  };
  await visit('', 0);
  return docs;
}

// The Meaning-lens facts both the map and the agent tools use: layers and documentation/test gaps.
async function meaningData({ root, analysis, features = [], sources, scope, anatomy = {} }) {
  // The parsed analysis drops per-file imports; take them from the raw analysis extras so library names count.
  const withImports = analysis?.files instanceof Map ? { ...analysis, files: new Map([...analysis.files].map(([file, entry]) =>
    [file, anatomy[file]?.imports ? { ...entry, imports: anatomy[file].imports } : entry])) } : analysis;
  const sourceMap = sources ?? new Map();
  const tests = new Map([...sourceMap].filter(([file]) => isTestFile(file)));
  const docs = await loadInsightDocs(root);
  return {
    insights: buildInsights({ features, docs, tests, analysis: withImports, scope,
      sourceTexts: sourceMap,
      fileExists: file => { const target = path.resolve(root, file); return target.startsWith(path.resolve(root) + path.sep) && require('node:fs').existsSync(target); } }),
    layers: detectLayers({ analysis: withImports, sources: sourceMap })
  };
}

const PROJECT_TREE_CACHE = '.architecture-assessment/explanations/project-tree.json';
const MAX_LEAD = 280;
const MAX_ANATOMY_FILES = 2000;

// Read-only: the Project tab's cached folder one-liners and project summary. No AI call happens here.
async function loadProjectTreeCache(root) {
  try {
    const file = await localFile(root, PROJECT_TREE_CACHE);
    const cached = file && await readJson(file, 512 * 1024);
    const descriptions = {};
    for (const [folder, entry] of Object.entries(plainObject(cached?.folders) ? cached.folders : {})) {
      if (typeof entry?.text === 'string' && entry.text.trim() && entry.text !== 'no description') descriptions[folder] = entry.text.trim();
    }
    const summary = cached?.glance?.conclusion;
    return { descriptions, summary: typeof summary === 'string' && summary.trim() ? summary.trim().slice(0, MAX_LEAD) : null };
  } catch {
    return { descriptions: {}, summary: null };
  }
}

// The first prose paragraph of the README: no headings, badges, images, HTML or code fences.
async function loadReadmeLead(root) {
  for (const name of ['README.md', 'readme.md', 'Readme.md', 'README.rst', 'readme.rst']) {
    try {
      const file = await localFile(root, name);
      if (!file) continue;
      const source = await readAnalysisText(file);
      const text = (name.endsWith('.rst') ? rstToMarkdown(source) : source).replace(/<!--[\s\S]*?-->/g, '').replace(/```[\s\S]*?```/g, '');
      for (const block of text.split(/\n\s*\n/)) {
        const lines = block.split('\n').map(line => line.trim()).filter(Boolean);
        if (!lines.length || lines.some(line => /^(#|!\[|\[!\[|<|[-*>|]|\d+\.\s)/.test(line))) continue;
        const sentence = lines.join(' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim();
        if (sentence.length >= 20) return sentence.slice(0, MAX_LEAD);
      }
    } catch { /* an unreadable README is no lead */ }
  }
  return null;
}

// Per-file class bases and imports from the saved analysis; the parsed analysis does not keep them.
async function loadAnatomyExtras(root) {
  try {
    const file = await localFile(root, ANALYSIS_PATH);
    const raw = file && JSON.parse(await readAnalysisText(file));
    const result = {};
    for (const [name, entry] of Object.entries(plainObject(raw?.files) ? raw.files : {}).slice(0, MAX_ANATOMY_FILES)) {
      const extra = {};
      if (plainObject(entry?.imports)) extra.imports = entry.imports;
      if (plainObject(entry?.bases)) extra.bases = entry.bases;
      if (Object.keys(extra).length) result[name] = extra;
    }
    return result;
  } catch {
    return {};
  }
}

const tourSeenKey = 'architectureAssessment.unifiedTourSeen';
const VIEW_STATE_IDS = 500;
const viewStateKey = root => 'architectureAssessment.unifiedViewState:' + root;
const idList = value => Array.isArray(value) && value.length <= VIEW_STATE_IDS &&
  value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 1000);
const MAX_DOCSTRING_BYTES = 4096;
const MAX_DOCSTRING_FILES = 500;

async function loadDocstrings(root, files) {
  const result = new Map();
  const list = [...files].slice(0, MAX_DOCSTRING_FILES);
  await Promise.all(list.map(async file => {
    let handle;
    try {
      const target = await localFile(root, file);
      if (!target) return;
      handle = await open(target, 'r');
      const buf = Buffer.alloc(MAX_DOCSTRING_BYTES);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      if (!bytesRead) return;
      const doc = extractDocstring(file, buf.subarray(0, bytesRead).toString('utf8'));
      if (doc) result.set(file, doc);
    } catch { /* missing or unreadable file */ }
    finally { await handle?.close().catch(() => {}); }
  }));
  return result;
}

function testFilesByTarget(model) {
  const byFile = new Map();
  for (const node of model?.nodes ?? []) {
    for (const test of node.testFiles ?? []) {
      if (!test?.targetFile || !test?.file) continue;
      if (!byFile.has(test.targetFile)) byFile.set(test.targetFile, new Set());
      byFile.get(test.targetFile).add(test.file);
    }
  }
  return new Map([...byFile].map(([file, set]) => [file, [...set].sort()]));
}

// The map view the reader left: open boxes, level, selection and arrow mode. Anything else is dropped.
function validViewState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return;
  const { expanded, scope, selected, edgeMode, showReferences, flow, perspective, structuralExpanded } = state;
  if (!idList(expanded) || !idList(selected) || !(scope === null || (typeof scope === 'string' && scope.length <= 1000)) ||
      typeof edgeMode !== 'string' || edgeMode.length > 40 || typeof showReferences !== 'boolean') return;
  // The file or symbol level open below a leaf box, if any.
  const validFlow = flow && typeof flow === 'object' && shortText(flow.box, 1000) && (flow.file === undefined || shortText(flow.file)) ?
    { box: flow.box, ...(flow.file !== undefined && { file: flow.file }) } : undefined;
  const validPerspective = perspective === 'semantic' || perspective === 'structural' ? perspective : undefined;
  const validStructuralExpanded = idList(structuralExpanded) ? [...structuralExpanded] : undefined;
  return { expanded: [...expanded], scope, selected: [...selected], edgeMode, showReferences,
    ...(validFlow && { flow: validFlow }),
    ...(validPerspective && { perspective: validPerspective }),
    ...(validStructuralExpanded && { structuralExpanded: validStructuralExpanded }) };
}
const EXPLAIN_IDS = 500;
// Where the structure came from: our native engine stamps its version, anything else is a CodeBoarding file.
function provenance(metadata) {
  const generator = metadata?.generator;
  const source = typeof generator === 'string' && generator.startsWith('alpha-native@') ?
    'Alpha native ' + generator.slice('alpha-native@'.length) : 'CodeBoarding';
  return typeof metadata?.naming === 'string' && metadata.naming !== 'local' ? source + ' · names by AI' : source;
}
const engineNames = { claude: 'Claude', codex: 'Codex' };
const digest = value => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 16);

// Level 0 (user, apps, services, stores) needs the runtime model. Build it locally, without AI, the first time.
// Kept in memory only: a missing file still offers Build, a corrupt file still shows its notice.
async function defaultBuildRuntime(root) {
  if (await localFile(root, MODEL_PATH)) return null;
  const { buildSystemModel } = require('./architect.cjs');
  const { model } = await buildSystemModel(root, { llm: false, dryRun: true });
  return model;
}

function createUnifiedTab({ vscode, root, post, onAnalyze, onTourSeen, engineOptions, initialComparison, globalState, workspaceState, runEngine,
  storageDirectory, askAgent = defaultAskAgent, runNative = runNativeEngineInWorker, isVisible = () => true,
  isBusy = () => false, log = message => console.error(message), buildRuntime = defaultBuildRuntime, revealPanel }) {
  let autoRuntime;
  let ready = false;
  let disposed = false;
  let revision = 0;
  let scheduled;
  let files = new Set();
  let claimLinks = new Map();
  let docLinks = new Set();
  const loadDocStructure = createDocStructureLoader();
  let hasClaims = false;
  let comparison;
  let comparisonId = 0;
  let comparisonBuild = 0;
  let publishedComparisonId;
  let source;
  let imported;
  let revealMap = false;
  let selectionRun;
  let latest;
  let explainRun;
  const explainConsent = new Set();
  let viewStateSent = false;
  let nativeRun;
  let nativeFailure;
  let updateTimer;
  let updateRunning = false;
  let updateQueued = false;
  const nativeAbort = new AbortController();
  const explainCache = new Map();
  const journeyCache = new Map();
  const journeyRuns = new Set();

  async function publish(message, current, nextFiles = new Set(), nextSource) {
    if (disposed || current !== revision) return;
    files = nextFiles;
    source = nextSource;
    publishedComparisonId = message.comparisonId;
    hasClaims = !!(message.intent || message.intentError || message.intentNote);
    const entries = message.intent ? [...Object.values(message.intent.byBox).flat(), ...message.intent.unlinked] : [];
    claimLinks = new Map(entries.map(entry => [entry.claimId, entry]));
    docLinks = new Set();
    if (message.docStructure) {
      const { withoutCode, byBox, undescribedCalls } = message.docStructure;
      const add = (entry, line = entry?.line) => { if (entry) docLinks.add(JSON.stringify([entry.doc, line])); };
      for (const entry of withoutCode) add(entry);
      for (const { fromDoc, toDoc } of undescribedCalls) {
        add(fromDoc);
        add(toDoc);
      }
      for (const { catalog, readme, steps } of Object.values(byBox)) {
        add(catalog);
        add(readme);
        for (const step of steps ?? []) {
          add(step);
          add(step, step.titleLine);
        }
      }
      message.docStructureRevision = current;
    }
    if (message.model?.fromDocs) {
      const { file, line } = message.model.descriptionSource;
      docLinks.add(JSON.stringify([file, line]));
      message.docStructureRevision = current;
    }
    if (revealMap) {
      message.reveal = true;
      revealMap = false;
    }
    if (message.type === 'unified') message.tourSeen = globalState?.get(tourSeenKey) === true;
    if (message.type === 'unified' && !viewStateSent) {
      viewStateSent = true;
      const saved = !message.model?.comparison && !message.imported && !comparison ? validViewState(workspaceState?.get(viewStateKey(root))) : undefined;
      if (saved) message.viewState = saved;
    }
    latest = message.type === 'unified' ? { message, source: nextSource, comparison: !!message.model?.comparison } : undefined;
    await post(message);
  }

  async function intentData(model, modelBytes, verified) {
    if (!verified) {
      return { intentNote: 'Document checks omitted because we could not verify the imported analysis against this workspace.' };
    }
    try {
      const intent = await loadUnifiedIntent(root, model, engineOptions?.().pythonOptions);
      if (intent && modelBytes + Buffer.byteLength(JSON.stringify(intent)) > MAX_MODEL_BYTES) {
        return { intentError: 'The document claims exceed the 8 MiB map limit.' };
      }
      return intent ? { intent } : {};
    } catch (error) {
      return { intentError: 'Could not check document claims. ' + error.message };
    }
  }

  async function documentData(model, modelBytes, head, base) {
    const verified = head.workspaceVerified && (!base || base.workspaceVerified);
    const claims = await intentData(model, modelBytes, verified);
    if (!verified) return claims;
    try {
      const structure = await loadDocStructure(head.root, head.commit);
      const docStructure = attachDocStructure(model, structure, head.analysis, head.siteKinds);
      if (modelBytes + Buffer.byteLength(JSON.stringify({ ...claims, docStructure })) > MAX_MODEL_BYTES) {
        return { ...claims, docStructureNote: 'Document structure exceeds the 8 MiB map limit.' };
      }
      const visible = structure.catalog.length || structure.steps.length || Object.keys(docStructure.byBox).length;
      return { ...claims, ...(visible && { docStructure }), docStructureNote: structure.note };
    } catch {
      return { ...claims, docStructureNote: 'Document structure could not be read.' };
    }
  }

  async function prepareSide(side, signal) {
    const workspace = await realpath(root);
    const workspaceVerified = await verifiesWorkspaceImport(workspace, side);
    return prepareUnifiedSide({ ...side, root: workspaceVerified ? workspace : side.root, workspaceVerified }, {
      pythonOptions: engineOptions?.().pythonOptions, signal, repositoryEvidence: workspaceVerified
    });
  }

  async function refresh(current) {
    let analysis;
    try {
      analysis = imported?.analysis ?? await loadAnalysis(root);
    } catch (error) {
      return publish({ type: 'unified-missing', reason: error.message + ' Run Analyze Structure again.' }, current);
    }
    if (disposed || current !== revision) return;
    if (!analysis && nativeFailure) return publish({ type: 'unified-missing', reason: nativeFailure }, current);
    if (!analysis) {
      // No analysis yet: build it here, locally and without AI. A failure is shown once, not retried on every refresh.
      try {
        nativeRun ??= Promise.resolve(runNative(root, { signal: nativeAbort.signal,
          python: engineOptions?.().pythonOptions?.pythonExecutable || undefined })).finally(() => { nativeRun = undefined; });
        await nativeRun;
        analysis = await loadAnalysis(root);
      } catch (error) {
        if (disposed || nativeAbort.signal.aborted) return;
        nativeFailure = error.message;
        return publish({ type: 'unified-missing', reason: nativeFailure }, current);
      }
      if (disposed || current !== revision) return;
    }
    if (!analysis) {
      return publish({ type: 'unified-missing', reason: 'This repository has not been analysed yet. Run Analyze Structure.' }, current);
    }

    let model;
    let evidence;
    let bytes;
    let stored;
    let nextSource;
    try {
      stored = imported ? null : await loadModel(root);
      if (!imported && !stored) {
        // One shared build: a refresh that starts while it runs waits for it instead of rendering without Level 0.
        autoRuntime ??= Promise.resolve().then(() => buildRuntime(root))
          .catch(error => { log('Running-system model: ' + error.message); return null; });
        stored = await autoRuntime;
      }
      if (disposed || current !== revision) return;
      nextSource = imported ? { ...imported, model: stored } : { root, label: ANALYSIS_PATH, analysis, model: stored };
      const side = await prepareSide(nextSource);
      model = composeUnified({ ...side, model: side.runtimeModel ?? stored });
      const testSourceHashes = await attachTestFiles(model, side.proof);
      if (side.workspaceVerified !== false) {
        await attachUnanalysedFiles(model, side);
        await attachDeviceNodes(model, side.root);
      }
      nextSource = { ...nextSource, root: side.root, workspaceVerified: side.workspaceVerified,
        siteKinds: side.siteKinds, testSourceHashes };
      bytes = Buffer.byteLength(JSON.stringify(model));
      if (bytes > MAX_MODEL_BYTES) {
        return publish({ type: 'unified-error',
          reason: 'The unified map is ' + bytes.toLocaleString('en-US') +
            ' bytes. The limit is 8 MiB. Run analysis on a smaller workspace folder.' }, current);
      }
      evidence = indexedFiles(analysis, side.runtimeModel ?? stored, model);
    } catch {
      return publish({ type: 'unified-error', reason: 'Could not build the unified view. Rebuild the map and run analysis again.' }, current);
    }
    const documents = await documentData(model, bytes, nextSource);
    if (disposed || current !== revision) return;
    // Only the native engine writes health.json and flows.json beside its own analysis; any other structure gets
    // neither, so an old native report never shows as the health of a CodeBoarding map.
    const native = isNativeAnalysis(analysis);
    const health = imported || !native ? null : await loadHealth(root);
    if (disposed || current !== revision) return;
    const readiness = imported ? null : await loadReadiness(root);
    if (disposed || current !== revision) return;
    const loaded = imported || !native ? null : await loadFlows(root);
    if (disposed || current !== revision) return;
    const callGraph = loaded ? callGraphOf(analysis, loaded.calls) : null;
    const flows = callGraph ? { entries: loaded.entries, paths: loaded.paths } : null;
    const docstrings = nextSource.workspaceVerified !== false ? await loadDocstrings(nextSource.root ?? root, analysis.files.keys()) : new Map();
    if (disposed || current !== revision) return;
    const featureSources = nextSource.workspaceVerified !== false ? await collectFeatureSources(nextSource.root ?? root, analysis.files.keys()) : new Map();
    if (disposed || current !== revision) return;
    const features = discoverFeatures({ analysis, flows: loaded, callGraph, sources: featureSources });
    const verified = nextSource.workspaceVerified !== false;
    const treeCache = verified ? await loadProjectTreeCache(nextSource.root ?? root) : { descriptions: {}, summary: null };
    const lead = treeCache.summary ?? (verified ? await loadReadmeLead(nextSource.root ?? root) : null);
    const anatomy = verified && !imported ? await loadAnatomyExtras(nextSource.root ?? root) : {};
    if (disposed || current !== revision) return;
    const projectFiles = verified && !imported ? await listWorkspaceFiles(nextSource.root ?? root).catch(() => null) : null;
    const structural = buildStructuralModel(analysis, loaded?.calls ?? [], { ...(projectFiles?.length && { files: projectFiles }), extras: anatomy, docstrings, descriptions: treeCache.descriptions, testFiles: testFilesByTarget(model) });
    const meaning = nextSource.workspaceVerified !== false ?
      await meaningData({ root: nextSource.root ?? root, analysis, features, sources: featureSources, anatomy }).catch(() => ({ insights: [], layers: null })) :
      { insights: [], layers: null };
    if (disposed || current !== revision) return;
    return publish({ type: 'unified', model, structural, features, insights: meaning.insights, layers: meaning.layers, lead, descriptions: treeCache.descriptions, anatomy, imported: !!imported, health, readiness, flows, callGraph, ...documents,
      overview: unifiedOverview(model, documents.intent, documents.docStructure), structureSource: provenance(analysis.metadata),
      ...unifiedFingerprints(analysis, stored) }, current, evidence, nextSource);
  }

  function schedule(refreshMap) {
    if (!ready || disposed || (refreshMap && comparison)) return;
    if (refreshMap) files.clear();
    claimLinks.clear();
    const current = ++revision;
    clearTimeout(scheduled);
    scheduled = setTimeout(() => {
      (comparison ? refreshComparison(current) : refresh(current)).catch(() => {});
    }, 100);
  }

  const watchers = [ANALYSIS_PATH, MODEL_PATH, CLAIMS, STATE + '/turn-*.json'].map(file => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), file));
    const changed = () => schedule(file === ANALYSIS_PATH || file === MODEL_PATH);
    watcher.onDidCreate(changed);
    watcher.onDidChange(changed);
    watcher.onDidDelete(changed);
    return watcher;
  });
  // An agent's show_feature / show_file call writes a target into view.json; the open map follows it.
  const agentView = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), VIEW));
  async function forwardAgentFocus() {
    if (!ready || disposed || comparison) return;
    try {
      const file = await localFile(root, VIEW);
      const report = file && await readJson(file, 128 * 1024);
      const target = validateTarget(report?.target);
      if (!target || disposed) return;
      const note = Array.isArray(report.notes) && typeof report.notes[0] === 'string' ? report.notes[0].slice(0, 500) : undefined;
      await post({ type: 'agent-focus', target, note });
    } catch { /* a missing or malformed view.json is not a focus request */ }
  }
  agentView.onDidCreate(forwardAgentFocus);
  agentView.onDidChange(forwardAgentFocus);
  watchers.push(agentView);
  for (const pattern of ['*.md', 'docs/**/*.{md,puml}', '**/README.md']) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), pattern));
    const changed = () => { if (!comparison?.head.commit) schedule(false); };
    watcher.onDidCreate(changed);
    watcher.onDidChange(changed);
    watcher.onDidDelete(changed);
    watchers.push(watcher);
  }

  // Update on save: only for the working tree's own map (never a comparison or an imported file), only while the tab is shown.
  const updateWanted = () => !disposed && !comparison && !imported && !initialComparison && isVisible() && !isBusy() &&
    vscode.workspace.getConfiguration('architectureAssessment').get('updateOnSave', true) !== false;

  // Only a map Alpha's native engine wrote is refreshed here; a CodeBoarding file is never overwritten by a save.
  async function hasNativeMap() {
    const generator = source?.analysis?.metadata?.generator;
    if (source?.analysis) return typeof generator === 'string' && generator.startsWith('alpha-native@');
    // No analysis loaded yet: a state file left by an earlier native run decides.
    return !!await localStat(root, STATE_PATH).catch(() => null);
  }

  function updateText(update) {
    if (!update) return undefined;
    if (update.rebuilt) {
      return update.reason === 'many files changed' ? 'Map rebuilt: many files changed' :
        update.reason === 'no previous map' ? 'Map built' : 'Map rebuilt: engine updated';
    }
    const count = ['added', 'changed', 'deleted'].reduce((sum, key) => sum + (update[key]?.length ?? 0), 0);
    if (!count) return undefined; // nothing changed: no status
    const kept = update.kept ?? 0;
    return `Updated ${count} ${count === 1 ? 'file' : 'files'} · ${kept} ${kept === 1 ? 'box' : 'boxes'} kept`;
  }

  function scheduleUpdate() {
    if (!updateWanted()) return;
    if (updateRunning) {
      updateQueued = true;
      return;
    }
    clearTimeout(updateTimer);
    updateTimer = setTimeout(runUpdate, UPDATE_DELAY_MS);
  }

  async function runUpdate() {
    if (!updateWanted() || updateRunning) return;
    if (nativeRun) return scheduleUpdate(); // the tab's own first run is still going: look again in 2 s
    updateRunning = true;
    try {
      if (!await hasNativeMap()) return;
      // Incremental and local: no `full`, no naming hook, so new boxes get local names and kept boxes keep theirs.
      const run = await runNative(root, { signal: nativeAbort.signal,
        python: engineOptions?.().pythonOptions?.pythonExecutable || undefined });
      if (disposed) return;
      const text = updateText(run?.update);
      if (text) post({ type: 'unified-update-status', text });
      schedule(true);
    } catch (error) {
      // A failed background update leaves the current map as it is.
      if (!disposed && !nativeAbort.signal.aborted) log(`Map update after save failed. ${error?.message ?? error}`);
    } finally {
      updateRunning = false;
      if (updateQueued && !disposed) {
        updateQueued = false;
        scheduleUpdate();
      }
    }
  }

  function sourceChanged(file) {
    const head = comparison?.head ?? source;
    const evidenceChanged = !head?.commit && (head?.workspaceVerified ?? !imported) && evidenceSourcePath(file);
    if (evidenceChanged && comparison) comparison.needsEvidence = true;
    if (evidenceChanged || hasClaims) schedule(false);
    if (ENGINE_SOURCE.test(file)) scheduleUpdate();
  }

  async function reload(reveal = false) {
    if (disposed || (comparison && !reveal)) return;
    nativeFailure = undefined;
    revealMap ||= reveal;
    if (!ready) return;
    files.clear();
    claimLinks.clear();
    clearTimeout(scheduled);
    const current = ++revision;
    await (comparison ? refreshComparison(current) : refresh(current));
  }

  async function importAnalysis(file) {
    const text = await readAnalysisText(file);
    let analysis;
    try {
      analysis = parseAnalysis(text);
    } catch (error) {
      if (/^CodeBoarding analysis: metadata(?:\.format_version)? must be /.test(error.message) &&
          JSON.parse(text)?.metadata?.format_version === undefined) return false;
      throw error;
    }
    if (disposed) return true;
    comparisonBuild++;
    const folder = path.dirname(file);
    imported = { analysis, label: file, importPath: file,
      root: path.basename(folder) === '.codeboarding' ? path.dirname(folder) : root };
    comparison = undefined;
    selectionRun?.abort();
    explainRun?.abort();
    await reload(true);
    return true;
  }

  async function useLocal() {
    comparisonBuild++;
    imported = undefined;
    comparison = undefined;
    selectionRun?.abort();
    explainRun?.abort();
    await reload(true);
  }

  function compareStatus(state, message) {
    return post({ type: 'unified-compare-status', state, message });
  }

  async function refreshComparison(current) {
    const selected = comparison;
    const updated = selected.needsEvidence ? await buildComparison(selected.inputs) : selected;
    if (disposed || current !== revision || selected !== comparison) return;
    const { model, bytes } = updated;
    const documents = await documentData(model, bytes, updated.head, updated.base);
    if (disposed || current !== revision || selected !== comparison) return;
    if (updated !== selected) Object.assign(selected, updated, { needsEvidence: false });
    const { reveal } = selected;
    selected.reveal = false;
    const health = await comparisonHealth(selected.inputs);
    if (disposed || current !== revision || selected !== comparison) return;
    selected.health = health;
    await publish({ type: 'unified', model, reveal, imported: !!imported, health, comparisonId: selected.id,
      comparisonKind: selected.lines === undefined ? 'file' : 'git', ...documents,
      overview: unifiedOverview(model, documents.intent, documents.docStructure) }, current);
  }

  // Health of both sides for a Git comparison; a working-tree head reads the live report. Anything else has none.
  async function comparisonHealth({ base, head, lines }) {
    if (lines === undefined) return null;
    const report = async side => side.health !== undefined ? side.health : side.commit || !isNativeAnalysis(side.analysis) ? null : loadHealth(root);
    return { base: (await report(base)) ?? null, head: (await report(head)) ?? null };
  }

  async function buildComparison(sides, signal) {
    const [base, head] = await Promise.all([prepareSide(sides.base, signal), prepareSide(sides.head, signal)]);
    // The workspace analysis is the normal map; imported or file comparisons have no such reference.
    const normal = imported ? undefined : { analysis: (await loadAnalysis(root).catch(() => null)) ?? undefined };
    const model = composeComparison(base, head, sides.lines, { normal: normal?.analysis ? normal : undefined });
    const testSourceHashes = await attachTestFiles(model, head.proof);
    if (head.workspaceVerified !== false) await attachUnanalysedFiles(model, head);
    const bytes = Buffer.byteLength(JSON.stringify(model));
    if (bytes > MAX_MODEL_BYTES) {
      throw new Error('The comparison exceeds the 8 MiB map limit. Compare a smaller workspace folder.');
    }
    const prepared = ({ root, workspaceVerified, siteKinds }) => ({ root, workspaceVerified, siteKinds });
    return { base: { ...sides.base, ...prepared(base) }, head: { ...sides.head, ...prepared(head), testSourceHashes },
      model, bytes, evidence: {
        base: indexedFiles(base.analysis, base.runtimeModel ?? base.model),
        head: indexedFiles(head.analysis, head.runtimeModel ?? head.model, model)
      } };
  }

  async function showComparison(sides, reveal = false) {
    if (disposed) return;
    if (reveal) selectionRun?.abort();
    explainRun?.abort();
    const build = ++comparisonBuild;
    const data = await buildComparison(sides, reveal ? undefined : selectionRun?.signal);
    if (disposed || build !== comparisonBuild) return;
    revealMap = false;
    clearTimeout(scheduled);
    comparison = { ...data, inputs: sides, lines: sides.lines, id: ++comparisonId, reveal };
    claimLinks.clear();
    await refreshComparison(++revision);
  }

  function labelFor(commit, ref) {
    return (ref ? ref + ' · ' : '') + commit.slice(0, 7);
  }

  async function pickComparison() {
    if (selectionRun) return;
    const controller = new AbortController();
    const { signal } = controller;
    selectionRun = controller;
    const active = () => !disposed && !signal.aborted && selectionRun === controller;
    let errorMessage;
    try {
      const choice = await vscode.window.showQuickPick(['Analysis file', 'Git branch'], { title: 'Compare with…' });
      if (!choice || !active()) return;
      let sides;
      if (choice === 'Analysis file') {
        const [selected] = await vscode.window.showOpenDialog({
          title: 'Select an analysis file', defaultUri: vscode.Uri.file(root), canSelectMany: false, filters: { JSON: ['json'] }
        }) ?? [];
        if (!selected || !active()) return;
        await compareStatus('running', 'Reading the analysis file…');
        const analysisFile = selected.fsPath;
        const folder = path.dirname(analysisFile);
        const base = comparison?.inputs.head ?? imported ?? source ?? { root, label: ANALYSIS_PATH,
          analysis: await loadAnalysis(root), model: await loadModel(root) };
        if (!base.analysis) throw new Error('Run Analyze Structure first.');
        const relative = path.relative(root, analysisFile);
        const inside = relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
        const head = { root: path.basename(folder) === '.codeboarding' ? path.dirname(folder) : inside ? root : undefined,
          label: inside ? relative : analysisFile, importPath: analysisFile, analysis: await readAnalysis(analysisFile), model: base.model };
        sides = { base, head };
      } else {
        if (vscode.workspace.isTrusted === false) throw new Error('Trust this workspace before analyzing structure.');
        const branches = await listBranches(root);
        if (!active()) return;
        const branch = await vscode.window.showQuickPick(branches.map(item => ({
          label: item.label || item.ref, description: item.ref, ref: item.ref
        })), { title: 'Select a branch to compare with its merge base' });
        if (!branch || !active()) return;
        await compareStatus('running', 'Analyzing the committed trees…');
        const pair = await comparisonCommits(root, { branch: branch.ref });
        if (!active()) return;
        sides = await vscode.window.withProgress({
          title: 'Comparing Git on the architecture map', location: vscode.ProgressLocation.Notification, cancellable: true
        }, async (progress, token) => {
          const registration = token.onCancellationRequested(() => controller.abort());
          try {
            if (token.isCancellationRequested) controller.abort();
            return await branchComparison(root, { ...pair, baseLabel: labelFor(pair.base, 'Merge base'),
              headLabel: labelFor(pair.head, branch.label) }, {
              ...engineOptions?.(), signal, onProgress: message => progress.report({ message })
            });
          } finally {
            registration.dispose();
          }
        });
      }
      if (active()) await showComparison(sides);
    } catch (error) {
      if (active()) errorMessage = error.message;
    } finally {
      const current = selectionRun === controller;
      if (current) selectionRun = undefined;
      if (!disposed && current) await compareStatus(errorMessage ? 'error' : 'idle', errorMessage);
    }
  }

  async function rememberTour() {
    if (!globalState || globalState.get(tourSeenKey) === true) return;
    await globalState.update(tourSeenKey, true);
    await onTourSeen?.();
  }

  function notifyTourSeen() {
    if (ready && !disposed) return post({ type: 'unified-tour-seen' });
  }

  function explainFailure(reason) {
    return post({ type: 'unified-explain-status', state: 'error', message: reason });
  }

  // The connected coding agent explains first: the facts on screen go to a request file, the agent reads them
  // through MCP and posts its answer back. Undefined when no agent can take it, so the CLI runs instead.
  async function explainWithAgent(model, options, fingerprint, signal, status) {
    const { level, facts, boxes } = levelFacts(model, options);
    if (!facts.length) throw new Error('This level has no facts to explain.');
    const requestKey = levelKey(fingerprint, options);
    const startedAt = Date.now();
    const packet = [
      'Alpha Architecture: explain the map level I am looking at.',
      'Use the Alpha Architecture MCP server ("architecture"). If its tools are unavailable, tell me to run ' +
        '"Alpha Architecture: Connect Coding Agent".',
      `Call get_level_facts with {"key":"${requestKey}"}.`,
      `Then call post_explanation with the same key: eli5 first (1-2 plain sentences a newcomer understands), then up to 6 ` +
        'sentences, up to 4 gaps and box role names. Also give up to 8 steps that walk a newcomer through how a request or the work ' +
        'flows across the boxes; each step names 1-6 box IDs from the boxes list and cites fact IDs. Every item cites fact IDs. Use only those facts.'
    ].join('\n');
    const answer = await askAgent({ vscode, root, storageDirectory, packet, signal,
      prepare: () => writeExplainRequest(root, { key: requestKey, fingerprint, level, facts, boxes }),
      isCurrent: () => !disposed && !signal.aborted,
      // The file is checked again here: the server's check is not the only way a file can get there.
      read: async () => {
        const posted = await readExplanation(root, requestKey);
        if (posted?.key !== requestKey || !(posted.postedAt >= startedAt) || posted.postedAt > Date.now() + 60000 ||
            posted.fingerprint?.analysisFingerprint !== fingerprint.analysisFingerprint ||
            posted.fingerprint?.modelFingerprint !== fingerprint.modelFingerprint) return undefined;
        const checked = validateExplanation(posted, facts, boxes);
        if (!checked.eli5.length) return undefined;
        return { ...checked, dropped: checked.dropped + (Number.isInteger(posted.dropped) ? posted.dropped : 0) };
      },
      onWaiting: target => status('waiting-agent', { agent: target.name, startedAt })
    });
    if (answer.via === 'unavailable') {
      if (answer.reason === 'attach' && !signal.aborted) {
        vscode.window.showInformationMessage(`The request could not be placed in the ${answer.agent} chat, so the CLI is used instead.`);
      }
      return undefined;
    }
    if (!answer.result) return { timeout: answer.agent };
    const { eli5, sentences, gaps, names, steps = [], dropped } = answer.result;
    return { reply: { via: 'agent', engine: answer.agent, level, requestKey, eli5, sentences, gaps, names, steps, dropped, fingerprint,
      facts: facts.map(({ id, kind, text, refs, cite }) => ({ id, kind, text, refs, ...(cite && { cite }) })) } };
  }

  async function explain(message) {
    if (explainRun) return;
    const view = latest;
    const unified = view?.message;
    if (!unified || view.comparison || comparison) {
      return explainFailure('AI summaries are available for the current local map only, not for comparisons.');
    }
    if (imported && !view.source?.workspaceVerified) {
      return explainFailure('AI summaries are unavailable for an imported analysis that could not be verified against this workspace.');
    }
    const fingerprint = { analysisFingerprint: unified.analysisFingerprint, modelFingerprint: unified.modelFingerprint };
    if (message.fingerprint?.analysisFingerprint !== fingerprint.analysisFingerprint ||
        message.fingerprint?.modelFingerprint !== fingerprint.modelFingerprint) {
      return explainFailure('The map changed. Select the level again and retry.');
    }
    const id = value => typeof value === 'string' && value ? value : undefined;
    const selected = id(message.selected);
    const scope = selected ? undefined : id(message.scope);
    const open = Array.isArray(message.expanded) && message.expanded.length <= EXPLAIN_IDS ?
      message.expanded.filter(item => typeof item === 'string').sort() : [];
    const known = new Set(unified.model.nodes.map(node => node.id));
    if ((selected && !known.has(selected)) || (scope && !known.has(scope))) {
      return explainFailure('The selected box is unavailable on the current map.');
    }
    const key = JSON.stringify([selected ?? null, scope ?? null, selected ? [] : open]);
    const cacheKey = JSON.stringify([fingerprint.analysisFingerprint, fingerprint.modelFingerprint,
      digest([unified.docStructure, unified.intent]), key]);
    const cached = explainCache.get(cacheKey);
    if (cached) return post({ ...cached, cached: true });
    if (vscode.workspace.isTrusted === false) return explainFailure('Trust this workspace before explaining a level.');
    const controller = new AbortController();
    const { signal } = controller;
    explainRun = controller;
    const status = (state, extra = {}) => { if (!disposed) return post({ type: 'unified-explain-status', state, key, ...extra }); };
    try {
      const options = { scope, selected, expanded: open, docStructure: unified.docStructure, intent: unified.intent };
      // The CLI runs in the background by default; the chat agent only when the user asks for it.
      const viaAgent = message.agent !== true ? undefined : await explainWithAgent(unified.model, options, fingerprint, signal, status);
      if (viaAgent?.timeout) return void await status('timeout', { agent: viaAgent.timeout });
      if (viaAgent?.reply) {
        const reply = { type: 'unified-explain', key, ...viaAgent.reply };
        explainCache.set(cacheKey, reply);
        if (explainCache.size > 20) explainCache.delete(explainCache.keys().next().value);
        if (!disposed) await post(reply);
        return void await status('idle');
      }
      const { engine, executable } = await selectEngine(vscode, vscode.Uri.file(root));
      if (!executable) {
        throw new Error(`The ${engine} CLI was not found. Install it or set architectureAssessment.${engine}Executable.`);
      }
      const result = await explainLevel(unified.model, { scope, selected, expanded: open,
        docStructure: unified.docStructure, intent: unified.intent }, {
        // A small, fast model is enough to summarise a few dozen facts.
        engine, executable, signal, run: runEngine, ...(engine === 'claude' && { model: 'haiku' }),
        onConsent: async ({ engine: name, facts, bytes }) => {
          // Asked once per engine while this tab is open.
          if (explainConsent.has(name)) {
            await status('running-cli', { agent: `${engineNames[name] ?? name} CLI`, startedAt: Date.now() });
            return true;
          }
          const answer = await vscode.window.showWarningMessage(`Explain this level with ${engineNames[name] ?? name}? ` +
            `About ${Math.max(1, Math.round(bytes / 4000))}k tokens in. Sends ${facts} facts (names, counts, file paths, one-line document summaries). No source code.`,
          { modal: true }, 'Explain');
          if (answer !== 'Explain' || disposed || signal.aborted) return false;
          explainConsent.add(name);
          await status('running-cli', { agent: `${engineNames[name] ?? name} CLI`, startedAt: Date.now() });
          return true;
        }
      });
      if (!result || signal.aborted) return void await status('idle');
      const reply = { type: 'unified-explain', key, via: 'cli', requestKey: levelKey(fingerprint, options), level: result.level, engine: result.engine, eli5: result.eli5,
        sentences: result.sentences,
        gaps: result.gaps, names: result.names, steps: result.steps, dropped: result.dropped, fingerprint, ...(result.usage && { usage: result.usage }),
        facts: result.facts.map(({ id: factId, kind, text, refs, cite }) => ({ id: factId, kind, text, refs, ...(cite && { cite }) })) };
      explainCache.set(cacheKey, reply);
      if (explainCache.size > 20) explainCache.delete(explainCache.keys().next().value);
      if (!disposed) await post(reply);
      await status('idle');
    } catch (error) {
      await status(signal.aborted ? 'idle' : 'error', signal.aborted ? {} : { message: error.message });
    } finally {
      if (explainRun === controller) explainRun = undefined;
    }
  }

  // Data journeys for the local map on screen. Computed once per fingerprint on the first request, then cached.
  async function journeys(message) {
    const view = latest;
    const unified = view?.message;
    const fingerprint = message?.fingerprint ?? null;
    const reply = extra => disposed ? undefined : post({ type: 'unified-journeys', fingerprint, ...extra });
    if (!unified?.model || view.comparison || comparison || imported) {
      return reply({ error: 'Data journeys are available for the local map only.' });
    }
    if (fingerprint?.analysisFingerprint !== unified.analysisFingerprint ||
        fingerprint?.modelFingerprint !== unified.modelFingerprint) {
      return reply({ error: 'stale' });
    }
    const key = JSON.stringify([unified.analysisFingerprint, unified.modelFingerprint]);
    if (!journeyCache.has(key)) {
      const controller = new AbortController();
      journeyRuns.add(controller);
      const run = buildDataJourneys({ root: view.source?.root ?? root, unified: unified.model,
        analysis: view.source?.analysis, signal: controller.signal,
        sourceGraph: (directory, _options, options) => sourceGraph(directory, engineOptions?.().pythonOptions, options) })
        .finally(() => journeyRuns.delete(controller));
      journeyCache.set(key, run);
      run.catch(() => journeyCache.delete(key));
      if (journeyCache.size > 3) journeyCache.delete(journeyCache.keys().next().value);
    }
    try {
      return await reply({ dataJourneys: await journeyCache.get(key) });
    } catch (error) {
      return reply({ error: 'Could not build data journeys. ' + (error?.message ?? 'Unknown error.') });
    }
  }

  // The map the user is looking at, for Ask. Comparisons are not asked: their ids and facts mix two revisions.
  function askContext() {
    const view = latest;
    if (disposed || !view?.message?.model || view.comparison || comparison) return undefined;
    const { model, docStructure, intent, analysisFingerprint, modelFingerprint } = view.message;
    return { model, docStructure, intent, analysisFingerprint, modelFingerprint: modelFingerprint ?? null };
  }

  async function receive(message) {
    if (disposed) return;
    if (message?.type === 'unified-anatomy-docs') {
      if (typeof message.file !== 'string') return;
      let docs = {};
      try {
        const target = await localFile(root, message.file);
        if (!target) return;
        const info = await stat(target);
        if (!info.isFile() || info.size > 512 * 1024) return;
        const text = await readFile(target, 'utf8');
        docs = symbolDocs(message.file, text);
      } catch {
        docs = {};
      }
      if (!disposed) await post({ type: 'unified-anatomy-docs', file: message.file, docs });
      return;
    }
    if (message?.type === 'unified-explain') return explain(message);
    if (message?.type === 'unified-explain-cancel') return void explainRun?.abort();
    if (message?.type === 'unified-journeys') return journeys(message);
    if (message?.type === 'unified-tour-seen') return rememberTour();
    if (message?.type === 'unified-view-state') {
      const state = validViewState(message.state);
      if (state && workspaceState) await Promise.resolve(workspaceState.update(viewStateKey(root), state)).catch(() => {});
      return;
    }
    if (message?.type === 'unified-ready') {
      if (message.tourSeen === true) await rememberTour();
      if (disposed) return;
      ready = true;
      if (initialComparison) {
        const sides = initialComparison;
        initialComparison = undefined;
        return showComparison(sides, true);
      }
      if (comparison) return refreshComparison(revision);
      return reload();
    }
    if (message?.type === 'unified-analyze') return onAnalyze?.();
    if (message?.type === 'unified-compare') return pickComparison();
    if (message?.type === 'unified-stop' && comparison) {
      comparisonBuild++;
      comparison = undefined;
      selectionRun?.abort();
      return reload();
    }
    // A Stop or Swap that cannot act says why, instead of doing nothing.
    if (message?.type === 'unified-stop' && !comparison) {
      return compareStatus('error', initialComparison ? 'The comparison is still loading; stop it once it shows.' : 'This map has no comparison to stop.');
    }
    if (message?.type === 'unified-swap' && (!comparison || selectionRun)) {
      return compareStatus('error', selectionRun ? 'Another comparison is still being picked or built; swap once it shows.' : 'This map has no comparison to swap.');
    }
    if (message?.type === 'unified-swap' && comparison && !selectionRun) {
      const { base, head, lines } = comparison.inputs;
      try {
        return await showComparison({ base: { ...head, health: comparison.health?.head }, head: { ...base, health: comparison.health?.base },
          lines: reverseComparisonLines(lines) });
      } catch (error) {
        return compareStatus('error', error.message);
      }
    }
    if (message?.type === 'reveal-in-explorer') {
      const { path: relative } = message;
      if (typeof relative !== 'string' || !relative || relative.length > 1000) return;
      const target = await localFile(root, relative).catch(() => null);
      if (!target || disposed) return;
      await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(target));
      // The Explorer takes focus when it reveals; give it back to the map.
      return revealPanel?.();
    }
    if (message?.type === 'unified-open-doc') {
      const claim = claimLinks.get(message.claimId);
      const line = claim?.lines?.[0];
      if (!claim || claim.unanchored || !Number.isSafeInteger(line) || line < 1) {
        vscode.window.showWarningMessage('The document location is unavailable on the current map.');
        return;
      }
      return openLocation(claim.doc, line);
    }
    if (message?.type === 'unified-open-doc-structure') {
      const { file, line, docStructureRevision } = message;
      if (docStructureRevision !== revision || !docLinks.has(JSON.stringify([file, line]))) {
        vscode.window.showWarningMessage('The document location is unavailable on the current map.');
        return;
      }
      return openLocation(file, line, comparison?.head ?? source, true);
    }
    if (message?.type !== 'unified-open-code') return;
    const { file, line, side = 'head' } = message;
    if (!['base', 'head'].includes(side) || !Number.isSafeInteger(line) || line < 1) {
      vscode.window.showWarningMessage('The source location is invalid.');
      return;
    }
    if (message.comparisonId !== publishedComparisonId || message.comparisonId !== comparison?.id) {
      vscode.window.showWarningMessage('The source location belongs to an earlier map. Select it again on the current map.');
      return;
    }
    const sideFiles = comparison ? comparison.evidence[side] : files;
    if (!sideFiles.has(file) || (!comparison && side === 'base')) {
      vscode.window.showWarningMessage('The source file is not indexed for this map.');
      return;
    }
    return openLocation(file, line, comparison ? comparison[side] : source);
  }

  async function openLocation(file, line, source, documentEvidence = false) {
    const current = revision;
    function mapStillCurrent() {
      if (disposed) return false;
      if (current === revision) return true;
      vscode.window.showWarningMessage('The map refreshed before the location could be opened. Select it again on the current map.');
      return false;
    }
    let uri;
    try {
      if (source?.commit) {
        const text = await readBaselineText(source.root, source.commit, file, { exactLocal: true });
        if (!mapStillCurrent()) return;
        if (text !== null) uri = historyDocument(vscode, file, text);
      } else {
        const sourceRoot = source ? source.root : root;
        const target = sourceRoot && await localFile(sourceRoot, file);
        if (!mapStillCurrent()) return;
        if (target) uri = vscode.Uri.file(target);
      }
      if (!uri) {
        vscode.window.showWarningMessage(source ? 'The source file is unavailable for this analysis.' : 'The document is unavailable for this map.');
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      if (!mapStillCurrent()) {
        if (source?.commit) historyDocuments.delete(uri.query);
        return;
      }
      const warning = !documentEvidence && source && !source.commit && sourceLineWarning(document,
        source.analysis.files.get(file)?.contentHash ?? source.testSourceHashes?.get(file));
      if (!warning && line > document.lineCount) {
        if (source?.commit) historyDocuments.delete(uri.query);
        vscode.window.showWarningMessage('The line is unavailable for this map.');
        return;
      }
      if (warning) vscode.window.showWarningMessage(warning);
      const position = new vscode.Position(line - 1, 0);
      await vscode.window.showTextDocument(document, {
        viewColumn: vscode.ViewColumn.Beside,
        ...(source?.commit && { preview: true }),
        ...(!warning && { selection: new vscode.Range(position, position) })
      });
    } catch (error) {
      if (uri && source?.commit) historyDocuments.delete(uri.query);
      throw error;
    }
  }

  function dispose() {
    disposed = true;
    nativeAbort.abort();
    selectionRun?.abort();
    explainRun?.abort();
    for (const controller of journeyRuns) controller.abort();
    clearTimeout(scheduled);
    clearTimeout(updateTimer);
    for (const watcher of watchers) watcher.dispose();
  }

  return { root, receive, reload, importAnalysis, useLocal, showComparison, sourceChanged, notifyTourSeen, dispose, askContext,
    isLocal: () => !imported && !comparison && !initialComparison };
}

module.exports = { createUnifiedTab, meaningData, loadAnalysis, loadFlows, callGraphOf, provenance, verifiesWorkspaceImport, loadReadmeLead };
