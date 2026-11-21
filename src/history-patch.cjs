const fs = require('node:fs/promises');
const path = require('node:path');
const { devNull } = require('node:os');
const { git, localPath } = require('./snapshot.cjs');

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_BLOB_BYTES = 512 * 1024;
const MAX_PATCH_BYTES = 256 * 1024;
const MAX_PREVIEW_BYTES = 32 * 1024;
const MAX_PREVIEW_LINES = 160;

function declarationRange(graph, file, symbolId) {
  const node = graph?.nodes?.find(candidate => candidate.id === symbolId && candidate.file === file);
  const start = node?.startLine ?? node?.line;
  const end = node?.endLine ?? node?.line;
  if (Number.isInteger(start) && start > 0 && Number.isInteger(end) && end >= start) return [start, end];
}

function includesLine(range, line) {
  return range && line >= range[0] && line <= range[1];
}

async function inspectBlob(runGit, commit, file) {
  if (commit === null) return 'absent';
  const entries = await runGit(['ls-tree', '-zl', '--full-tree', commit, '--', file]);
  if (!entries) return 'absent';
  const match = /^(\d+) (\w+) ([a-f0-9]+) +(\d+|-)\t/.exec(entries);
  if (!match || entries.slice(match[0].length) !== file + '\0') return 'unsupported';
  const [, mode, type, oid, size] = match;
  if (type === 'tree') return 'absent';
  if (type !== 'blob' || !/^100(?:644|755)$/.test(mode) || !OBJECT_ID.test(oid)) return 'unsupported';
  if (Number(size) > MAX_BLOB_BYTES) return 'large';
  const bytes = await runGit(['cat-file', 'blob', oid], { encoding: 'buffer', maxBuffer: MAX_BLOB_BYTES + 1 });
  if (bytes.includes(0)) return 'binary';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return 'binary';
  }
  return 'text';
}

function parsePatch(patch, scope) {
  const hunks = [];
  let lines;
  let omitted = false;
  let oldLine;
  let newLine;
  let oldRemaining = 0;
  let newRemaining = 0;
  let lastVisible;

  function finishGroup() {
    if (lines?.some(line => line.kind !== 'context')) hunks.push({ lines });
    lines = [];
  }

  for (const entry of patch.split('\n')) {
    if (entry === '\\ No newline at end of file') {
      if (lastVisible) lastVisible.noNewline = true;
      continue;
    }
    lastVisible = undefined;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(entry);
    if (header) {
      finishGroup();
      oldLine = Number(header[1]);
      oldRemaining = Number(header[2] ?? 1);
      newLine = Number(header[3]);
      newRemaining = Number(header[4] ?? 1);
      continue;
    }
    if ((!oldRemaining && !newRemaining) || entry.startsWith('\\')) continue;
    const marker = entry[0];
    const line = { kind: 'context', text: entry.slice(1) };
    if (marker === '-') line.kind = 'before';
    else if (marker === '+') line.kind = 'after';
    else if (marker !== ' ') throw new Error('Invalid Git patch line.');
    if (line.kind !== 'after') {
      line.oldLine = oldLine++;
      oldRemaining--;
    }
    if (line.kind !== 'before') {
      line.newLine = newLine++;
      newRemaining--;
    }
    if (!scope || includesLine(scope.before, line.oldLine) || includesLine(scope.after, line.newLine)) {
      lines.push(line);
      lastVisible = line;
    }
    else {
      if (line.kind !== 'context') omitted = true;
      finishGroup();
    }
  }
  finishGroup();
  return { hunks, omitted };
}

function limitHunks(hunks) {
  const lines = hunks.flatMap(hunk => hunk.lines);
  const selected = new Set();
  let byteCount = 0;
  const changed = lines.filter(line => line.kind !== 'context');
  const priority = [changed.find(line => line.kind === 'after'), changed.find(line => line.kind === 'before'), ...changed,
    ...lines.filter(line => line.kind === 'context')];
  for (const line of priority) {
    if (selected.size === MAX_PREVIEW_LINES) break;
    if (!line || selected.has(line)) continue;
    const bytes = Buffer.byteLength(line.text);
    if (byteCount + bytes > MAX_PREVIEW_BYTES) continue;
    selected.add(line);
    byteCount += bytes;
  }
  return { hunks: hunks.map(hunk => ({ lines: hunk.lines.filter(line => selected.has(line)) }))
    .filter(hunk => hunk.lines.some(line => line.kind !== 'context')), truncated: selected.size !== lines.length };
}

async function buildHistoryPatch(directory, frame, file, symbolId) {
  const change = localPath(file) && frame?.changes?.files?.find(candidate => candidate.file === file);
  if (!change) throw new Error('Select a changed file in the current history comparison.');
  const selection = symbolId === undefined ? undefined : change.symbols?.find(candidate => candidate.id === symbolId);
  if (symbolId !== undefined && !selection) throw new Error('Select a changed declaration in this file.');
  const result = { file, hunks: [], truncated: false };
  if (selection) {
    const { id, label, side } = selection;
    result.symbol = { id, label, side };
  }
  const scope = selection ? {
    before: declarationRange(frame.baseline, file, symbolId),
    after: declarationRange(frame, file, symbolId)
  } : undefined;
  if (scope && !scope.before && !scope.after) {
    return { ...result, message: 'Declaration line ranges are unavailable for this comparison.' };
  }
  const { head, base, comparison } = frame.history ?? {};
  if (!OBJECT_ID.test(head ?? '') || (base === null ? comparison !== 'root' : !OBJECT_ID.test(base ?? '')) ||
      comparison === 'unavailable') {
    return { ...result, message: 'The selected Git comparison is unavailable locally.' };
  }

  const env = { ...process.env, GIT_GRAFT_FILE: devNull, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_ATTR_SOURCE: head, GIT_DIFF_OPTS: '--unified=3', LC_ALL: 'C' };
  const run = (root, args, options) => git(root, args, { env, ...options });
  try {
    const root = await fs.realpath(directory);
    const top = (await run(root, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
    const prefix = path.relative(top, root).split(path.sep).join('/');
    if (prefix && !localPath(prefix)) return { ...result, message: 'The Git workspace path is unavailable.' };
    const fullPath = prefix ? prefix + '/' + file : file;
    const runGit = (args, options) => run(top, args, options);
    const [before, after] = await Promise.all([inspectBlob(runGit, base, fullPath), inspectBlob(runGit, head, fullPath)]);
    if ([before, after].includes('unsupported')) {
      return { ...result, message: 'Text previews are available for regular committed files.' };
    }
    if ([before, after].includes('large')) {
      return { ...result, truncated: true, message: 'The committed file exceeds the patch preview size limit.' };
    }
    if ([before, after].includes('binary')) {
      return { ...result, message: 'The committed file contains binary or non-UTF-8 content.' };
    }

    const revisions = base === null ? ['diff-tree', '-r', '--root', '--no-commit-id', head] : ['diff', base, head];
    // A path can be a file on one side and a directory on the other. The
    // opposite change type belongs to the directory's children.
    const filter = before === 'absent' ? ['--diff-filter=A'] : after === 'absent' ? ['--diff-filter=D'] : [];
    const patch = await runGit(['-c', 'diff.suppressBlankEmpty=false', ...revisions, '-p', '--no-renames', '--no-ext-diff',
      '--no-textconv', '--no-relative', '--no-color', '--ignore-submodules=none', '--unified=3', '--inter-hunk-context=0',
      '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ', ...filter, '--', fullPath],
    { maxBuffer: MAX_PATCH_BYTES });
    if (/^Binary files /m.test(patch)) return { ...result, message: 'Git attributes mark this file as binary.' };
    const parsed = parsePatch(patch, scope);
    const bounded = limitHunks(parsed.hunks);
    const messages = [];
    if (bounded.truncated) messages.push('The preview reached its display limit.');
    if (!parsed.hunks.length) {
      messages.push(scope ? 'No text changes intersect the available declaration ranges.' :
        'The committed change has no text lines to display.');
    } else if (parsed.omitted || (selection?.status === 'modified' && (!scope.before || !scope.after))) {
      messages.push('Changes outside the available declaration ranges were omitted.');
    }
    return { ...result, ...bounded, ...(messages.length ? { message: messages.join(' ') } : {}) };
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { ...result, truncated: true, message: 'The Git patch exceeds the preview size limit.' };
    }
    return { ...result, message: 'The committed patch could not be read locally.' };
  }
}

module.exports = { buildHistoryPatch };
