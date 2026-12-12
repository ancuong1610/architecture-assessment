'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { symbolKey } = require('./facts.cjs');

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
    let lines = [];
    try { lines = (await fs.readFile(path.join(facts.root, file), 'utf8')).split('\n'); } catch { /* unreadable */ }
    cache.set(file, lines);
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

async function readText(facts, file) {
  try { return await fs.readFile(path.join(facts.root, file), 'utf8'); } catch { return null; }
}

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
  const bins = typeof pkg.bin === 'string' ? { [pkg.name ?? path.basename(facts.root)]: pkg.bin } : pkg.bin ?? {};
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

  const seen = new Set();
  return entries.filter(e => !seen.has(e.id) && seen.add(e.id));
}

// --- call paths ---------------------------------------------------------------

// Instantiating a class reaches the methods no sibling method calls (its public surface); the class step itself is elided.
function classRoots(facts, out) {
  const roots = new Map();
  for (const c of facts.symbols.values()) {
    if (c.kind !== 'class') continue;
    const members = [...facts.symbols.values()].filter(m => m.owner === c.id && m.kind !== 'class');
    const ids = new Set(members.map(m => m.id));
    const called = new Set();
    for (const m of members) for (const call of out.get(m.id) ?? []) if (ids.has(call.to) && call.to !== m.id) called.add(call.to);
    roots.set(c.id, members.filter(m => !called.has(m.id)).sort((a, b) => a.start - b.start || byName(a.id, b.id)));
  }
  return roots;
}

function tracePaths(facts, entries, { maxDepth = 8 } = {}) {
  const out = new Map();
  for (const c of facts.calls) {
    if (!out.has(c.from)) out.set(c.from, []);
    out.get(c.from).push(c);
  }
  for (const list of out.values()) list.sort((a, b) => a.line - b.line || a.column - b.column || byName(a.to, b.to));
  const roots = classRoots(facts, out);
  const next = id => facts.symbols.get(id).kind === 'class'
    ? (roots.get(id) ?? []).map(m => ({ to: m.id, callee: m.name }))
    : out.get(id) ?? [];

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
      for (const c of next(id)) {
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
      const shown = chain.filter((n, i) => i === 0 || facts.symbols.get(n).kind !== 'class');
      const files = new Set(shown.map(n => facts.symbols.get(n).file)).size;
      if (!best || files > best.files || (files === best.files && id < best.id)) best = { id, files, shown };
    }
    paths.push({ entry: entry.id, steps: best.shown.map(id => {
      const s = facts.symbols.get(id);
      return { symbol: id, file: s.file, line: s.start, label: parent.get(id)?.callee ?? s.name };
    }) });
  }
  return { paths, reach };
}

module.exports = { findEntries, tracePaths };
