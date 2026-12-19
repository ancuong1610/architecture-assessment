'use strict';
// Native structure engine: facts -> entries -> boxes -> relations -> names -> v1 analysis.json + flows.json.

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const { collectFacts, symbolKey } = require('./facts.cjs');
const { findEntries, tracePaths } = require('./entries.cjs');
const { placeIncrementally, fileHashes, validState } = require('./incremental.cjs');
const { buildRelations } = require('./relations.cjs');
const { nameClusters, cleanBoxName } = require('./names.cjs');
const { parseAnalysis } = require('../cb-analysis.cjs');
const { ensureAssessmentIgnored } = require('../repository-hygiene.cjs');
const { computeHealth, readHealthConfig } = require('./health.cjs');
const { readiness } = require('../readiness.cjs');
const { execFile } = require('node:child_process');

const FLOWS_VERSION = 1;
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

// Calls that stay inside one leaf box: analysis.json edges only keep calls between boxes, and the map's file and
// symbol levels need these too. One row per symbol pair: [from, to, first call line].
function callsInsideBoxes(facts, clusters) {
  const leafOf = new Map();
  const visit = list => { for (const c of list) { if (c.children.length) visit(c.children); else for (const f of c.files) leafOf.set(f, c.id); } };
  visit(clusters);
  const rows = new Map();
  for (const call of facts.calls) {
    const from = facts.symbols.get(call.from);
    const to = facts.symbols.get(call.to);
    if (!from || !to || call.from === call.to || !leafOf.has(from.file) || leafOf.get(from.file) !== leafOf.get(to.file)) continue;
    const key = call.from + '\n' + call.to;
    const line = Math.max(1, call.line | 0);
    if (!rows.has(key) || line < rows.get(key)[2]) rows.set(key, [call.from, call.to, line]);
  }
  return [...rows.values()].sort((a, b) => byName(a[0], b[0]) || byName(a[1], b[1]));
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
    const bases = {};
    for (const symbol of symbolsByFile.get(file) ?? []) {
      if (symbol.kind === 'class' && symbol.bases?.length) bases[symbol.qualifiedName] = [...symbol.bases];
    }
    files[file] = { methods, content_hash: facts.files.get(file).hash, module_hash: module?.hash ?? '',
      imports: facts.files.get(file).imports, ...(Object.keys(bases).length ? { bases } : {}) };
  }
  const shallowIds = new Map();
  for (const [file, info] of [...facts.shallow].sort(([a], [b]) => byName(a, b))) {
    const id = symbolKey(file, '<module>');
    shallowIds.set(file, id);
    const module = file.replace(/\.[^./]*$/, '').split('/').join('.');
    files[file] = { methods: { [module]: [1, info.lineCount, 'MODULE', '', id] }, content_hash: '', module_hash: '',
      imports: { internal: [], external: [], external_stdlib: [] } };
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

const LIST_LIMIT = 6;

// The clusters by depth with their deterministic names and the facts a namer may use: key symbols, entry
// names and the labels of the arrows leaving each box. Names, paths and labels only; never source text.
function levelsOf(clusters, names, entries, relations) {
  const levels = [];
  const visit = (list, depth, parent) => {
    const scope = parent === null ? relations.rootRelations : relations.scoped.get(parent) ?? [];
    for (const c of list) {
      const named = names.get(c.id);
      const fileSet = new Set(c.files);
      (levels[depth] ??= []).push({
        id: c.id, parent, files: c.files, name: named.name, description: named.description,
        keyEntities: named.keyEntities.map(e => ({ qualifiedName: e.qualified_name, file: e.reference_file })),
        entries: [...new Set(entries.filter(e => e.kind !== 'export' && fileSet.has(e.file)).map(e => e.name))].slice(0, LIST_LIMIT),
        relations: scope.filter(r => r.src_id === c.id).map(r => ({ to: r.dst_id, label: r.relation })).slice(0, LIST_LIMIT)
      });
      visit(c.children, depth + 1, c.id);
    }
  };
  visit(clusters, 0, null);
  return levels;
}

// Applies names from the hook. A name that is empty, too long, a "+N" list or a copy of a sibling's keeps the
// deterministic one. Returns the ids whose names were taken and how many were dropped.
function applyNames(override, names, levels) {
  const parentOf = new Map();
  const siblings = new Map();
  for (const level of levels) for (const c of level) {
    parentOf.set(c.id, c.parent);
    if (!siblings.has(c.parent)) siblings.set(c.parent, []);
    siblings.get(c.parent).push(c.id);
  }
  const applied = new Set();
  let dropped = 0;
  for (const [id, value] of override) {
    const current = names.get(id);
    if (!current || !value || typeof value !== 'object') continue;
    if (value.name !== undefined) {
      const name = cleanBoxName(value.name);
      const taken = name && (siblings.get(parentOf.get(id)) ?? []).some(other => other !== id &&
        names.get(other).name.toLowerCase() === name.toLowerCase());
      if (name && !taken) { current.name = name; applied.add(id); } else dropped++;
    }
    if (typeof value.description === 'string') current.description = value.description.trim().slice(0, 400);
  }
  return { applied, dropped };
}

// Repository folders the engine owns must be real directories inside the repository, never symlinks.
async function ownedDirectory(root, name) {
  const folder = path.join(root, name);
  await fs.mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await fs.lstat(folder)).isDirectory() || await fs.realpath(folder) !== path.join(await fs.realpath(root), name)) {
    throw new Error(`${name} must be a regular directory inside the repository, not a symlink.`);
  }
  return folder;
}

async function writeAtomic(targets, signal) {
  const temps = [];
  try {
    for (const { dir, name, text, validate, owned } of targets) {
      if (owned) {
        await ownedDirectory(owned.root, owned.name);
        if (owned.name === '.architecture-assessment') await ensureAssessmentIgnored(dir);
      } else await fs.mkdir(dir, { recursive: true });
      const temp = path.join(dir, `.${name.replace(/\.json$/, '')}-${crypto.randomBytes(6).toString('hex')}.tmp`);
      temps.push({ temp, final: path.join(dir, name) });
      await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
      if (validate) parseAnalysis(text);
    }
    signal?.throwIfAborted();
    for (const { temp, final } of temps) await fs.rename(temp, final);
  } catch (error) {
    await Promise.all(temps.map(({ temp }) => fs.rm(temp, { force: true })));
    throw error;
  }
}

// HEAD commit id, or null when the folder is not a git repository (or git is missing).
function headCommit(root, signal) {
  return new Promise(resolve => {
    execFile('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, timeout: 5000, signal, windowsHide: true,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } },
    (error, out) => resolve(error ? null : (out.trim() || null)));
  });
}

const STATE_FILE = 'boxes-state.json';

const STATE_MAX_BYTES = 8 * 1024 * 1024;
const ANALYSIS_MAX_BYTES = 64 * 1024 * 1024;

// Parsed JSON of a file in `dir`, or null when there is none, it cannot be read or it is over `maxBytes`.
// A symlinked folder or file is not followed.
async function readJsonIn(dir, name, maxBytes) {
  let handle;
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return null;
    handle = await fs.open(path.join(dir, name), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return JSON.parse(await handle.readFile('utf8'));
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

// The previous run's boxes, or null when there is none, it cannot be read or it is over 8 MB.
const readState = dir => readJsonIn(dir, STATE_FILE, STATE_MAX_BYTES);

// Boxes of a native analysis.json written without a state file (before the state existed): id, files, name,
// description and the map's naming source, in the state's shape. Null for a missing or non-native analysis.
async function seedBoxes(dir) {
  const analysis = await readJsonIn(dir, 'analysis.json', ANALYSIS_MAX_BYTES);
  const generator = analysis?.metadata?.generator;
  if (typeof generator !== 'string' || !generator.startsWith('alpha-native@')) return null;
  const fileOf = new Map();
  for (const [file, entry] of Object.entries(analysis.files && typeof analysis.files === 'object' ? analysis.files : {})) {
    for (const row of Object.values(entry?.methods && typeof entry.methods === 'object' ? entry.methods : {})) {
      if (Array.isArray(row) && typeof row[4] === 'string') fileOf.set(row[4], file);
    }
  }
  const naming = typeof analysis.metadata.naming === 'string' && analysis.metadata.naming ? analysis.metadata.naming : 'local';
  const boxes = {};
  const visit = (list, depth) => {
    if (!Array.isArray(list) || depth > 32) return [];
    const all = [];
    for (const c of list) {
      if (!c || typeof c.component_id !== 'string') continue;
      const own = Array.isArray(c.file_methods) ? c.file_methods.map(id => fileOf.get(id)).filter(Boolean) : [];
      const files = [...new Set([...own, ...visit(c.components, depth + 1)])].sort(byName);
      boxes[c.component_id] = { files, name: c.name, description: c.description, naming };
      all.push(...files);
    }
    return all;
  };
  visit(analysis.components, 0);
  return boxes;
}

// Kept boxes take their stored name, description and naming source over the fresh local ones.
function keepNames(names, kept, previousBoxes) {
  const naming = new Map();
  for (const id of names.keys()) naming.set(id, 'local');
  for (const id of kept.keys()) {
    const stored = previousBoxes?.[id];
    const current = names.get(id);
    const name = typeof stored?.name === 'string' ? cleanBoxName(stored.name) : '';
    if (!current || !name) continue;
    current.name = name;
    if (typeof stored.description === 'string') current.description = stored.description.trim().slice(0, 400);
    if (typeof stored.naming === 'string' && stored.naming) naming.set(id, stored.naming);
  }
  return naming;
}

function stateOf(facts, clusters, names, naming) {
  const hashes = fileHashes(facts);
  const files = {};
  const boxes = {};
  const visit = (list, parent) => {
    for (const c of list) {
      const named = names.get(c.id);
      boxes[c.id] = { files: c.files, parent, name: named.name, description: named.description, naming: naming.get(c.id) ?? 'local' };
      if (!c.children.length) for (const f of c.files) files[f] = { hash: hashes.get(f) ?? '', box: c.id };
      visit(c.children, c.id);
    }
  };
  visit(clusters, null);
  return { version: 1, generator: GENERATOR, files, boxes };
}

// The run's naming label: the AI source used by most boxes, else 'local'.
function namingLabel(naming) {
  const counts = new Map();
  for (const source of naming.values()) if (source !== 'local') counts.set(source, (counts.get(source) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]))[0]?.[0] ?? 'local';
}

async function runNativeEngine(root, { signal, onProgress, python, outputDir, naming, full = false, _compose = compose } = {}) {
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
  const dir = outputDir ? path.resolve(outputDir) : path.join(root, '.codeboarding');
  const flowsDir = outputDir ? dir : path.join(root, '.architecture-assessment');
  step('Grouping into boxes');
  const stored = full ? null : await readState(flowsDir);
  const previous = validState(stored) ? stored : null;
  // No usable state: a native analysis.json from before the state existed still gives its box names.
  const seeded = full || previous ? undefined : await seedBoxes(dir);
  const placed = placeIncrementally(facts, reach, previous, { generator: GENERATOR, full, seedBoxes: seeded ?? undefined });
  const { clusters, kept } = placed;
  guard();
  step('Linking boxes');
  const relations = buildRelations(facts, clusters);
  const names = nameClusters(facts, clusters, entries);
  const boxNaming = keepNames(names, kept, previous?.boxes ?? seeded);
  const warnings = [];
  // Only boxes that are new on this run go to the namer; kept boxes keep their stored names.
  const levels = naming ? levelsOf(clusters, names, entries, relations) : [];
  const fresh = levels.map(level => level.filter(c => !kept.has(c.id))).filter(level => level.length);
  if (fresh.length) {
    try {
      const override = await naming(fresh);
      const map = new Map([...(override instanceof Map ? override : [])].filter(([id]) => !kept.has(id)));
      const { applied, dropped } = applyNames(map, names, levels);
      if (dropped) warnings.push(`AI naming: ${dropped} ${dropped === 1 ? 'name was' : 'names were'} not usable, so local names stay.`);
      if (typeof override?.source === 'string') for (const id of applied) boxNaming.set(id, override.source);
    } catch (error) {
      signal?.throwIfAborted();
      warnings.push(`AI naming failed: ${error?.message ?? error}. Local names are used.`);
    }
  }
  guard();
  step('Writing the map');
  const analysis = _compose({ facts, clusters, relations, names });
  analysis.metadata.naming = namingLabel(boxNaming);
  if (warnings.length) analysis.metadata.warnings = warnings;
  const flows = {
    version: FLOWS_VERSION,
    entries: entries.map(({ id, kind, name, file, line }) => ({ id, kind, name, file, line })),
    paths: paths.map(({ entry, steps }) => ({ entry: entry?.id ?? entry, steps: steps.map(({ symbol, file, line, label }) => ({ symbol, file, line, label })) })),
    calls: callsInsideBoxes(facts, clusters)
  };
  const health = computeHealth(facts, clusters, entries, await readHealthConfig(root));
  const healthFile = { ...health, commit: await headCommit(root, signal), generatedAt: new Date().toISOString() };
  const readinessReport = await readiness(root);
  const state = stateOf(facts, clusters, names, boxNaming);
  await writeAtomic([
    { dir, name: 'analysis.json', text: JSON.stringify(analysis, null, 2) + '\n', validate: true,
      owned: outputDir ? undefined : { root, name: '.codeboarding' } },
    { dir: flowsDir, name: 'flows.json', text: JSON.stringify(flows, null, 2) + '\n',
      owned: outputDir ? undefined : { root, name: '.architecture-assessment' } },
    { dir: flowsDir, name: 'health.json', text: JSON.stringify(healthFile, null, 2) + '\n',
      owned: outputDir ? undefined : { root, name: '.architecture-assessment' } },
    { dir: flowsDir, name: 'readiness.json', text: JSON.stringify(readinessReport, null, 2) + '\n',
      owned: outputDir ? undefined : { root, name: '.architecture-assessment' } },
    { dir: flowsDir, name: STATE_FILE, text: JSON.stringify(state, null, 2) + '\n',
      owned: outputDir ? undefined : { root, name: '.architecture-assessment' } }
  ], signal);
  const stats = {
    ms: Date.now() - started, files: facts.files.size + facts.shallow.size,
    boxes: [...names.keys()].length, edges: analysis.edges.length, unresolvedCalls: facts.unresolvedCalls
  };
  const update = { rebuilt: placed.rebuilt, reason: placed.reason ?? null, ...placed.changed, kept: kept.size };
  return { analysis, flows, health: healthFile, readiness: readinessReport, stats, warnings, update };
}

module.exports = { runNativeEngine, GENERATOR };
