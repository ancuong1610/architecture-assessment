'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { localFile } = require('./snapshot.cjs');
const { localGit } = require('./architecture-history.cjs');
const { localInventory, docKind, TEST_FOLDER } = require('./doc-structure.cjs');
const { classifyDoc, docRank, detectHarnesses } = require('./harness-profiles.cjs');

const READINESS_VERSION = 1;
const MAX_SOURCE_FILES = 2000;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READING_ORDER = 20;
const MAX_EXAMPLES = 5;
const MIN_README_LINES = 20;

const PYTHON_EXT = new Set(['.py']);
const JSDOC_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.java', '.kt', '.cs', '.php']);
const SLASH_DOC_EXT = new Set(['.go', '.rs', '.swift']);
const SOURCE_EXT = new Set([...PYTHON_EXT, ...JSDOC_EXT, ...SLASH_DOC_EXT]);

const TEST_FILENAME = /(?:\.test\.[^/]+$|\.spec\.[^/]+$|^test_[^/]*\.py$|_test\.py$|_test\.go$|Test\.java$)/;
const JSDOC_BLOCK = /\/\*\*(?!\/)[\s\S]*?\S[\s\S]*?\*\//;
const PYTHON_QUOTE = /^[ \t]*[rRuUfFbB]{0,2}(?:"""|''')/;
const PYTHON_DEF = /^[ \t]*(?:async[ \t]+)?(?:def|class)\b/;
const SLASH_DOC_DECL = /^[ \t]*(?:(?:pub(?:\([^)]*\))?|public|internal|private|open|fileprivate|async|unsafe)[ \t]+)*(?:func|fn|type|struct)\b/;

const HINTS = Object.freeze({
  code: 'Add docstrings to public functions; the map uses them as intent.',
  docs: 'Write down what the code is for: a README section per module, or a spec-first workflow such as SpecKit.',
  tests: 'Add tests; the map uses them as proof that a box does what its docs claim.'
});

const byName = (a, b) => (a < b ? -1 : Number(a > b));

const GENERATED_FOLDER = /^(?:dist|build|out|vendor|coverage|target|third_party)$/i;

function isSourceFile(file) {
  if (file.split('/').slice(0, -1).some(part => GENERATED_FOLDER.test(part))) return false;
  return SOURCE_EXT.has(path.posix.extname(file).toLowerCase());
}

function isTestFile(file) {
  const name = path.posix.basename(file);
  if (TEST_FILENAME.test(name)) return true;
  if (!isSourceFile(file)) return false;
  const dir = path.posix.dirname(file);
  return dir !== '.' && dir.split('/').some(part => TEST_FOLDER.test(part));
}

function hasPythonDocstring(text) {
  const lines = text.split(/\r\n?|\n/);
  // Module docstring at top of file (after optional shebang, comments and blank lines).
  let i = 0;
  while (i < lines.length && (/^[ \t]*$/.test(lines[i]) || /^[ \t]*#/.test(lines[i]))) i++;
  if (i < lines.length && PYTHON_QUOTE.test(lines[i])) return true;
  // Docstring as first statement inside a def or class body.
  for (let line = 0; line < lines.length; line++) {
    if (!PYTHON_DEF.test(lines[line])) continue;
    let end = line;
    while (end < lines.length && !/:[ \t]*(?:#.*)?$/.test(lines[end]) && end - line < 10) end++;
    if (end >= lines.length || !/:[ \t]*(?:#.*)?$/.test(lines[end])) continue;
    let body = end + 1;
    while (body < lines.length && /^[ \t]*$/.test(lines[body])) body++;
    if (body < lines.length && PYTHON_QUOTE.test(lines[body])) return true;
  }
  return false;
}

function hasSlashDocComment(text) {
  const lines = text.split(/\r\n?|\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^[ \t]*\/\/\/?/.test(lines[i])) continue;
    let next = i + 1;
    while (next < lines.length && (/^[ \t]*\/\/\/?/.test(lines[next]) || /^[ \t]*#\[/.test(lines[next]))) next++;
    if (next < lines.length && SLASH_DOC_DECL.test(lines[next])) return true;
    i = next - 1;
  }
  return false;
}

function hasDocstring(file, text) {
  if (typeof text !== 'string' || !text) return false;
  const ext = path.posix.extname(file).toLowerCase();
  if (PYTHON_EXT.has(ext)) return hasPythonDocstring(text);
  if (JSDOC_EXT.has(ext)) return JSDOC_BLOCK.test(text);
  if (SLASH_DOC_EXT.has(ext)) return hasSlashDocComment(text);
  return false;
}

async function readHead(root, file, maxBytes = MAX_READ_BYTES) {
  try {
    const target = await localFile(root, file);
    if (!target) return null;
    const handle = await fs.open(target, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function readGitInfo(root) {
  try {
    await fs.stat(path.join(root, '.git'));
  } catch {
    return { isRepo: false, commits: 0 };
  }
  try {
    const out = await localGit(root, ['rev-list', '--count', 'HEAD']);
    const count = Number.parseInt(out.trim(), 10);
    return { isRepo: true, commits: Number.isFinite(count) ? count : 0 };
  } catch {
    return { isRepo: true, commits: 0 };
  }
}

function normalizeInventory(inventory) {
  const directories = inventory.directories instanceof Set ? inventory.directories : new Set(inventory.directories ?? []);
  const files = inventory.files instanceof Map ? [...inventory.files.keys()] : [...(inventory.files ?? [])];
  files.sort(byName);
  return { directories, files };
}

async function evaluateCodeLayer(root, sourceFiles) {
  const sample = sourceFiles.slice(0, MAX_SOURCE_FILES);
  const documented = [];
  for (const file of sample) {
    const text = await readHead(root, file, MAX_READ_BYTES);
    if (text && hasDocstring(file, text)) documented.push(file);
  }
  const total = sourceFiles.length;
  const ratio = sample.length > 0 ? documented.length / sample.length : 0;
  let status;
  let label = 'Code + docstrings';
  if (total === 0) {
    status = 'missing';
  } else if (ratio >= 0.5) {
    status = 'ok';
  } else {
    status = 'thin';
    if (ratio < 0.1) label = 'Code (no docstrings)';
  }
  return {
    id: 'code',
    label,
    status,
    evidence: {
      sourceFiles: total,
      documentedFiles: documented.length,
      ratio: Number(ratio.toFixed(4)),
      examples: (documented.length ? documented : sourceFiles).slice(0, MAX_EXAMPLES)
    },
    hint: HINTS.code
  };
}

async function evaluateDocsLayer(root, directories, allFiles, gitInfo) {
  // A root README.rst is documentation too; the other readers of documents expect Markdown, so only this layer adds it.
  const accepted = allFiles.filter(file => Boolean(docKind(file)) || /^readme\.rst$/i.test(file));
  accepted.sort((a, b) => docRank(a) - docRank(b) || byName(a, b));

  const intentFiles = [];
  for (const file of accepted) {
    if (/^readme\.(md|rst)$/i.test(file)) {
      const text = await readHead(root, file, MAX_READ_BYTES);
      const nonBlank = text ? text.split(/\r\n?|\n/).filter(line => line.trim().length > 0).length : 0;
      if (nonBlank < MIN_README_LINES) continue;
    }
    intentFiles.push(file);
  }

  const harness = detectHarnesses(directories, allFiles);
  const commits = Number.isFinite(gitInfo.commits) ? gitInfo.commits : 0;
  const isRepo = gitInfo.isRepo !== false;

  let status;
  if (intentFiles.length === 0) {
    status = 'missing';
  } else if (harness.length > 0 || (intentFiles.length >= 3 && commits >= 10)) {
    status = 'ok';
  } else {
    status = 'thin';
  }

  const evidence = {
    intentDocs: intentFiles.length,
    harness,
    commits,
    examples: intentFiles.slice(0, MAX_EXAMPLES),
    ...(!isRepo && { note: 'not a git repository' })
  };

  const readingOrder = accepted.slice(0, MAX_READING_ORDER).map(file => {
    const classified = classifyDoc(file);
    return {
      file,
      kind: classified?.kind ?? docKind(file),
      harness: classified?.harness ?? null
    };
  });

  return {
    layer: { id: 'docs', label: 'Docs + git', status, evidence, hint: HINTS.docs },
    readingOrder
  };
}

function evaluateTestsLayer(testFiles, sourceFiles) {
  const ratio = sourceFiles.length > 0 ? testFiles.length / sourceFiles.length : (testFiles.length > 0 ? 1 : 0);
  const status = testFiles.length === 0 ? 'missing' : ratio >= 0.2 ? 'ok' : 'thin';
  return {
    id: 'tests',
    label: 'Tests',
    status,
    evidence: {
      testFiles: testFiles.length,
      sourceFiles: sourceFiles.length,
      ratio: Number(ratio.toFixed(4)),
      examples: testFiles.slice(0, MAX_EXAMPLES)
    },
    hint: HINTS.tests
  };
}

async function readiness(root, options = {}) {
  const resolvedRoot = await fs.realpath(root);
  const rawInventory = options.inventory ?? await localInventory(resolvedRoot, () => true);
  const { directories, files } = normalizeInventory(rawInventory);
  const gitInfo = options.git ?? await readGitInfo(resolvedRoot);

  const testFiles = [];
  const sourceFiles = [];
  for (const file of files) {
    if (isTestFile(file)) testFiles.push(file);
    else if (isSourceFile(file)) sourceFiles.push(file);
  }

  const codeLayer = await evaluateCodeLayer(resolvedRoot, sourceFiles);
  const { layer: docsLayer, readingOrder } = await evaluateDocsLayer(resolvedRoot, directories, files, gitInfo);
  const testsLayer = evaluateTestsLayer(testFiles, sourceFiles);
  const layers = [codeLayer, docsLayer, testsLayer];

  let outcome = 'partial';
  if (layers.every(layer => layer.status === 'ok')) outcome = 'good';
  else if (docsLayer.status === 'missing' || testsLayer.status === 'missing') outcome = 'poor';

  return {
    version: READINESS_VERSION,
    layers,
    outcome,
    readingOrder
  };
}

module.exports = { readiness, hasDocstring, isTestFile, isSourceFile, READINESS_VERSION };
