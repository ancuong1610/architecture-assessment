'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { sourceGraph } = require('../snapshot.cjs');
const { readSource } = require('../polyglot.cjs');
const { listWorkspaceFiles } = require('../project-tree.cjs');
const { evidenceOnlyFile } = require('../unified-model.cjs');
const { sourceHash } = require('../unified-evidence.cjs');

const SUPPORTED = new Map([
  ['.py', 'python'],
  ['.ts', 'typescript'], ['.tsx', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'],
  ['.js', 'javascript'], ['.jsx', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript']
]);
const OTHER = new Map([
  ['.go', 'Go'], ['.rs', 'Rust'], ['.java', 'Java'], ['.kt', 'Kotlin'], ['.cs', 'C#'],
  ['.cpp', 'C++'], ['.cc', 'C++'], ['.h', 'C++'], ['.hpp', 'C++'],
  ['.rb', 'Ruby'], ['.php', 'PHP'], ['.swift', 'Swift']
]);
const IGNORE_FILES = ['.codeboardingignore', '.architecture-assessment/ignore'];
const WALK_SKIP = new Set(['.git', 'node_modules']);
// Unambiguous key input for the module pseudo-symbol, so a member named like the module cannot collide.
const MODULE_KEY = '<module>';
const NODE_BUILTINS = new Set(require('node:module').builtinModules.map(name => name.replace(/^node:/, '').split('/')[0]));
const PYTHON_STDLIB = new Set(`
  __future__ _thread abc aifc argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii bisect
  builtins bz2 calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent
  configparser contextlib contextvars copy copyreg cProfile crypt csv ctypes curses dataclasses datetime dbm decimal
  difflib dis doctest email encodings enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools
  gc getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr importlib inspect
  io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap
  modulefinder multiprocessing netrc nntplib numbers operator optparse os ossaudiodev pathlib pdb pickle pickletools pkgutil
  platform plistlib poplib posix pprint profile pstats pty pwd py_compile pyclbr pydoc queue quopri random re readline
  reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd smtplib sndhdr
  socket socketserver sqlite3 ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog
  tabnanny tarfile telnetlib tempfile termios test textwrap threading time timeit tkinter token tokenize tomllib trace
  traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref
  webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo
`.trim().split(/\s+/));
const DOC_DIRECTORY = /(?:^|\/)(?:docs?|examples?)\//i;
const HARNESS_DIRECTORY = /(?:^|\/)\.(?:specify|kiro|claude|github|cursor)\//i;
const PYTHON_MISSING = 'not analysed: Python interpreter not found';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const byName = (a, b) => a < b ? -1 : Number(a > b);

function externalImport(specifier, language) {
  if (typeof specifier !== 'string' || !specifier || specifier === '<dynamic>') return null;
  const nodePrefix = language !== 'python' && specifier.startsWith('node:');
  let name = nodePrefix ? specifier.slice(5) : specifier;
  if (language === 'python') {
    name = name.split('.')[0];
    return name ? { name, stdlib: PYTHON_STDLIB.has(name) } : null;
  }
  if (name.startsWith('.') || name.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(name)) return null;
  const parts = name.split('/');
  name = name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (!name || name.startsWith('@') && parts.length < 2) return null;
  return { name, stdlib: nodePrefix || NODE_BUILTINS.has(name) };
}

function symbolKey(file, qualifiedName) {
  return crypto.createHash('sha1').update(file + '#' + qualifiedName).digest('base64url').slice(0, 12);
}

function moduleName(file) {
  const ext = path.posix.extname(file);
  return (ext ? file.slice(0, -ext.length) : file).split('/').join('.');
}

// --- gitignore-style matching -------------------------------------------------

function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$');
}

function parseIgnore(text) {
  const rules = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith('/') || line.includes('/');
    line = line.replace(/^\//, '');
    if (!line) continue;
    rules.push({ negate, dirOnly, regex: globToRegex(anchored ? line : '**/' + line) });
  }
  return rules;
}

function ignored(rules, file) {
  const parts = file.split('/');
  // As in Git, a file cannot be re-included once one of its folders is ignored.
  for (let n = 1; n <= parts.length; n++) {
    const isDir = n < parts.length;
    const candidate = parts.slice(0, n).join('/');
    let result = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(candidate)) result = !rule.negate;
    }
    if (result) return true;
  }
  return false;
}

async function ignoreRules(root) {
  const rules = [];
  for (const name of IGNORE_FILES) {
    try { rules.push(...parseIgnore(await fs.readFile(path.join(root, name), 'utf8'))); } catch { /* absent */ }
  }
  return rules;
}

// --- file inventory -----------------------------------------------------------

async function walk(root) {
  const files = [];
  async function visit(folder) {
    for (const entry of await fs.readdir(path.join(root, folder), { withFileTypes: true })) {
      if (entry.isSymbolicLink() || WALK_SKIP.has(entry.name)) continue;
      const rel = folder ? folder + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (rel !== '.architecture-assessment') await visit(rel);
      } else if (entry.isFile()) files.push(rel);
    }
  }
  await visit('');
  return files.sort(byName);
}

async function inventory(root) {
  try {
    return await listWorkspaceFiles(root);
  } catch {
    return walk(root);
  }
}

// UTF-8 text of a repository file, or null when it is a symlink, special, oversized or unreadable.
async function readRepoText(root, file) {
  const bytes = await readSource(path.join(await fs.realpath(root).catch(() => root), file));
  return bytes ? bytes.toString('utf8') : null;
}

// --- facts --------------------------------------------------------------------

function lineCountOf(lines) {
  return lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : Math.max(lines.length, 1);
}

async function collectFacts(root, { signal, python } = {}) {
  signal?.throwIfAborted();
  root = path.resolve(root);
  const all = await inventory(root);
  signal?.throwIfAborted();
  const rules = await ignoreRules(root);

  const graph = await sourceGraph(root, python ? { python } : {}, { signal });
  signal?.throwIfAborted();

  const fileNodes = new Set(graph.nodes.filter(n => n.kind === 'file').map(n => n.file));
  const failed = new Set(graph.coverage?.parseFailures ?? []);
  const facts = {
    root, files: new Map(), shallow: new Map(), symbols: new Map(), calls: [], imports: [], routes: [],
    unresolvedCalls: graph.coverage?.unresolvedCalls ?? 0, notAnalysed: [], totalFiles: all.length,
    unusedImports: [], importedNames: [], references: new Map(), outsideReferences: new Set(), decorated: new Map(), defaultExports: new Map(), warnings: [...(graph.warnings ?? [])]
  };

  const sources = new Map(); // file -> lines
  for (const file of all) {
    signal?.throwIfAborted();
    const ext = path.posix.extname(file).toLowerCase();
    const language = SUPPORTED.get(ext);
    if (ignored(rules, file) || HARNESS_DIRECTORY.test(file)) { facts.notAnalysed.push({ file, reason: 'ignored' }); continue; }
    if ((language || OTHER.has(ext)) && (evidenceOnlyFile(file) || DOC_DIRECTORY.test(file))) {
      facts.notAnalysed.push({ file, reason: evidenceOnlyFile(file) ? 'test or test support' : 'docs or examples' });
      continue;
    }
    if (!language) {
      const other = OTHER.get(ext);
      if (!other) { facts.notAnalysed.push({ file, reason: 'not source' }); continue; }
      const reason = 'not analysed: ' + other;
      const text = await readRepoText(root, file);
      const lineCount = text === null ? 1 : lineCountOf(text.split('\n'));
      facts.shallow.set(file, { file, language: other, lineCount });
      facts.notAnalysed.push({ file, reason });
      continue;
    }
    if (!fileNodes.has(file)) {
      facts.notAnalysed.push({ file, reason: language === 'python' && !graph.coverage?.pythonVersion ? PYTHON_MISSING : 'not analysed: not parsed' });
      continue;
    }
    if (failed.has(file)) { facts.notAnalysed.push({ file, reason: 'not analysed: Python parse failure' }); continue; }
    let buffer;
    try { buffer = await fs.readFile(path.join(root, file)); } catch {
      facts.notAnalysed.push({ file, reason: 'not analysed: unreadable' });
      continue;
    }
    const lines = buffer.toString('utf8').split('\n');
    const lineCount = lineCountOf(lines);
    sources.set(file, lines);
    const module = moduleName(file);
    facts.files.set(file, { file, language, hash: sourceHash(buffer.toString('utf8')), lineCount, module,
      imports: { internal: [], external: [], external_stdlib: [] } });
    const id = symbolKey(file, MODULE_KEY);
    facts.symbols.set(id, { id, file, name: module.split('.').pop(), qualifiedName: module, kind: 'module',
      start: 1, end: lineCount, hash: sha256(lines.slice(0, lineCount).join('\n')), owner: null });
  }

  // Map analyzer node ids to symbol ids.
  const byNode = new Map();
  for (const node of graph.nodes) if (node.kind === 'file' && facts.files.has(node.file)) {
    byNode.set(node.id, symbolKey(node.file, MODULE_KEY));
  }
  const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
  const qualified = node => {
    const parts = [];
    for (let n = node; n && ['class', 'function', 'method'].includes(n.kind); n = nodeById.get(n.parent)) parts.unshift(n.label);
    return parts.join('.');
  };
  const duplicates = new Map();
  let duplicateCount = 0;
  for (const node of graph.nodes) {
    if (!['class', 'function', 'method'].includes(node.kind) || !facts.files.has(node.file)) continue;
    const qualifiedName = qualified(node);
    let id = symbolKey(node.file, qualifiedName);
    if (facts.symbols.has(id)) {
      // Redefinitions, overloads and anonymous members share a qualified name: keep every one, in source order.
      const seen = (duplicates.get(node.file + '#' + qualifiedName) ?? 1) + 1;
      duplicates.set(node.file + '#' + qualifiedName, seen);
      id = symbolKey(node.file, qualifiedName + '#' + seen);
      duplicateCount++;
    }
    const lines = sources.get(node.file);
    const start = node.startLine ?? node.line;
    const end = Math.max(node.endLine ?? start, start);
    const parent = byNode.get(node.parent) ?? null;
    byNode.set(node.id, id);
    facts.symbols.set(id, { id, file: node.file, name: node.label, qualifiedName, kind: node.kind,
      start, end, hash: sha256(lines.slice(start - 1, end).join('\n')),
      owner: nodeById.get(node.parent)?.kind === 'file' ? facts.symbols.has(parent) ? parent : null : parent });
    if (node.bases?.length) facts.symbols.get(id).bases = node.bases;
  }

  if (duplicateCount) facts.warnings.push(`${duplicateCount} symbol(s) share a qualified name with another symbol in the same file; later ones are keyed with #2, #3 in source order.`);

  for (const edge of graph.edges) {
    const from = byNode.get(edge.source);
    if (edge.kind === 'import') {
      const a = nodeById.get(edge.source)?.file, b = nodeById.get(edge.target)?.file;
      if (facts.files.has(a) && facts.files.has(b)) {
        facts.imports.push({ fromFile: a, toFile: b, line: edge.line ?? 0 });
        facts.files.get(a).imports.internal.push(b);
      }
    } else if (edge.kind === 'call') {
      const to = byNode.get(edge.target);
      if (from && to) facts.calls.push({ from, to, file: edge.file, line: edge.line ?? 0, column: edge.column ?? 0,
        callee: nodeById.get(edge.target).label });
    } else if (edge.kind === 'route' && facts.files.has(edge.file)) {
      facts.routes.push({ method: edge.method, path: edge.route, symbol: byNode.get(edge.target) ?? null,
        file: edge.file, line: edge.line ?? 0 });
    }
  }

  for (const site of graph.coverage?.unresolvedImportSites ?? []) {
    const info = facts.files.get(site.file);
    if (!info || info.language === 'python' && site.level) continue;
    const imported = externalImport(site.specifier, info.language);
    if (!imported) continue;
    info.imports[imported.stdlib ? 'external_stdlib' : 'external'].push(imported.name);
  }
  for (const info of facts.files.values()) {
    for (const key of Object.keys(info.imports)) info.imports[key] = [...new Set(info.imports[key])].sort(byName);
  }

  // Which names each import edge takes: match the extractor's import statements to edges by file and line.
  const edgesAt = new Map();
  for (const imp of facts.imports) {
    const key = `${imp.fromFile}\0${imp.line}`;
    if (!edgesAt.has(key)) edgesAt.set(key, []);
    edgesAt.get(key).push(imp.toFile);
  }
  const seenNames = new Set();
  for (const item of graph.importedNames ?? []) {
    for (const toFile of edgesAt.get(`${item.file}\0${item.line}`) ?? []) {
      const key = `${item.file}\0${toFile}\0${item.name}`;
      if (!seenNames.has(key)) { seenNames.add(key); facts.importedNames.push({ fromFile: item.file, toFile, name: item.name }); }
    }
  }
  for (const r of graph.references ?? []) {
    if (facts.files.has(r.file)) { facts.references.set(r.file, new Set(r.names)); facts.decorated.set(r.file, new Set(r.decorated ?? [])); }
    else if (!HARNESS_DIRECTORY.test(r.file)) for (const name of r.names ?? []) facts.outsideReferences.add(name); // tests and other files kept off the map
  }
  if (graph.referencesIncomplete) facts.referencesIncomplete = true;
  for (const d of graph.defaultExports ?? []) if (facts.files.has(d.file)) facts.defaultExports.set(d.file, d.name);
  facts.unusedImports = (graph.unusedImports ?? []).filter(item => facts.files.has(item.file)).map(item => ({ ...item }));
  facts.notAnalysed.sort((a, b) => byName(a.file, b.file));
  return facts;
}

module.exports = { collectFacts, symbolKey, readRepoText, HARNESS_DIRECTORY };
