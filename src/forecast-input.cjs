'use strict';

const { localGit } = require('./architecture-history.cjs');
const { changedFilesFromNameStatus } = require('./model-diff.cjs');

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]*$/i;
const DOC_FILE = /\.(?:md|mdx|rst|txt|adoc)$/i;
const CHANGELOG = /^changelog/i;
const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|vue|svelte)$/i;
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_ADDED = 400;
const SHOWABLE = /\.(?:[cm]?[jt]sx?|py)$/i;
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];

// Doc and test files are the only files a forecast may read. CHANGELOG files are neither.
function fileClass(file) {
  const name = file.slice(file.lastIndexOf('/') + 1);
  if (CHANGELOG.test(name)) return 'other';
  if (TEST_PATH.test(file)) return 'test';
  if (CODE_PATH.test(file)) return 'code';
  return DOC_FILE.test(file) ? 'doc' : 'other';
}

function addedLines(patch) {
  const lines = [];
  let line = 0;
  let inHunk = false;
  for (const text of patch.split('\n')) {
    if (text.startsWith('diff --git ')) { inHunk = false; line = 0; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { line = Number(hunk[1]); inHunk = true; }
    else if (inHunk && text.startsWith('+')) lines.push({ line: line++, text: text.slice(1) });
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

async function resolveRef(root, ref, signal) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new Error(`Invalid git ref: ${String(ref)}`);
  return (await localGit(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { signal })).trim();
}

const tooLarge = error => error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(error?.message ?? '');

// fileBuffer bounds the output of each per-file git call; a file beyond it is skipped, not fatal.
// Paths are relative to root, which may be a subfolder of the repository (--relative, and ./ for git show).
async function forecastInput(root, { base: baseRef, head: headRef, fileBuffer = MAX_BUFFER, signal }) {
  signal?.throwIfAborted();
  const [base, head] = await Promise.all([resolveRef(root, baseRef, signal), resolveRef(root, headRef, signal)]);
  const limit = { maxBuffer: fileBuffer, signal };
  const listing = await localGit(root, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--relative', base, head, '--'],
    { maxBuffer: MAX_BUFFER, signal });
  const changes = changedFilesFromNameStatus(listing).filter(file => ['doc', 'test'].includes(fileClass(file.path)));
  const docs = [];
  const tests = [];
  const skipped = [];
  for (const file of changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const deleted = file.status === 'D';
    try {
      const patch = deleted ? '' : await localGit(root, ['diff', '-U0', ...DIFF_FLAGS, '--relative', base, head, '--', file.path], limit);
      const all = addedLines(patch);
      const entry = { path: file.path, status: file.status, added: all.slice(0, MAX_ADDED), ...(all.length > MAX_ADDED ? { truncated: true } : {}) };
      if (fileClass(file.path) === 'doc') docs.push(entry);
      else {
        const content = deleted || !SHOWABLE.test(file.path) ? '' : await localGit(root, ['show', `${head}:./${file.path}`], limit);
        tests.push({ ...entry, imports: parseImports(file.path, content) });
      }
    } catch (error) {
      if (!tooLarge(error)) throw error;
      skipped.push({ path: file.path, reason: 'file too large (output exceeded the buffer limit)' });
    }
  }
  return { base, head, docs, tests, ...(skipped.length ? { skipped } : {}),
    ...(docs.length || tests.length || skipped.length ? {} : { reason: 'no docs or tests changed' }) };
}

module.exports = { fileClass, forecastInput, parseImports };
