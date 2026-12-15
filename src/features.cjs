'use strict';

// Deterministic, no-AI runtime feature discovery.
// Finds what a project does from examples/tests, runtime entries, and exported class methods.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { evidenceOnlyFile } = require('./unified-model.cjs');
const { traceFromSymbol } = require('./structural-model.cjs');

const HARNESS_DIRECTORY = /(?:^|\/)\.(?:specify|kiro|claude|github|cursor)\//i;
const EXAMPLE_DIRECTORY = /(?:^|\/)(?:examples?|demo|samples?)\//i;
const SOURCE_EXT = new Set(['.py', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const WALK_SKIP = new Set([
  '.git', 'node_modules', '.architecture-assessment', '.codeboarding',
  '.pytest_cache', '__pycache__', '.mypy_cache', '.ruff_cache',
  'dist', 'build', 'coverage', 'venv', '.venv', 'env'
]);
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_NAME_LENGTH = 60;
const MAX_TITLE_LENGTH = 32;
const MAX_DESC_LENGTH = 140;

const COMMON_BUILTINS = new Set([
  'get', 'set', 'add', 'pop', 'keys', 'values', 'items', 'append', 'extend', 'update',
  'clear', 'copy', 'split', 'join', 'strip', 'lstrip', 'rstrip', 'replace', 'format',
  'encode', 'decode', 'sort', 'filter', 'map', 'reduce', 'push', 'shift', 'unshift',
  'slice', 'splice', 'includes', 'indexOf', 'toString', 'valueOf', 'read', 'write',
  'close', 'open', 'start', 'stop', 'run', 'count', 'index', 'find', 'match', 'search',
  'keys', 'entries', 'has', 'delete', 'remove', 'insert', 'reverse', 'lower', 'upper',
  'startswith', 'endswith', 'wait', 'sleep', 'exit', 'print', 'log', 'warn', 'error',
  'info', 'debug', 'assert', 'raises', 'patch', 'Mock', 'MagicMock'
]);

const byName = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : Number(a > b));
const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

function isHarnessFile(file) {
  return HARNESS_DIRECTORY.test(normalizePath(file));
}

function isExampleFile(file) {
  const norm = normalizePath(file);
  return !isHarnessFile(norm) && EXAMPLE_DIRECTORY.test(norm);
}

function isTestFile(file) {
  const norm = normalizePath(file);
  return !isHarnessFile(norm) && !isExampleFile(norm) && evidenceOnlyFile(norm);
}

// --- source collection (sync & async) ----------------------------------------

function walkSourcesSync(root, wantProjectFiles) {
  const sources = new Map();
  if (!root) return sources;
  let realRoot;
  try { realRoot = fs.realpathSync(root); } catch { return sources; }

  const readSafe = rel => {
    const norm = normalizePath(rel);
    if (!norm || sources.has(norm) || isHarnessFile(norm)) return;
    const full = path.join(realRoot, norm);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SOURCE_BYTES) return;
      sources.set(norm, fs.readFileSync(full, 'utf8'));
    } catch { /* ignore unreadable */ }
  };

  for (const file of wantProjectFiles) readSafe(file);

  const visit = dir => {
    let entries;
    try { entries = fs.readdirSync(path.join(realRoot, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || WALK_SKIP.has(entry.name)) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (isHarnessFile(rel + (entry.isDirectory() ? '/' : ''))) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        visit(rel);
      } else if (entry.isFile()) {
        const ext = path.posix.extname(entry.name).toLowerCase();
        if (SOURCE_EXT.has(ext) && (isExampleFile(rel) || isTestFile(rel))) {
          readSafe(rel);
        }
      }
    }
  };
  visit('');
  return sources;
}

async function collectFeatureSources(root, projectFiles = []) {
  const sources = new Map();
  if (!root) return sources;
  let realRoot;
  try { realRoot = await fsp.realpath(root); } catch { return sources; }

  const readSafe = async rel => {
    const norm = normalizePath(rel);
    if (!norm || sources.has(norm) || isHarnessFile(norm)) return;
    const full = path.join(realRoot, norm);
    try {
      const stat = await fsp.lstat(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SOURCE_BYTES) return;
      sources.set(norm, await fsp.readFile(full, 'utf8'));
    } catch { /* ignore unreadable */ }
  };

  await Promise.all([...projectFiles].map(readSafe));

  const extra = [];
  const visit = async dir => {
    let entries;
    try { entries = await fsp.readdir(path.join(realRoot, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || WALK_SKIP.has(entry.name)) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (isHarnessFile(rel + (entry.isDirectory() ? '/' : ''))) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await visit(rel);
      } else if (entry.isFile()) {
        const ext = path.posix.extname(entry.name).toLowerCase();
        if (SOURCE_EXT.has(ext) && (isExampleFile(rel) || isTestFile(rel))) {
          extra.push(rel);
        }
      }
    }
  };
  await visit('');
  await Promise.all(extra.map(readSafe));
  return sources;
}

// --- input normalization -----------------------------------------------------

function normalizeGraph(analysis, flows, callGraph) {
  const methods = new Map(); // id -> { id, qualifiedName, file, start, end, type }
  const edges = []; // [from, to, line]
  const seenEdge = new Set();
  const addEdge = (from, to, line = 0) => {
    if (!from || !to || from === to) return;
    const key = from + '\n' + to;
    if (seenEdge.has(key)) return;
    seenEdge.add(key);
    edges.push([from, to, line | 0]);
  };

  if (callGraph && Array.isArray(callGraph.methods)) {
    for (const row of callGraph.methods) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [id, qualifiedName, rawFile, start, end, type] = row;
      const file = normalizePath(rawFile);
      methods.set(id, { id, qualifiedName, file, start: start | 0, end: end | 0, type: String(type).toUpperCase() });
    }
    for (const row of callGraph.edges ?? []) {
      if (Array.isArray(row) && row.length >= 2) addEdge(row[0], row[1], row[2] ?? 0);
    }
  } else if (analysis && typeof analysis === 'object') {
    if (analysis.methods instanceof Map) {
      for (const [id, m] of analysis.methods) {
        methods.set(id, {
          id, qualifiedName: m.qualifiedName, file: normalizePath(m.file),
          start: m.start | 0, end: m.end | 0, type: String(m.type ?? '').toUpperCase()
        });
      }
      for (const edge of analysis.edges ?? []) {
        const from = edge?.from?.id ?? edge?.[0];
        const to = edge?.to?.id ?? edge?.[1];
        const line = edge?.sites?.[0]?.line ?? edge?.[2] ?? 0;
        addEdge(from, to, line);
      }
    } else if (analysis.files && typeof analysis.files === 'object') {
      for (const [rawFile, entry] of Object.entries(analysis.files)) {
        const file = normalizePath(rawFile);
        for (const [qualifiedName, row] of Object.entries(entry?.methods ?? {})) {
          if (!Array.isArray(row) || row.length < 5) continue;
          const [start, end, type, , id] = row;
          methods.set(id, { id, qualifiedName, file, start: start | 0, end: end | 0, type: String(type).toUpperCase() });
        }
      }
      for (const row of analysis.edges ?? []) {
        if (Array.isArray(row) && row.length >= 2) addEdge(row[0], row[1], row[2] ?? 0);
      }
    }
    for (const row of flows?.calls ?? []) {
      if (Array.isArray(row) && row.length >= 2) addEdge(row[0], row[1], row[2] ?? 0);
    }
  }

  return { methods, edges };
}

// --- docstrings & naming -----------------------------------------------------

function cleanMarkup(text) {
  return String(text ?? '')
    .replace(/:(?:meth|func|class|attr|mod|exc|obj|data):`~?([^`]+)`/g, (_, inner) => inner.split('.').at(-1))
    .replace(/``([^`]+)``/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstParagraph(raw) {
  const lines = String(raw ?? '').split(/\r\n?|\n/).map(l => l.trim());
  let start = 0;
  while (start < lines.length && !lines[start]) start++;
  const para = [];
  for (let i = start; i < lines.length; i++) {
    if (!lines[i]) break;
    para.push(lines[i]);
  }
  return cleanMarkup(para.join(' '));
}

function extractSymbolDocstring(file, text, startLine, endLine) {
  if (typeof text !== 'string' || !text || !startLine) return '';
  const ext = path.posix.extname(file).toLowerCase();
  const lines = text.split(/\r\n?|\n/);
  const startIdx = Math.max(0, startLine - 1);
  const endIdx = Math.min(lines.length - 1, Math.max(startIdx, (endLine || startLine) - 1));

  if (ext === '.py') {
    // Advance past decorators and multi-line def/class header until the closing ':' line.
    let i = startIdx;
    while (i <= endIdx && /^\s*@/.test(lines[i])) i++;
    if (i > endIdx || !/^\s*(?:async\s+def|def|class)\b/.test(lines[i])) return '';
    while (i <= endIdx) {
      const stripped = lines[i].replace(/#.*$/, '').trimEnd();
      i++;
      if (stripped.endsWith(':')) break;
    }
    while (i <= endIdx && /^\s*$/.test(lines[i])) i++;
    if (i > endIdx) return '';
    const m = /^\s*[rRuUbBfF]{0,2}("""|''')([\s\S]*)$/.exec(lines[i]);
    if (!m) return '';
    const quote = m[1];
    const rest = m[2];
    const sameLine = rest.indexOf(quote);
    if (sameLine >= 0) return firstParagraph(rest.slice(0, sameLine));
    const collected = [rest];
    for (let j = i + 1; j <= endIdx; j++) {
      const closeAt = lines[j].indexOf(quote);
      if (closeAt >= 0) {
        collected.push(lines[j].slice(0, closeAt));
        break;
      }
      collected.push(lines[j]);
    }
    return firstParagraph(collected.join('\n'));
  }

  // JS / TS: JSDoc or contiguous // comment immediately above the symbol declaration.
  let i = startIdx - 1;
  while (i >= 0 && (/^\s*$/.test(lines[i]) || /^\s*@/.test(lines[i]))) i--;
  if (i < 0) return '';
  if (/\*\/\s*$/.test(lines[i])) {
    const collected = [];
    for (let j = i; j >= 0; j--) {
      const raw = lines[j];
      const openAt = raw.indexOf('/*');
      const chunk = (openAt >= 0 ? raw.slice(openAt + 2) : raw)
        .replace(/\*\/\s*$/, '')
        .replace(/^\s*\*+\s?/, '');
      collected.unshift(chunk);
      if (openAt >= 0) break;
    }
    return firstParagraph(collected.join('\n'));
  }
  if (/^\s*\/\/\/?/.test(lines[i])) {
    const collected = [];
    for (let j = i; j >= 0; j--) {
      const m = /^\s*\/\/\/?\s?(.*)$/.exec(lines[j]);
      if (!m) break;
      collected.unshift(m[1]);
    }
    return firstParagraph(collected.join('\n'));
  }
  return '';
}

function splitFirstSentence(text) {
  const clean = cleanMarkup(text);
  if (!clean) return { first: '', rest: '' };
  const m = /^(.+?[.!?])(?:\s+([\s\S]+))?$/.exec(clean);
  if (!m) return { first: clean, rest: '' };
  return { first: m[1].trim(), rest: (m[2] ?? '').trim() };
}

function humaniseToken(raw) {
  const spaced = String(raw ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return '';
  const words = spaced.split(' ').map((w, idx) => {
    if (idx === 0) return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    return /^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase();
  });
  return words.join(' ');
}

function humaniseSymbolName(qualifiedName) {
  const parts = String(qualifiedName ?? '').split('.').filter(Boolean);
  if (parts.length >= 2) {
    const owner = parts[parts.length - 2];
    const member = humaniseToken(parts[parts.length - 1]);
    return `${member} (${owner})`;
  }
  return humaniseToken(parts[0] ?? qualifiedName);
}

function truncate(text, max) {
  if (!text || text.length <= max) return text;
  return text.slice(0, max - 1).trimEnd() + '…';
}

function formatNameAndDescription(sym, docstring, evidenceFiles) {
  const { first, rest } = splitFirstSentence(docstring);
  const firstNoDot = first.replace(/[.]+$/, '').trim();
  const evidenceText = evidenceFiles.length ? `Used in ${evidenceFiles[0]}` : '';

  // A short, plain docstring sentence makes the best title ("Connect to the hub"); a long or code-like one
  // ("Turn the light off … brightness of zero") reads badly as a title, so the symbol name is used and the
  // docstring explains it underneath.
  if (firstNoDot && firstNoDot.length <= MAX_TITLE_LENGTH && !/[()_`=<>[\]{}]/.test(firstNoDot)) {
    const desc = rest ? truncate(rest, MAX_DESC_LENGTH) : evidenceText;
    return { name: firstNoDot, description: desc };
  }
  const name = humaniseSymbolName(sym.qualifiedName);
  const desc = first ? truncate(first, MAX_DESC_LENGTH) : evidenceText;
  return { name, description: desc };
}

// --- class & symbol exclusions -----------------------------------------------

function inspectClasses(methods, sources, outgoingCount) {
  const excludedClasses = new Set(); // "file#ClassName"
  const classInfo = new Map(); // "file#ClassName" -> { isException, isEnumOrData }

  for (const sym of methods.values()) {
    if (sym.type !== 'CLASS') continue;
    const key = `${sym.file}#${sym.qualifiedName}`;
    const simpleName = sym.qualifiedName.split('.').at(-1);
    let isException = /(?:Error|Exception)$/.test(simpleName);
    let isEnumOrData = false;

    const text = sources.get(sym.file);
    if (text && sym.start >= 1) {
      const lines = text.split(/\r\n?|\n/);
      const header = lines.slice(Math.max(0, sym.start - 1), Math.min(lines.length, sym.start + 2)).join(' ');
      const above = lines.slice(Math.max(0, sym.start - 4), Math.max(0, sym.start - 1)).join('\n');
      if (/\(\s*[^)]*\b(?:BaseException|\w*(?:Error|Exception))\b/.test(header) ||
          /\bextends\s+\w*(?:Error|Exception)\b/.test(header)) {
        isException = true;
      }
      if (/\(\s*[^)]*\b(?:Enum|IntEnum|StrEnum|Flag|IntFlag|NamedTuple|TypedDict|Protocol)\b/.test(header) ||
          /@dataclass\b/.test(above) || /@dataclass\b/.test(header)) {
        isEnumOrData = true;
      }
    }

    classInfo.set(key, { isException, isEnumOrData });
    if (isException) excludedClasses.add(key);
    else if (isEnumOrData && (outgoingCount.get(sym.id) ?? 0) === 0) {
      // Also check if any method on this class has outgoing calls.
      const prefix = sym.qualifiedName + '.';
      const anyMethodCalls = [...methods.values()].some(
        m => m.file === sym.file && m.qualifiedName.startsWith(prefix) && (outgoingCount.get(m.id) ?? 0) > 0
      );
      if (!anyMethodCalls) excludedClasses.add(key);
    }
  }

  return { excludedClasses, classInfo };
}

function isExcludedSymbol(sym, excludedClasses, classInfo, outgoingCount) {
  if (!sym || isHarnessFile(sym.file)) return true;
  const parts = sym.qualifiedName.split('.');
  if (parts.some(seg => seg.startsWith('_'))) return true;
  if (/(?:Error|Exception)$/.test(parts[0])) return true;
  if (parts.length >= 2) {
    const ownerKey = `${sym.file}#${parts.slice(0, -1).join('.')}`;
    if (excludedClasses.has(ownerKey)) return true;
    if (classInfo.get(ownerKey)?.isEnumOrData && (outgoingCount.get(sym.id) ?? 0) === 0) return true;
  } else if (sym.type === 'CLASS') {
    const key = `${sym.file}#${sym.qualifiedName}`;
    if (excludedClasses.has(key)) return true;
  }
  return false;
}

// --- example & test call scanning --------------------------------------------

function stripCommentsAndStrings(code, isPython) {
  if (isPython) {
    return code
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '""')
      .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
      .replace(/#[^\n]*/g, '');
  }
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
    .replace(/\/\/[^\n]*/g, '');
}

function extractImportedNames(code) {
  const names = new Set();
  // Python: from x import A, B as C / import A
  for (const m of code.matchAll(/^\s*from\s+[\w.]+\s+import\s+(\([^)]*\)|[^\n]+)/gm)) {
    const body = m[1].replace(/[()]/g, ' ').replace(/#[^\n]*/g, '');
    for (const part of body.split(/[,\n]/)) {
      const x = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (x) { names.add(x[1]); if (x[2]) names.add(x[2]); }
    }
  }
  for (const m of code.matchAll(/^\s*import\s+([\w.,\s]+)/gm)) {
    for (const part of m[1].split(',')) {
      const x = /^\s*([\w.]+)(?:\s+as\s+(\w+))?/.exec(part);
      if (x) { names.add(x[1].split('.').at(-1)); if (x[2]) names.add(x[2]); }
    }
  }
  // JS/TS: import { A, B } from '...' / const { A } = require('...')
  for (const m of code.matchAll(/(?:import|const|let|var)\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const x = /^\s*(\w+)(?:\s*(?:as|:)\s*(\w+))?\s*$/.exec(part);
      if (x) { names.add(x[1]); if (x[2]) names.add(x[2]); }
    }
  }
  return names;
}

function extractReceiverHints(strippedCode) {
  // Map variable name -> hint token (e.g. `hub = DemoHub(...)` -> hub: 'DemoHub', `motor = hub.motor(0)` -> motor: 'motor').
  const hints = new Map();
  for (const m of strippedCode.matchAll(/\b([a-zA-Z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:await\s+)?(?:new\s+)?([a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)?)\s*\(/g)) {
    const varName = m[1];
    const rhs = m[2].split('.').at(-1);
    if (varName && rhs) hints.set(varName, rhs);
  }
  return hints;
}

function scanCallerFiles(sources, publicCallables, exportedClasses) {
  // Index public callables by member name.
  const functionsByName = new Map(); // name -> sym[]
  const methodsByName = new Map(); // methodName -> sym[]
  const byQualified = new Map(); // qualifiedName -> sym[]

  for (const sym of publicCallables) {
    if (!byQualified.has(sym.qualifiedName)) byQualified.set(sym.qualifiedName, []);
    byQualified.get(sym.qualifiedName).push(sym);
    const parts = sym.qualifiedName.split('.');
    if (sym.type === 'FUNCTION' && parts.length === 1) {
      if (!functionsByName.has(sym.qualifiedName)) functionsByName.set(sym.qualifiedName, []);
      functionsByName.get(sym.qualifiedName).push(sym);
    } else if (sym.type === 'METHOD' && parts.length >= 2) {
      const member = parts[parts.length - 1];
      if (!methodsByName.has(member)) methodsByName.set(member, []);
      methodsByName.get(member).push(sym);
    }
  }

  const usedInExamples = new Map(); // symId -> Set<file>
  const usedInTests = new Map(); // symId -> Set<file>
  const record = (map, symId, file) => {
    if (!map.has(symId)) map.set(symId, new Set());
    map.get(symId).add(file);
  };

  for (const [file, rawText] of [...sources.entries()].sort(([a], [b]) => byName(a, b))) {
    const isEx = isExampleFile(file);
    const isTe = !isEx && isTestFile(file);
    if (!isEx && !isTe) continue;
    const targetMap = isEx ? usedInExamples : usedInTests;

    const isPy = file.endsWith('.py');
    const stripped = stripCommentsAndStrings(rawText, isPy);
    const imported = extractImportedNames(rawText);
    const varHints = extractReceiverHints(stripped);

    // 1. Attribute / method calls: receiver.member(
    for (const m of stripped.matchAll(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g)) {
      const receiver = m[1];
      const member = m[2];
      if (member.startsWith('_')) continue;

      // Exact Class.method( match
      const exact = byQualified.get(`${receiver}.${member}`);
      if (exact?.length) {
        for (const sym of exact) record(targetMap, sym.id, file);
        continue;
      }

      const candidates = methodsByName.get(member);
      if (!candidates?.length) continue;

      const hint = varHints.get(receiver) ?? '';
      const recvLow = receiver.toLowerCase();
      const hintLow = hint.toLowerCase();

      const scored = candidates.map(sym => {
        const owner = sym.qualifiedName.split('.').slice(-2, -1)[0] ?? '';
        const ownerLow = owner.toLowerCase();
        let score = 0;
        if (hint && owner === hint) score += 6;
        else if (hintLow && (ownerLow.includes(hintLow) || hintLow.includes(ownerLow))) score += 4;
        if (recvLow.length >= 2 && (ownerLow.includes(recvLow) || recvLow.includes(ownerLow))) score += 4;
        if (imported.has(owner)) score += 3;
        if (exportedClasses.has(owner)) score += 1;
        return { sym, score };
      });

      const bestScore = Math.max(...scored.map(s => s.score));
      // For common built-in method names (stop, get, set, close, read, write, ...), require positive class/receiver evidence.
      if (COMMON_BUILTINS.has(member) && bestScore < 3) continue;
      // If multiple classes share this method name, only attribute to the top-scoring match(es).
      if (scored.length > 1 && bestScore === 0) continue;

      for (const s of scored) {
        if (s.score === bestScore) record(targetMap, s.sym.id, file);
      }
    }

    // 2. Direct function calls: funcName( (not preceded by . or def/class/function)
    for (const m of stripped.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
      const name = m[1];
      if (name.startsWith('_')) continue;
      const before = stripped.slice(Math.max(0, m.index - 24), m.index);
      if (/\b(?:def|class|function)\s+$/.test(before)) continue;
      const candidates = functionsByName.get(name);
      if (!candidates?.length) continue;
      if (COMMON_BUILTINS.has(name) && !imported.has(name)) continue;
      for (const sym of candidates) record(targetMap, sym.id, file);
    }
  }

  return { usedInExamples, usedInTests };
}

// --- call tree metrics -------------------------------------------------------

function traceMetrics(callGraphObj, symId, maxDepth = 8) {
  const traced = traceFromSymbol(callGraphObj, symId, { maxDepth, maxFiles: 64, maxEdges: 120 });
  const files = traced.nodes.map(n => n.file);
  let callDepth = 0;
  for (const n of traced.nodes) if ((n.depth ?? 0) > callDepth) callDepth = n.depth;

  // Also compute symbol-level BFS depth and reached symbol IDs so intra-file call chains count toward callDepth & symbols.
  const adj = new Map();
  for (const [from, to] of callGraphObj.edges ?? []) {
    if (!adj.has(from)) adj.set(from, []);
    adj.get(from).push(to);
  }
  const visited = new Map([[symId, 0]]);
  const queue = [symId];
  let callCount = 0;
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    const d = visited.get(cur);
    if (d >= maxDepth) continue;
    for (const next of adj.get(cur) ?? []) {
      callCount++;
      if (!visited.has(next)) {
        visited.set(next, d + 1);
        if (d + 1 > callDepth) callDepth = d + 1;
        queue.push(next);
      }
    }
  }

  return {
    filesTouched: Math.max(1, files.length),
    callDepth,
    callCount,
    stepCount: traced.edges.length,
    files,
    symbols: [...visited.keys()]
  };
}

// --- main entry point --------------------------------------------------------

function discoverFeatures({ analysis, flows, callGraph, root, sources } = {}) {
  const { methods, edges } = normalizeGraph(analysis, flows, callGraph);
  if (!methods.size) return [];

  const projectFiles = new Set([...methods.values()].map(m => m.file).filter(f => f && !isHarnessFile(f)));
  let sourceMap;
  if (sources instanceof Map) {
    sourceMap = sources;
  } else if (sources && typeof sources === 'object') {
    sourceMap = new Map(Object.entries(sources).map(([k, v]) => [normalizePath(k), v]));
  } else if (root) {
    sourceMap = walkSourcesSync(root, projectFiles);
  } else {
    sourceMap = new Map();
  }

  const outgoingCount = new Map();
  for (const [from] of edges) outgoingCount.set(from, (outgoingCount.get(from) ?? 0) + 1);

  const { excludedClasses, classInfo } = inspectClasses(methods, sourceMap, outgoingCount);

  // Build normalized callGraph array shape for traceFromSymbol.
  const callGraphObj = {
    methods: [...methods.values()].map(m => [m.id, m.qualifiedName, m.file, m.start, m.end, m.type]),
    edges
  };

  // Exported classes: from flows.entries (api/export) or fallback to all non-excluded public classes.
  const exportedClasses = new Set();
  for (const entry of flows?.entries ?? []) {
    if (isHarnessFile(entry.file)) continue;
    if (entry.kind === 'api' || entry.kind === 'export') {
      const topName = String(entry.name ?? '').split('.')[0];
      if (topName && !topName.startsWith('_')) exportedClasses.add(topName);
    }
  }
  if (!exportedClasses.size) {
    for (const sym of methods.values()) {
      if (sym.type === 'CLASS' && !isExcludedSymbol(sym, excludedClasses, classInfo, outgoingCount)) {
        exportedClasses.add(sym.qualifiedName);
      }
    }
  }

  // Public callable functions & methods (excluding private/dunder, exceptions, enums/dataclasses, harness).
  const publicCallables = [...methods.values()].filter(sym =>
    (sym.type === 'FUNCTION' || sym.type === 'METHOD') &&
    !isExcludedSymbol(sym, excludedClasses, classInfo, outgoingCount)
  );

  // Candidate 1: Used by examples and tests.
  const { usedInExamples, usedInTests } = scanCallerFiles(sourceMap, publicCallables, exportedClasses);
  const candidates = new Map(); // symId -> { sym, source }

  for (const sym of publicCallables) {
    if (usedInExamples.has(sym.id)) candidates.set(sym.id, { sym, source: 'example' });
    else if (usedInTests.has(sym.id)) candidates.set(sym.id, { sym, source: 'test' });
  }

  // Candidate 2: Runtime entries whose kind is not 'api' and not 'export' (route, cli, main, decorator).
  const pathsByEntry = new Map((flows?.paths ?? []).map(p => [p.entry, p]));
  const methodsByFile = new Map();
  for (const sym of methods.values()) {
    if (!methodsByFile.has(sym.file)) methodsByFile.set(sym.file, []);
    methodsByFile.get(sym.file).push(sym);
  }
  for (const entry of flows?.entries ?? []) {
    if (isHarnessFile(entry.file)) continue;
    if (entry.kind === 'api' || entry.kind === 'export') continue;
    const firstSymId = pathsByEntry.get(entry.id)?.steps?.[0]?.symbol;
    let sym = firstSymId ? methods.get(firstSymId) : null;
    if (!sym) {
      const inFile = (methodsByFile.get(normalizePath(entry.file)) ?? []).filter(m => m.type !== 'MODULE');
      sym = inFile.find(m => m.qualifiedName === entry.name) ??
        inFile.find(m => m.start <= entry.line && entry.line <= m.end) ?? null;
    }
    if (!sym || sym.type === 'CLASS') continue;
    if (isExcludedSymbol(sym, excludedClasses, classInfo, outgoingCount)) continue;
    if (!candidates.has(sym.id)) candidates.set(sym.id, { sym, source: 'entry', entryName: entry.name, entryKind: entry.kind });
  }

  // Candidate 3: Public methods of exported classes whose reachable call tree spans >= 2 project files or >= 3 calls.
  const metricsCache = new Map();
  const getMetrics = id => {
    if (!metricsCache.has(id)) metricsCache.set(id, traceMetrics(callGraphObj, id));
    return metricsCache.get(id);
  };

  for (const sym of publicCallables) {
    if (candidates.has(sym.id)) continue;
    if (sym.type !== 'METHOD') continue;
    const owner = sym.qualifiedName.split('.').slice(0, -1).join('.');
    if (!exportedClasses.has(owner)) continue;
    const m = getMetrics(sym.id);
    if (m.filesTouched >= 2 || m.callCount >= 3) {
      candidates.set(sym.id, { sym, source: 'api' });
    }
  }

  // Build final ranked feature objects.
  const features = [];
  for (const { sym, source, entryName, entryKind } of candidates.values()) {
    const m = getMetrics(sym.id);
    const exFiles = [...(usedInExamples.get(sym.id) ?? [])].sort(byName);
    const testFiles = [...(usedInTests.get(sym.id) ?? [])].sort(byName);
    const rank = 2 * m.filesTouched + m.callDepth + (exFiles.length ? 5 : 0) + (testFiles.length ? 3 : 0);

    const fileText = sourceMap.get(sym.file) ?? '';
    const docstring = extractSymbolDocstring(sym.file, fileText, sym.start, sym.end);
    const evidence = exFiles.length ? exFiles : testFiles;
    let { name, description } = formatNameAndDescription(sym, docstring, evidence);
    if (source === 'entry' && entryKind === 'route' && entryName && !docstring) {
      name = truncate(entryName, MAX_NAME_LENGTH);
    }

    features.push({
      id: 'feature:' + sym.id,
      symbolId: sym.id,
      qualifiedName: sym.qualifiedName,
      file: sym.file,
      line: sym.start || 1,
      kind: sym.type,
      name,
      description,
      filesTouched: m.filesTouched,
      callDepth: m.callDepth,
      stepCount: m.stepCount,
      rank,
      source,
      usedInExamples: exFiles,
      usedInTests: testFiles,
      files: m.files,
      symbols: m.symbols
    });
  }

  features.sort((a, b) => b.rank - a.rank || byName(a.name, b.name) || byName(a.qualifiedName, b.qualifiedName));
  return features;
}

function resolveSymbolAtPosition(analysisOrCallGraph, relFile, line) {
  const normFile = normalizePath(relFile);
  const lineNum = Number(line);
  if (!normFile || !Number.isFinite(lineNum) || lineNum < 1) return null;

  const methods = [];
  if (analysisOrCallGraph && Array.isArray(analysisOrCallGraph.methods)) {
    for (const row of analysisOrCallGraph.methods) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [id, qualifiedName, file, start, end, type] = row;
      if (normalizePath(file) === normFile && String(type).toUpperCase() !== 'MODULE') {
        methods.push({ id, qualifiedName, file: normFile, line: start | 0, endLine: end | 0, type: String(type).toUpperCase() });
      }
    }
  } else {
    const { methods: map } = normalizeGraph(analysisOrCallGraph, null, null);
    for (const m of map.values()) {
      if (m.file === normFile && m.type !== 'MODULE') {
        methods.push({ id: m.id, qualifiedName: m.qualifiedName, file: m.file, line: m.start, endLine: m.end, type: m.type });
      }
    }
  }

  const enclosing = methods.filter(m => m.line <= lineNum && lineNum <= Math.max(m.endLine, m.line));
  if (!enclosing.length) return null;
  const rankKind = t => (t === 'METHOD' || t === 'FUNCTION') ? 0 : 1;
  enclosing.sort((a, b) =>
    rankKind(a.type) - rankKind(b.type) ||
    (a.endLine - a.line) - (b.endLine - b.line) ||
    a.line - b.line ||
    byName(a.qualifiedName, b.qualifiedName)
  );
  return enclosing[0];
}

function findFeaturesForSymbol(features, symbol) {
  if (!Array.isArray(features) || !symbol) return [];
  const bySym = symbol.id ? features.filter(f => f.symbolId === symbol.id || (Array.isArray(f.symbols) && f.symbols.includes(symbol.id))) : [];
  if (bySym.length) return bySym;
  const normFile = normalizePath(symbol.file);
  if (!normFile) return [];
  return features.filter(f => f.file === normFile || (Array.isArray(f.files) && f.files.includes(normFile)));
}

module.exports = {
  discoverFeatures,
  collectFeatureSources,
  resolveSymbolAtPosition,
  findFeaturesForSymbol,
  humaniseSymbolName,
  formatNameAndDescription,
  extractSymbolDocstring,
  isHarnessFile,
  isExampleFile,
  isTestFile,
  HARNESS_DIRECTORY
};
