'use strict';

const { localGit } = require('./architecture-history.cjs');
const { changedFilesFromNameStatus } = require('./model-diff.cjs');

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]*$/i;
const DOC_PATH = /(?:^|\/)docs?\/|\.(?:md|mdx)$/i;
const CHANGELOG = /^changelog/i;
const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|vue|svelte)$/i;
const LIMIT = { maxBuffer: 16 * 1024 * 1024 };
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--text'];

// Doc and test files are the only files a forecast may read. CHANGELOG files are neither.
function fileClass(file) {
  const name = file.slice(file.lastIndexOf('/') + 1);
  if (CHANGELOG.test(name)) return 'other';
  if (TEST_PATH.test(file)) return 'test';
  if (DOC_PATH.test(file)) return 'doc';
  return CODE_PATH.test(file) ? 'code' : 'other';
}

function addedLines(patch) {
  const lines = [];
  let line = 0;
  for (const text of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) line = Number(hunk[1]);
    else if (line && text.startsWith('+') && !text.startsWith('+++')) lines.push({ line: line++, text: text.slice(1) });
  }
  return lines;
}

const JS_IMPORTS = [/\bimport\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g, /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g];

function parseImports(file, content) {
  const found = [];
  if (/\.py$/i.test(file)) {
    for (const line of content.split('\n')) {
      const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(line);
      if (from) { found.push([from.index, from[1]]); continue; }
      const plain = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(line);
      if (plain) for (const name of plain[1].split(',')) found.push([0, name.trim()]);
    }
    return [...new Set(found.map(([, name]) => name))];
  }
  if (!/\.[cm]?[jt]sx?$/i.test(file)) return [];
  const seen = [];
  for (const pattern of JS_IMPORTS) {
    for (const match of content.matchAll(pattern)) seen.push([match.index, match[1]]);
  }
  return [...new Set(seen.sort((a, b) => a[0] - b[0]).map(([, name]) => name))];
}

async function forecastInput(root, { base, head }) {
  const listing = await localGit(root, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', base, head], LIMIT);
  const changes = changedFilesFromNameStatus(listing).filter(file => ['doc', 'test'].includes(fileClass(file.path)));
  const docs = [];
  const tests = [];
  for (const file of changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const deleted = file.status === 'D';
    const patch = deleted ? '' : await localGit(root, ['diff', '-U0', ...DIFF_FLAGS, base, head, '--', file.path], LIMIT);
    const entry = { path: file.path, status: file.status, added: addedLines(patch) };
    if (fileClass(file.path) === 'doc') docs.push(entry);
    else {
      const content = deleted ? '' : await localGit(root, ['show', `${head}:${file.path}`], LIMIT);
      tests.push({ ...entry, imports: parseImports(file.path, content) });
    }
  }
  return { base, head, docs, tests, ...(docs.length || tests.length ? {} : { reason: 'no docs or tests changed' }) };
}

module.exports = { fileClass, forecastInput, parseImports };
