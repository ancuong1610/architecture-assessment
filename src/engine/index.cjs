'use strict';
// Native structure engine: facts -> entries -> boxes -> relations -> names -> v1 analysis.json + flows.json.

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { collectFacts, symbolKey } = require('./facts.cjs');
const { findEntries, tracePaths } = require('./entries.cjs');
const { clusterFiles } = require('./cluster.cjs');
const { buildRelations } = require('./relations.cjs');
const { nameClusters } = require('./names.cjs');
const { parseAnalysis } = require('../cb-analysis.cjs');

const GENERATOR = 'alpha-native@' + require('../../package.json').version;
const KINDS = new Map([['function', 'FUNCTION'], ['method', 'METHOD'], ['class', 'CLASS'], ['module', 'MODULE']]);
const byName = (a, b) => (a < b ? -1 : Number(a > b));

// Methods rows of one file; keys are qualified names, made unique with "#n" when two symbols share one.
function fileRows(facts, file, symbolsByFile) {
  const methods = {};
  const sorted = [...(symbolsByFile.get(file) ?? [])].sort((a, b) => a.start - b.start || byName(a.id, b.id));
  for (const s of sorted) {
    let key = s.qualifiedName;
    for (let n = 2; Object.hasOwn(methods, key); n++) key = `${s.qualifiedName}#${n}`;
    methods[key] = [s.start, s.end, KINDS.get(s.kind) ?? String(s.kind).toUpperCase(), s.hash ?? '', s.id];
  }
  return methods;
}

function compose({ facts, clusters, relations, names }) {
  const symbolsByFile = new Map();
  for (const s of facts.symbols.values()) {
    if (!symbolsByFile.has(s.file)) symbolsByFile.set(s.file, []);
    symbolsByFile.get(s.file).push(s);
  }
  const files = {};
  for (const file of [...facts.files.keys()].sort(byName)) {
    const methods = fileRows(facts, file, symbolsByFile);
    const module = (symbolsByFile.get(file) ?? []).find(s => s.kind === 'module');
    files[file] = { methods, content_hash: facts.files.get(file).hash, module_hash: module?.hash ?? '' };
  }
  const shallowIds = new Map();
  for (const [file, info] of [...facts.shallow].sort(([a], [b]) => byName(a, b))) {
    const id = symbolKey(file, '<module>');
    shallowIds.set(file, id);
    const module = file.replace(/\.[^./]*$/, '').split('/').join('.');
    files[file] = { methods: { [module]: [1, info.lineCount, 'MODULE', '', id] }, content_hash: '', module_hash: '' };
  }
  const idsOf = leafFiles => leafFiles.flatMap(file => shallowIds.has(file) ? [shallowIds.get(file)] :
    (symbolsByFile.get(file) ?? []).sort((a, b) => a.start - b.start || byName(a.id, b.id)).map(s => s.id));
  const component = cluster => {
    const name = names.get(cluster.id);
    return {
      component_id: cluster.id, name: name.name, description: name.description,
      key_entities: name.keyEntities, can_expand: cluster.children.length > 0,
      components: cluster.children.map(component),
      components_relations: cluster.children.length ? relations.scoped.get(cluster.id) ?? [] : [],
      ...(cluster.children.length ? {} : { file_methods: idsOf(cluster.files) })
    };
  };
  const reasons = {};
  for (const { reason } of facts.notAnalysed) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return {
    metadata: {
      format_version: 'v1', generator: GENERATOR, generated_at: new Date().toISOString(),
      repo_name: path.basename(facts.root), unresolved_calls: facts.unresolvedCalls,
      file_coverage_summary: {
        total_files: facts.totalFiles, analyzed: facts.files.size, not_analyzed: facts.notAnalysed.length,
        not_analyzed_by_reason: reasons, not_analyzed_files: facts.notAnalysed.map(({ file, reason }) => ({ file, reason }))
      }
    },
    description: '', files, components: clusters.map(component),
    components_relations: relations.rootRelations, edges: relations.edges
  };
}

function levelsOf(clusters, names) {
  const levels = [];
  const visit = (list, depth, parent) => {
    for (const c of list) {
      (levels[depth] ??= []).push({ id: c.id, parent, files: c.files, name: names.get(c.id).name,
        description: names.get(c.id).description });
      visit(c.children, depth + 1, c.id);
    }
  };
  visit(clusters, 0, null);
  return levels;
}

async function writeAtomic(targets, signal) {
  const temps = [];
  try {
    for (const { dir, name, text, validate } of targets) {
      await fs.mkdir(dir, { recursive: true });
      const temp = path.join(dir, `.${name.replace(/\.json$/, '')}-${crypto.randomBytes(6).toString('hex')}.tmp`);
      temps.push({ temp, final: path.join(dir, name) });
      await fs.writeFile(temp, text);
      if (validate) parseAnalysis(text);
    }
    signal?.throwIfAborted();
    for (const { temp, final } of temps) await fs.rename(temp, final);
  } catch (error) {
    await Promise.all(temps.map(({ temp }) => fs.rm(temp, { force: true })));
    throw error;
  }
}

async function runNativeEngine(root, { signal, onProgress, python, outputDir, naming, _compose = compose } = {}) {
  const started = Date.now();
  root = path.resolve(root);
  const step = message => { signal?.throwIfAborted(); onProgress?.(message); };
  const guard = () => signal?.throwIfAborted();

  step('Reading code');
  const facts = await collectFacts(root, { signal, python });
  guard();
  step('Finding entry points');
  const entries = await findEntries(facts);
  const { paths, reach } = tracePaths(facts, entries, { maxDepth: 8 });
  guard();
  step('Grouping into boxes');
  const clusters = clusterFiles(facts, reach);
  guard();
  step('Linking boxes');
  const relations = buildRelations(facts, clusters);
  const names = nameClusters(facts, clusters, entries);
  if (naming) {
    const override = await naming(levelsOf(clusters, names));
    for (const [id, value] of override ?? []) {
      const current = names.get(id);
      if (!current || !value) continue;
      if (typeof value.name === 'string' && value.name) current.name = value.name;
      if (typeof value.description === 'string') current.description = value.description;
    }
  }
  guard();
  step('Writing the map');
  const analysis = _compose({ facts, clusters, relations, names });
  const flows = {
    entries: entries.map(({ id, kind, name, file, line }) => ({ id, kind, name, file, line })),
    paths: paths.map(({ entry, steps }) => ({ entry: entry?.id ?? entry, steps: steps.map(({ symbol, file, line, label }) => ({ symbol, file, line, label })) }))
  };
  const dir = outputDir ? path.resolve(outputDir) : path.join(root, '.codeboarding');
  const flowsDir = outputDir ? dir : path.join(root, '.architecture-assessment');
  await writeAtomic([
    { dir, name: 'analysis.json', text: JSON.stringify(analysis, null, 2) + '\n', validate: true },
    { dir: flowsDir, name: 'flows.json', text: JSON.stringify(flows, null, 2) + '\n' }
  ], signal);
  const stats = {
    ms: Date.now() - started, files: facts.files.size + facts.shallow.size,
    boxes: [...names.keys()].length, edges: analysis.edges.length, unresolvedCalls: facts.unresolvedCalls
  };
  return { analysis, flows, stats };
}

module.exports = { runNativeEngine, GENERATOR };
