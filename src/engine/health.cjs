'use strict';
// Derived from CodeBoarding (MIT License, Copyright (c) CodeBoarding): health/checks/function_size.py, health/checks/circular_deps.py, health/runner.py, health/config.py
//
// Health checks on the engine's facts. Pure: no file writes, no source text in the report.
//   H1 long function     lines > functionSizeMax (warning), > functionSizeCritical (critical)
//   H2 package cycle     directories that import each other in a loop (warning, one finding per cycle)
//   H3 possibly unused   no static caller found (warning; always carries the caveat text)
//   H4 unused import     from facts.unusedImports (warning)
// Scores: file = max(0, 100 - 10 * warnings - 25 * criticals). A box (cluster) and the whole map are the
// average of their files' scores weighted by file line count, at most 99 when they hold a finding, and null when
// none of their files was analysed. All scores are rounded integers.
// Bands used by the views: green >= 80, amber 50-79, red < 50.

const fs = require('node:fs/promises');
const path = require('node:path');

const HEALTH_VERSION = 1;
const DEFAULT_CONFIG = Object.freeze({ functionSizeMax: 150, functionSizeCritical: 300, maxCyclesReported: 50 });
const UNUSED_CAVEAT = ' — possibly unused (no static caller found; dynamic calls are not seen)';
// The reference scan stops at its size limit: names used only in the unread files are not seen.
const INCOMPLETE_NOTE = ' (references were not fully scanned: the code is over the 24 MB scan limit)';
// Methods that Python itself, or a caller holding any file-like or container object, invokes by name.
const PROTOCOL_METHODS = new Set(['read', 'write', 'writelines', 'readline', 'readlines', 'seek', 'seekable', 'tell', 'flush', 'close',
  'fileno', 'isatty', 'readable', 'writable']);
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]*$|(^|\/)conftest\.py$|_test\.[a-z]+$|\.(test|spec)\.[a-z]+$/;

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const emptyCounts = () => ({ long: 0, cycles: 0, unused: 0, imports: 0 });
const COUNT_KEY = { H1: 'long', H2: 'cycles', H3: 'unused', H4: 'imports' };

function clamp(value, lo, hi, fallback) {
  const n = typeof value === 'object' && value !== null ? value.value : value; // CodeBoarding's {description, value} form
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

async function readText(file) {
  try { return await fs.readFile(file, 'utf8'); } catch { return null; }
}

async function readHealthConfig(root) {
  const config = { ...DEFAULT_CONFIG, ignore: [] };
  const ignoreText = await readText(path.join(root, '.healthignore'));
  if (ignoreText) config.ignore = ignoreText.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const raw = await readText(path.join(root, '.architecture-assessment', 'health-config.json'));
  if (raw) {
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* invalid: defaults */ }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const pick = (...keys) => keys.map(k => parsed[k]).find(v => v !== undefined);
      config.functionSizeMax = clamp(pick('functionSizeMax', 'function_size_max'), 50, 500, config.functionSizeMax);
      config.maxCyclesReported = clamp(pick('maxCyclesReported', 'max_cycles_reported'), 10, 200, config.maxCyclesReported);
      config.functionSizeCritical = clamp(pick('functionSizeCritical', 'function_size_critical'), 100, 1000, config.functionSizeCritical);
    }
  }
  if (config.functionSizeCritical < config.functionSizeMax) config.functionSizeCritical = config.functionSizeMax;
  return config;
}

// fnmatch-style glob: * and ? match across slashes. As in .gitignore, `dir/` matches everything below that directory,
// and a pattern without a slash matches at any folder depth.
function globToRegExp(pattern) {
  const glob = text => text.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (pattern.endsWith('/')) {
    const dir = pattern.replace(/\/+$/, '').replace(/^\/+/, '');
    return new RegExp(`${dir.includes('/') ? '^' : '(^|/)'}${glob(dir)}/`);
  }
  if (!pattern.includes('/')) return new RegExp(`(^|/)${glob(pattern)}$`);
  return new RegExp(`^${glob(pattern)}$`);
}

function pushFinding(map, finding) {
  if (!map.has(finding.file)) map.set(finding.file, []);
  map.get(finding.file).push(finding);
}

function longFunctions(facts, config, ignored, out) {
  for (const s of facts.symbols.values()) {
    if (s.kind !== 'function' && s.kind !== 'method') continue;
    if (!facts.files.has(s.file) || ignored(s.file, s.qualifiedName)) continue;
    const lines = s.end - s.start + 1;
    if (lines <= config.functionSizeMax) continue;
    const critical = lines > config.functionSizeCritical;
    pushFinding(out, { check: 'H1', severity: critical ? 'critical' : 'warning', file: s.file, line: s.start, symbol: s.qualifiedName || s.name,
      text: `${s.qualifiedName || s.name} is ${lines} lines long (limit ${critical ? config.functionSizeCritical : config.functionSizeMax})` });
  }
}

const dirOf = (file) => path.posix.dirname(file);

// Shortest cycle through `start` inside one strongly connected component, as a node list without the closing repeat.
function shortestCycle(start, adj, inScc) {
  const prev = new Map([[start, null]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i];
    for (const v of adj.get(u) ?? []) {
      if (!inScc.has(v)) continue;
      if (v === start) {
        const cycle = [];
        for (let n = u; n !== null; n = prev.get(n)) cycle.unshift(n);
        return cycle;
      }
      if (!prev.has(v)) { prev.set(v, u); queue.push(v); }
    }
  }
  return null;
}

function sccs(nodes, adj) { // Tarjan, iterative
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], out = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [[root, 0]];
    while (work.length) {
      const frame = work[work.length - 1];
      const [v, i] = frame;
      if (i === 0) { index.set(v, counter); low.set(v, counter); counter++; stack.push(v); onStack.add(v); }
      const next = adj.get(v) ?? [];
      if (i < next.length) {
        frame[1]++;
        const w = next[i];
        if (!index.has(w)) work.push([w, 0]);
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      } else {
        work.pop();
        if (work.length) { const p = work[work.length - 1][0]; low.set(p, Math.min(low.get(p), low.get(v))); }
        if (low.get(v) === index.get(v)) {
          const comp = [];
          let w;
          do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
          out.push(comp);
        }
      }
    }
  }
  return out;
}

function packageCycles(facts, config, ignored, out) {
  const adj = new Map(); // dir -> sorted dirs
  const evidence = new Map(); // "a\0b" -> {file, line} (first import in file order)
  for (const imp of facts.imports) {
    if (!facts.files.has(imp.fromFile) || !facts.files.has(imp.toFile)) continue;
    if (ignored(imp.fromFile) || ignored(imp.toFile)) continue;
    const a = dirOf(imp.fromFile), b = dirOf(imp.toFile);
    if (a === b) continue;
    if (!adj.has(a)) adj.set(a, new Set());
    adj.get(a).add(b);
    const key = `${a}\0${b}`, old = evidence.get(key), cand = { file: imp.fromFile, line: imp.line ?? 1 };
    if (!old || byName(cand.file, old.file) < 0 || (cand.file === old.file && cand.line < old.line)) evidence.set(key, cand);
  }
  const sorted = new Map([...adj].map(([k, v]) => [k, [...v].sort(byName)]));
  const nodes = [...new Set([...sorted.keys(), ...[...sorted.values()].flat()])].sort(byName);
  const seen = new Set(), cycles = [];
  for (const comp of sccs(nodes, sorted)) {
    if (comp.length < 2) continue;
    const inScc = new Set(comp);
    for (const start of [...comp].sort(byName)) {
      const cycle = shortestCycle(start, sorted, inScc);
      if (!cycle) continue;
      const min = cycle.indexOf([...cycle].sort(byName)[0]);
      const rotated = [...cycle.slice(min), ...cycle.slice(0, min)];
      const text = [...rotated, rotated[0]].join(' → ');
      if (!seen.has(text)) { seen.add(text); cycles.push({ text, nodes: rotated }); }
    }
  }
  cycles.sort((a, b) => a.nodes.length - b.nodes.length || byName(a.text, b.text));
  const kept = cycles.slice(0, config.maxCyclesReported);
  for (const c of kept) {
    const ev = evidence.get(`${c.nodes[0]}\0${c.nodes[1]}`);
    pushFinding(out, { check: 'H2', severity: 'warning', file: ev.file, line: ev.line, text: `Circular dependency between packages: ${c.text}` });
  }
  return kept.map(c => c.text);
}

// Names whose base class is outside the repository or defines the same method: the framework or the base calls them.
function overridesBase(symbol, facts, byQualifiedName) {
  const owner = facts.symbols.get(symbol.owner);
  if (!owner?.bases?.length) return false;
  const seen = new Set();
  const visit = (cls) => {
    for (const base of cls.bases ?? []) {
      const short = base.split('.').pop();
      const local = byQualifiedName.get(short);
      if (!local || base.includes('.') && !byQualifiedName.has(base)) return true; // base not in the repo
      if (seen.has(local.id)) continue;
      seen.add(local.id);
      if (byQualifiedName.has(`${local.qualifiedName}.${symbol.name}`)) return true;
      if (visit(local)) return true;
    }
    return false;
  };
  return visit(owner);
}

function possiblyUnused(facts, entries, ignored, out) {
  const entrySymbols = new Set(entries.map(e => e.symbol).filter(Boolean));
  const calledFrom = new Map(); // symbol id -> Set of caller ids
  for (const c of facts.calls) {
    if (!calledFrom.has(c.to)) calledFrom.set(c.to, new Set());
    calledFrom.get(c.to).add(c.from);
  }
  const imported = new Set((facts.importedNames ?? []).map(n => `${n.toFile}\0${n.name}`));
  const referencedAnywhere = new Set();
  for (const names of facts.references?.values() ?? []) for (const n of names) referencedAnywhere.add(n);
  // Tests and other files kept off the map still use the code: their identifiers and name-like strings count too.
  for (const n of facts.outsideReferences ?? []) referencedAnywhere.add(n);
  // The package's public API: files a top-level Python package's __init__ re-exports from, and files of api entries.
  const apiFiles = new Set(entries.filter(e => e.kind === 'api').map(e => facts.symbols.get(e.symbol)?.file ?? e.file));
  for (const imp of facts.imports) {
    if (path.posix.basename(imp.fromFile) !== '__init__.py' || imp.toFile === imp.fromFile) continue;
    const dir = path.posix.dirname(imp.fromFile), parent = path.posix.dirname(dir);
    if (dir !== '.' && !facts.files.has(parent === '.' ? '__init__.py' : `${parent}/__init__.py`)) apiFiles.add(imp.toFile);
  }
  const importedFiles = new Set(facts.imports.map(i => i.toFile));
  const byQualifiedName = new Map();
  for (const s of facts.symbols.values()) if (s.kind === 'class') byQualifiedName.set(s.qualifiedName || s.name, s);
  for (const s of facts.symbols.values()) if (s.kind === 'method') byQualifiedName.set(s.qualifiedName, s);

  for (const s of facts.symbols.values()) {
    if (s.kind === 'module') continue;
    if (!facts.files.has(s.file) || TEST_FILE.test(s.file) || ignored(s.file, s.qualifiedName)) continue;
    if (entrySymbols.has(s.id)) continue;
    if (/^__.*__$/.test(s.name) || /^(test_|Test)/.test(s.name)) continue;
    const owner = s.owner ? facts.symbols.get(s.owner) : null;
    if (owner && (owner.kind === 'function' || owner.kind === 'method')) continue; // nested function: only its parent can call it
    if (!importedFiles.has(s.file)) continue; // nobody imports the file: loaded by convention (route modules, pages, scripts)
    if (imported.has(`${s.file}\0${s.name}`) || imported.has(`${s.file}\0*`)) continue; // `export *` re-exports everything
    if (facts.defaultExports?.get(s.file) === s.name && imported.has(`${s.file}\0default`)) continue;
    if (facts.decorated?.get(s.file)?.has(s.start)) continue; // registered by decorator (routes, fixtures, caches)
    if (referencedAnywhere.has(s.name)) continue; // named as identifier, attribute or property somewhere in analysed code // another file imports it by name (JSX and references leave no call fact)
    if (s.kind === 'method' && PROTOCOL_METHODS.has(s.name)) continue;
    if (apiFiles.has(s.file) && !s.name.startsWith('_') && (s.kind !== 'method' || (owner && !owner.name.startsWith('_')))) continue; // public API
    if (s.kind === 'method' && overridesBase(s, facts, byQualifiedName)) continue;
    const callers = [...(calledFrom.get(s.id) ?? [])].filter(id => id !== s.id);
    // Public functions and classes are used when another file calls them; private names and methods when anything else does.
    const used = s.name.startsWith('_') || s.kind === 'method' ? callers.length > 0 : callers.some(id => facts.symbols.get(id)?.file !== s.file);
    if (used) continue;
    const name = s.qualifiedName || s.name;
    pushFinding(out, { check: 'H3', severity: 'warning', file: s.file, line: s.start, symbol: name,
      text: `${name}${UNUSED_CAVEAT}${facts.referencesIncomplete ? INCOMPLETE_NOTE : ''}` });
  }
}

function unusedImports(facts, ignored, out) {
  for (const u of facts.unusedImports ?? []) {
    if (!facts.files.has(u.file) || ignored(u.file)) continue;
    pushFinding(out, { check: 'H4', severity: 'warning', file: u.file, line: u.line, text: `Import ${u.name}${u.module && u.module !== u.name ? ` (from ${u.module})` : ''} is never used` });
  }
}

const fileScore = (findings) => Math.max(0, 100 - findings.reduce((n, f) => n + (f.severity === 'critical' ? 25 : 10), 0));

// Size-weighted score of the analysed files among `paths`; null when none was analysed (nothing to score). A set
// with any finding shows at most 99, so rounding never turns a finding into a perfect score.
function weighted(paths, report, facts) {
  let total = 0, sum = 0, found = false;
  for (const p of paths) {
    const entry = report.files[p];
    if (!entry) continue;
    const w = Math.max(1, facts.files.get(p)?.lineCount ?? 1);
    total += w; sum += w * entry.score;
    found ||= entry.findings.length > 0;
  }
  if (!total) return null;
  const score = Math.round(sum / total);
  return found ? Math.min(99, score) : score;
}

function clusterFilesDeep(c) {
  return new Set([...(c.files ?? []), ...(c.children ?? []).flatMap(ch => [...clusterFilesDeep(ch)])]);
}

function computeHealth(facts, clusters, entries, config) {
  const cfg = { ...DEFAULT_CONFIG, ignore: [], ...(config ?? {}) };
  const patterns = cfg.ignore.map(globToRegExp);
  const ignored = (file, name) => patterns.some(re => re.test(file) || (name && re.test(name)));
  const findings = new Map();
  longFunctions(facts, cfg, ignored, findings);
  const cycles = packageCycles(facts, cfg, ignored, findings);
  possiblyUnused(facts, entries ?? [], ignored, findings);
  unusedImports(facts, ignored, findings);

  const report = { version: HEALTH_VERSION, score: null, counts: emptyCounts(), boxes: {}, files: {}, cycles, skipped: [] };
  for (const file of [...facts.files.keys()].filter(f => !ignored(f)).sort(byName)) {
    const list = (findings.get(file) ?? []).sort((a, b) => a.line - b.line || byName(a.check, b.check) || byName(a.symbol ?? '', b.symbol ?? ''));
    report.files[file] = { score: fileScore(list), findings: list };
    for (const f of list) report.counts[COUNT_KEY[f.check]]++;
  }
  report.score = weighted(Object.keys(report.files), report, facts);
  if (facts.referencesIncomplete) report.referencesIncomplete = true;
  const visit = (c) => {
    const files = [...clusterFilesDeep(c)].filter(f => report.files[f]);
    const counts = emptyCounts();
    for (const f of files) for (const x of report.files[f].findings) counts[COUNT_KEY[x.check]]++;
    report.boxes[c.id] = { score: weighted(files, report, facts), counts };
    (c.children ?? []).forEach(visit);
  };
  (clusters ?? []).forEach(visit);
  const skipped = (facts.notAnalysed ?? []).filter(n => n.reason.startsWith('not analysed'));
  report.skipped = skipped.map(n => n.file).sort(byName);
  report.skippedReasons = {};
  for (const n of skipped) report.skippedReasons[n.reason] = (report.skippedReasons[n.reason] ?? 0) + 1;
  return report;
}

module.exports = { HEALTH_VERSION, readHealthConfig, computeHealth };
