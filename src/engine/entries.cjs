'use strict';

const path = require('node:path');
const { symbolKey, readRepoText } = require('./facts.cjs');

const MODULE_KEY = '<module>';
const JS_EXT = /\.(?:[cm]?[jt]sx?)$/;
const HTTP = ['get', 'post', 'put', 'patch', 'delete'];
const DECORATOR = new RegExp('^\\s*@\\s*(?:[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*\\.(command|group|' + HTTP.join('|') +
  '|route|websocket)|(command|group))\\b');
const DEF_LINE = /^\s*(?:async\s+def|def|class)\s/;
const EXPRESS = new RegExp('\\b(?:app|router)\\.(' + HTTP.join('|') + ')\\(\\s*([\'"`])([^\'"`]+)\\2\\s*,([^\\n]*)', 'g');
const byName = (a, b) => a < b ? -1 : Number(a > b);

async function readLines(facts, cache, file) {
  if (!cache.has(file)) {
    cache.set(file, (await readRepoText(facts.root, file))?.split('\n') ?? []);
  }
  return cache.get(file);
}

// --- symbol lookup ------------------------------------------------------------

function indexSymbols(facts) {
  const modules = new Map(); // dotted module -> file
  for (const f of facts.files.values()) modules.set(f.module, f.file);
  const byQualified = new Map(); // file -> qualifiedName -> id (first definition wins)
  for (const s of facts.symbols.values()) {
    if (s.kind === 'module') continue;
    if (!byQualified.has(s.file)) byQualified.set(s.file, new Map());
    const m = byQualified.get(s.file);
    if (!m.has(s.qualifiedName)) m.set(s.qualifiedName, s.id);
  }
  return { modules, byQualified };
}

function fileOfModule(index, name) {
  for (const candidate of [name, name + '.__init__']) if (index.modules.has(candidate)) return index.modules.get(candidate);
  for (const [module, file] of index.modules) if (module.endsWith('.' + name) || module.endsWith('.' + name + '.__init__')) return file;
  return null;
}

function inFile(facts, index, file, name) {
  const id = index.byQualified.get(file)?.get(name);
  return id ? facts.symbols.get(id) : null;
}

// A symbol named `name` in `file`, else in a file it imports (one hop).
function resolveName(facts, index, file, name) {
  const local = inFile(facts, index, file, name);
  if (local) return local;
  for (const imp of facts.imports) {
    if (imp.fromFile !== file) continue;
    const found = inFile(facts, index, imp.toFile, name);
    if (found) return found;
  }
  return null;
}

// Python `def`/`class` line below any decorators; other languages use the symbol start.
async function symbolLine(facts, cache, symbol) {
  if (!symbol.file.endsWith('.py') || symbol.kind === 'module') return symbol.start;
  const lines = await readLines(facts, cache, symbol.file);
  for (let n = symbol.start; n <= Math.min(symbol.end, lines.length); n++) if (DEF_LINE.test(lines[n - 1])) return n;
  return symbol.start;
}

function moduleSymbol(facts, file) {
  return facts.symbols.get(symbolKey(file, MODULE_KEY)) ?? null;
}

// --- manifests ----------------------------------------------------------------

const readText = (facts, file) => readRepoText(facts.root, file);

function lineOf(text, needle) {
  const at = text.indexOf(needle);
  return at < 0 ? 1 : text.slice(0, at).split('\n').length;
}

// Console scripts as [{ name, target: 'pkg.mod:func', file, line }]; manifests are matched by regex, never run.
async function consoleScripts(facts) {
  const out = [];
  const toml = await readText(facts, 'pyproject.toml');
  if (toml) {
    let inScripts = false;
    toml.split('\n').forEach((raw, i) => {
      const line = raw.trim();
      if (line.startsWith('[')) { inScripts = /^\[(?:project|tool\.poetry)\.scripts\]/.test(line); return; }
      const m = inScripts && /^["']?([\w.-]+)["']?\s*=\s*["']([\w.]+:[\w.]+)(?:\s*\[[^\]]*\])?["']/.exec(line);
      if (m) out.push({ name: m[1], target: m[2], file: 'pyproject.toml', line: i + 1 });
    });
  }
  const cfg = await readText(facts, 'setup.cfg');
  if (cfg) {
    const lines = cfg.split('\n');
    const start = lines.findIndex(l => /^\s*console_scripts\s*=/.test(l));
    for (let i = start + 1; start >= 0 && i < lines.length; i++) {
      if (!/^\s+\S/.test(lines[i])) break;
      const m = /^\s+([\w.-]+)\s*=\s*([\w.]+:[\w.]+)/.exec(lines[i]);
      if (m) out.push({ name: m[1], target: m[2], file: 'setup.cfg', line: i + 1 });
    }
  }
  const setup = await readText(facts, 'setup.py');
  if (setup) {
    const at = setup.indexOf('console_scripts');
    if (at >= 0) {
      const re = /['"]([\w.-]+)\s*=\s*([\w.]+:[\w.]+)['"]/g;
      re.lastIndex = at;
      for (let m; (m = re.exec(setup));) out.push({ name: m[1], target: m[2], file: 'setup.py', line: lineOf(setup, m[0]) });
    }
  }
  return out;
}

async function packageBins(facts) {
  const text = await readText(facts, 'package.json');
  if (!text) return [];
  let pkg;
  try { pkg = JSON.parse(text); } catch { return []; }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return [];
  const bins = typeof pkg.bin === 'string' ? { [pkg.name ?? path.basename(facts.root)]: pkg.bin } :
    pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin) ? pkg.bin : {};
  return Object.entries(bins).filter(([, target]) => typeof target === 'string').map(([name, target]) => ({
    name, file: path.posix.normalize(target.replace(/\\/g, '/')).replace(/^\.\//, ''),
    manifestLine: lineOf(text, JSON.stringify(name))
  }));
}

// --- entries ------------------------------------------------------------------

async function findEntries(facts) {
  const index = indexSymbols(facts);
  const cache = new Map();
  const entries = [];
  // A cli/export/decorator entry located at its symbol takes the symbol's file and line; a route keeps its registration site.
  const add = async (kind, name, symbol, file, line, atSymbol = true) => {
    if (symbol && atSymbol) { file = symbol.file; line = await symbolLine(facts, cache, symbol); }
    entries.push({ id: `${kind}:${file}:${line}`, kind, name, file, line, symbol: symbol?.id ?? null });
  };

  // Console scripts and package.json bin.
  for (const script of await consoleScripts(facts)) {
    const [mod, member] = script.target.split(':');
    const file = fileOfModule(index, mod);
    await add('cli', script.name, file ? inFile(facts, index, file, member) : null, script.file, script.line);
  }
  for (const bin of await packageBins(facts)) {
    const symbol = facts.files.has(bin.file) ? moduleSymbol(facts, bin.file) : null;
    await add('cli', bin.name, symbol, 'package.json', bin.manifestLine);
  }

  // FastAPI routes found by the analyzer.
  const routed = new Set();
  for (const r of facts.routes) {
    if (r.symbol) routed.add(r.symbol);
    await add('route', `${String(r.method).toUpperCase()} ${r.path}`, facts.symbols.get(r.symbol) ?? null, r.file, r.line, false);
  }

  for (const file of [...facts.files.keys()].sort(byName)) {
    const lines = await readLines(facts, cache, file);
    if (file.endsWith('.py')) {
      lines.forEach((text, i) => {
        if (/^if\s+(?:__name__\s*==\s*['"]__main__['"]|['"]__main__['"]\s*==\s*__name__)\s*:/.test(text)) {
          entries.push({ id: `main:${file}:${i + 1}`, kind: 'main', name: facts.files.get(file).module, file, line: i + 1,
            symbol: moduleSymbol(facts, file)?.id ?? null });
        }
      });
      for (const s of [...facts.symbols.values()].filter(x => x.file === file && x.kind !== 'module')) {
        // Decorators sit directly above the symbol (its start may or may not include them).
        let n = s.start;
        while (n > 1 && (lines[n - 1] ?? '').trimStart().startsWith('@')) n--;
        for (; n <= s.start || (lines[n - 1] ?? '').trimStart().startsWith('@'); n++) {
          const m = DECORATOR.exec(lines[n - 1] ?? '');
          if (!m) continue;
          if (m[1] && HTTP.includes(m[1]) && routed.has(s.id)) continue; // already a route entry
          entries.push({ id: `decorator:${file}:${n}`, kind: 'decorator', name: m[1] ?? m[2], file, line: n, symbol: s.id });
        }
      }
      const all = /^__all__\s*=\s*[\[(]([^\])]*)[\])]/m.exec(lines.join('\n'));
      for (const name of all ? [...all[1].matchAll(/['"]([\w.]+)['"]/g)].map(m => m[1]) : []) {
        const symbol = resolveName(facts, index, file, name);
        if (symbol) await add('export', name, symbol, file, 1);
      }
    } else if (JS_EXT.test(file)) {
      const text = lines.join('\n');
      lines.forEach((line, i) => {
        if (/\brequire\.main\s*===?\s*module\b/.test(line)) {
          entries.push({ id: `main:${file}:${i + 1}`, kind: 'main', name: facts.files.get(file).module, file, line: i + 1,
            symbol: moduleSymbol(facts, file)?.id ?? null });
        }
      });
      for (const m of text.matchAll(EXPRESS)) {
        const rest = m[4].replace(/\)\s*;?\s*$/, '').trim();
        const last = rest.split(',').pop().trim();
        const handler = !/=>|\bfunction\b/.test(rest) && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.exec(last)?.[0].split('.').pop();
        const symbol = handler ? resolveName(facts, index, file, handler) : null;
        await add('route', `${m[1].toUpperCase()} ${m[3]}`, symbol, file, text.slice(0, m.index).split('\n').length, false);
      }
    }
  }

  const api = await apiEntries(facts, index, cache, entries);
  entries.push(...api.out);
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].kind === 'export' && api.replaced.has(entries[i].symbol)) entries.splice(i, 1);
  const seen = new Set();
  return entries.filter(e => !seen.has(e.id) && seen.add(e.id));
}

// --- library public API ---------------------------------------------------------

const API_CAP = 40;
const DIRECT_EXPORT = /^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
const API_METHODS = ['main', '__call__', 'invoke', 'run'];
const JS_RESOLVE = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.js'];

// Names a Python package __init__ makes public: a literal __all__, else what it re-exports with `from .x import a, b`.
// Returns [{ name, module (relative dotted, '' = the package itself), source }]; level is the leading dots.
function pythonPublicNames(text) {
  const all = /^__all__\s*=\s*[\[(]([^\])]*)[\])]/m.exec(text);
  const imported = [];
  for (const m of text.matchAll(/^from\s+(\.+)([\w.]*)\s+import\s+(\([^)]*\)|[^\n]*)/gm)) {
    const body = m[3].replace(/[()]/g, ' ').replace(/#[^\n]*/g, ' ');
    for (const part of body.split(/[,\n]/)) {
      const x = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (x) imported.push({ name: x[2] ?? x[1], source: x[1], level: m[1].length, module: m[2] });
    }
  }
  if (all) {
    const names = [...all[1].matchAll(/['"]([\w]+)['"]/g)].map(x => x[1]);
    return names.map(name => imported.find(i => i.name === name) ?? { name, source: name, level: 0, module: '' });
  }
  return imported.filter(i => !i.name.startsWith('_'));
}

function callWeights(facts) {
  const weight = new Map();
  const bump = id => weight.set(id, (weight.get(id) ?? 0) + 1);
  for (const c of facts.calls) {
    if (!facts.symbols.has(c.from) || !facts.symbols.has(c.to)) continue;
    for (const id of [c.from, c.to]) {
      bump(id);
      const owner = facts.symbols.get(id).owner;
      if (owner && facts.symbols.get(owner)?.kind === 'class') bump(owner);
    }
  }
  return weight;
}

// A symbol becomes api entries: a class by its main/__call__/invoke/run methods when it has any, else itself.
// Overloads and redefinitions share a qualified name: the most connected definition is the implementation.
function implementation(facts, symbol, weight) {
  return [...facts.symbols.values()].filter(s => s.file === symbol.file && s.qualifiedName === symbol.qualifiedName && s.kind === symbol.kind)
    .sort((a, b) => (weight.get(b.id) ?? 0) - (weight.get(a.id) ?? 0) || a.start - b.start)[0] ?? symbol;
}

function apiTargets(facts, symbol) {
  if (symbol.kind !== 'class') return [{ symbol, name: symbol.name }];
  // Overloads and redefinitions share a name: take the definition that calls the most (the implementation).
  const outgoing = new Map();
  for (const c of facts.calls) outgoing.set(c.from, (outgoing.get(c.from) ?? 0) + 1);
  const methods = API_METHODS.map(m => [...facts.symbols.values()].filter(s => s.file === symbol.file && s.kind === 'method' &&
    s.owner === symbol.id && s.name === m)
    .sort((a, b) => (outgoing.get(b.id) ?? 0) - (outgoing.get(a.id) ?? 0) || a.start - b.start)[0]).filter(Boolean);
  return methods.length ? methods.map(s => ({ symbol: s, name: `${symbol.name}.${s.name}` })) : [{ symbol, name: symbol.name }];
}

async function apiEntries(facts, index, cache, entries) {
  const weight = callWeights(facts);
  const candidates = []; // { key (package), name, symbol }
  const inside = dir => entries.some(e => e.kind !== 'export' && (e.file.startsWith(dir) || facts.symbols.get(e.symbol)?.file.startsWith(dir)));

  // Python: a top-level package is a directory with __init__.py whose parent has none.
  for (const file of [...facts.files.keys()].sort(byName)) {
    if (path.posix.basename(file) !== '__init__.py') continue;
    const dir = path.posix.dirname(file);
    const parent = path.posix.dirname(dir);
    if (dir === '.' || facts.files.has(parent === '.' ? '__init__.py' : parent + '/__init__.py')) continue;
    const prefix = dir + '/';
    if (inside(prefix)) continue;
    const text = (await readLines(facts, cache, file)).join('\n');
    for (const pub of pythonPublicNames(text)) {
      const base = path.posix.join(...Array(Math.max(pub.level - 1, 0)).fill('..'), '.');
      const target = pub.module ? path.posix.join(dir, base, ...pub.module.split('.')) : path.posix.join(dir, base);
      let defining = null;
      for (const f of [target + '.py', target + '/__init__.py', pub.module ? null : file]) if (f && facts.files.has(f)) { defining = f; break; }
      const symbol = defining ? resolveName(facts, index, defining, pub.source) : resolveName(facts, index, file, pub.source);
      if (symbol && symbol.kind !== 'module' && symbol.file.startsWith(prefix)) candidates.push({ key: dir, name: pub.name, symbol: implementation(facts, symbol, weight) });
    }
  }

  // JS/TS: package.json main / module / exports pointing at a source file.
  const manifest = await readText(facts, 'package.json');
  let pkg = null;
  try { pkg = manifest ? JSON.parse(manifest) : null; } catch { pkg = null; }
  if (pkg && typeof pkg === 'object' && !Array.isArray(pkg) && !entries.some(e => e.kind !== 'export')) {
    const found = new Set();
    const pick = value => {
      if (typeof value === 'string') found.add(value);
      else if (value && typeof value === 'object' && !Array.isArray(value)) for (const v of Object.values(value)) pick(v);
    };
    pick(pkg.main); pick(pkg.module);
    pick(pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports) && '.' in pkg.exports ? pkg.exports['.'] : pkg.exports);
    const fileOf = (from, spec) => {
      const base = path.posix.normalize(from ? path.posix.join(path.posix.dirname(from), spec) : spec.replace(/\\/g, '/')).replace(/^\.\//, '');
      const stem = base.replace(/\.[cm]?[jt]sx?$/, '');
      for (const c of [base, ...JS_RESOLVE.map(x => stem + x), ...JS_RESOLVE.map(x => base + x)]) if (facts.files.has(c) && JS_EXT.test(c)) return c;
      return null;
    };
    for (const spec of [...found].sort(byName)) {
      const main = fileOf(null, spec);
      if (!main) continue;
      const lines = (await readLines(facts, cache, main)).join('\n');
      const names = [];
      for (const m of lines.matchAll(DIRECT_EXPORT)) names.push({ name: m[1], file: main });
      for (const m of lines.matchAll(/^export\s*\*\s*from\s*['"](\.[^'"]*)['"]/gm)) {
        const from = fileOf(main, m[1]);
        if (!from) continue;
        const inner = (await readLines(facts, cache, from)).join('\n');
        for (const x of inner.matchAll(DIRECT_EXPORT)) names.push({ name: x[1], file: from });
      }
      for (const m of lines.matchAll(/^export\s*\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?/gm)) {
        const from = m[2]?.startsWith('.') ? fileOf(main, m[2]) : m[2] ? null : main;
        if (!from) continue;
        for (const part of m[1].split(',')) {
          const x = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
          if (x) names.push({ name: x[2] ?? x[1], source: x[1], file: from });
        }
      }
      for (const n of names) {
        const symbol = inFile(facts, index, n.file, n.source ?? n.name);
        if (symbol && symbol.kind !== 'module') candidates.push({ key: '', name: n.name, symbol: implementation(facts, symbol, weight) });
      }
    }
  }

  const out = [];
  const replaced = new Set(); // symbols whose export entry an api entry supersedes
  const byPackage = new Map();
  for (const c of candidates) {
    if (!byPackage.has(c.key)) byPackage.set(c.key, new Map());
    if (!byPackage.get(c.key).has(c.symbol.id)) byPackage.get(c.key).set(c.symbol.id, c);
  }
  for (const key of [...byPackage.keys()].sort(byName)) {
    const ranked = [...byPackage.get(key).values()]
      .sort((a, b) => (weight.get(b.symbol.id) ?? 0) - (weight.get(a.symbol.id) ?? 0) || byName(a.name, b.name));
    let count = 0;
    for (const c of ranked) {
      if (count >= API_CAP) break;
      replaced.add(c.symbol.id);
      for (const t of apiTargets(facts, c.symbol)) {
        if (count >= API_CAP) break;
        count++;
        const line = await symbolLine(facts, cache, t.symbol);
        out.push({ id: `api:${t.symbol.file}:${line}`, kind: 'api', name: t.name, file: t.symbol.file, line, symbol: t.symbol.id });
      }
    }
  }
  return { out, replaced };
}

// --- call paths ---------------------------------------------------------------

function tracePaths(facts, entries, { maxDepth = 8 } = {}) {
  const out = new Map();
  for (const c of facts.calls) {
    if (!out.has(c.from)) out.set(c.from, []);
    out.get(c.from).push(c);
  }
  for (const list of out.values()) list.sort((a, b) => a.line - b.line || a.column - b.column || byName(a.to, b.to));

  const paths = [];
  const reach = new Map();
  for (const entry of entries) {
    const root = facts.symbols.get(entry.symbol);
    if (!root) { reach.set(entry.id, new Set()); continue; }
    const parent = new Map([[root.id, null]]);
    const depth = new Map([[root.id, 0]]);
    const queue = [root.id];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (depth.get(id) >= maxDepth) continue;
      for (const c of out.get(id) ?? []) {
        if (parent.has(c.to) || !facts.symbols.has(c.to)) continue;
        parent.set(c.to, { from: id, callee: c.callee });
        depth.set(c.to, depth.get(id) + 1);
        queue.push(c.to);
      }
    }
    reach.set(entry.id, new Set(queue.map(id => facts.symbols.get(id).file)));

    const hasChild = new Set([...parent.values()].filter(Boolean).map(p => p.from));
    let best = null;
    for (const id of queue) {
      if (hasChild.has(id)) continue;
      const chain = [];
      for (let n = id; n; n = parent.get(n)?.from) chain.unshift(n);
      const files = new Set(chain.map(n => facts.symbols.get(n).file)).size;
      if (!best || files > best.files || (files === best.files && id < best.id)) best = { id, files, chain };
    }
    paths.push({ entry: entry.id, steps: best.chain.map(id => {
      const s = facts.symbols.get(id);
      return { symbol: id, file: s.file, line: s.start, label: parent.get(id)?.callee ?? s.name };
    }) });
  }
  return { paths, reach };
}

module.exports = { findEntries, tracePaths };
