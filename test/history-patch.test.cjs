const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { historyFrame } = require('../src/architecture-history.cjs');
const { buildHistoryPatch } = require('../src/history-patch.cjs');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-patch-test-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'History Test');
  git('config', 'user.email', 'history@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const write = (file, contents) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };
  const commit = subject => {
    git('add', '-A');
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  return { root, git, write, commit };
}

test('keeps changed lines ahead of oversized context and preserves the missing newline', async t => {
  const { root, write, commit } = fixture(t);
  const context = '// ' + 'x'.repeat(34 * 1024) + '\n';
  write('source.ts', context + 'export const value = 1;');
  commit('Initial');
  write('source.ts', context + 'export const value = 2;\n');
  const head = commit('Change value and newline');
  const frame = await historyFrame(root, head);
  const preview = await buildHistoryPatch(root, frame, 'source.ts');
  assert.equal(preview.truncated, true);
  assert.deepEqual(preview.hunks.flatMap(hunk => hunk.lines), [
    { kind: 'before', oldLine: 2, text: 'export const value = 1;', noNewline: true },
    { kind: 'after', newLine: 2, text: 'export const value = 2;' }
  ]);
});

test('shows exact committed text and old/new lines for the selected comparison and changed declaration', async t => {
  const { root, git, write, commit } = fixture(t);
  const file = 'symbols ü\t.ts';
  const source = (first, second, prefix = '') => prefix + [
    'export function first() {',
    '  return ' + first,
    '}',
    'export function second() {',
    '  return ' + second,
    '}',
    ''
  ].join('\n');
  write('scope/' + file, source(1, 8));
  const base = commit('Initial');
  write('scope/' + file, source(2, 8));
  const parent = commit('First edit');
  write('scope/' + file, source(3, 9, '// prefix\n'));
  const head = commit('Second edit');
  git('replace', base, parent);
  write('scope/' + file, source(100, 200));
  const scope = path.join(root, 'scope');
  const frame = await historyFrame(scope, head, base);

  const expanded = await buildHistoryPatch(scope, frame, file);
  const allLines = expanded.hunks.flatMap(hunk => hunk.lines);
  assert.equal(expanded.truncated, false);
  assert.deepEqual(allLines.filter(line => line.text.startsWith('  return')), [
    { kind: 'before', oldLine: 2, text: '  return 1' },
    { kind: 'after', newLine: 3, text: '  return 3' },
    { kind: 'before', oldLine: 5, text: '  return 8' },
    { kind: 'after', newLine: 6, text: '  return 9' }
  ]);
  assert.ok(allLines.some(line => line.kind === 'context' && line.oldLine === 3 && line.newLine === 4));
  assert.ok(!allLines.some(line => line.text.includes('100') || line.text.includes('200')));

  const changed = frame.changes.files[0].symbols.find(symbol => symbol.label === 'first');
  const preview = await buildHistoryPatch(scope, frame, file, changed.id);
  assert.deepEqual(preview.symbol, { id: changed.id, label: 'first', side: 'head' });
  assert.deepEqual(preview.hunks.flatMap(hunk => hunk.lines).filter(line => line.kind !== 'context'), [
    { kind: 'before', oldLine: 2, text: '  return 1' },
    { kind: 'after', newLine: 3, text: '  return 3' }
  ]);
  assert.match(preview.message, /outside.+omitted/);
  await assert.rejects(buildHistoryPatch(scope, frame, 'not-present.ts'), /changed file/);
  await assert.rejects(buildHistoryPatch(scope, frame, file, 'not-present'), /changed declaration/);
});

test('supports root, removed declarations, directory-to-file transitions, and unchanged line endings', async t => {
  const { root, write, commit } = fixture(t);
  write('old.ts', 'export function removed() {}');
  write('mixed/child.txt', 'child\n');
  const base = commit('Initial');
  const rootFrame = await historyFrame(root, base);
  assert.deepEqual((await buildHistoryPatch(root, rootFrame, 'old.ts')).hunks, [
    { lines: [{ kind: 'after', newLine: 1, text: 'export function removed() {}', noNewline: true }] }
  ]);
  fs.unlinkSync(path.join(root, 'old.ts'));
  fs.rmSync(path.join(root, 'mixed'), { recursive: true });
  write('mixed', 'parent\r\n');
  const head = commit('Remove and replace');
  const frame = await historyFrame(root, head);
  const removed = frame.changes.files.find(change => change.file === 'old.ts').symbols[0];
  const preview = await buildHistoryPatch(root, frame, 'old.ts', removed.id);
  assert.equal(preview.symbol.side, 'baseline');
  assert.deepEqual(preview.hunks, [{ lines: [{ kind: 'before', oldLine: 1, text: 'export function removed() {}', noNewline: true }] }]);
  assert.deepEqual((await buildHistoryPatch(root, frame, 'mixed')).hunks, [
    { lines: [{ kind: 'after', newLine: 1, text: 'parent\r' }] }
  ]);
});

test('bounds preview output and skips binary data and configured converters', async t => {
  const { root, git, write, commit } = fixture(t);
  write('.gitattributes', 'converted.txt diff=custom\nforced-binary.txt -diff\n');
  write('converted.txt', 'previous\n');
  write('forced-binary.txt', 'previous\n');
  const base = commit('Initial');
  write('converted.txt', 'current\n');
  write('forced-binary.txt', 'current\n');
  write('data.bin', Buffer.from([0, 1, 2]));
  write('large.txt', 'text\n'.repeat(200));
  write('long-line.txt', 'shown\n' + 'x'.repeat(33 * 1024) + '\n');
  write('large-patch.txt', 'x'.repeat(300 * 1024) + '\n');
  write('oversize.txt', 'x'.repeat(512 * 1024 + 1));
  const head = commit('Changed');
  git('config', 'diff.custom.textconv', 'exit 3');
  git('config', 'diff.custom.command', 'exit 4');
  const frame = await historyFrame(root, head, base);
  assert.deepEqual((await buildHistoryPatch(root, frame, 'converted.txt')).hunks[0].lines.map(line => line.text),
    ['previous', 'current']);
  assert.match((await buildHistoryPatch(root, frame, 'forced-binary.txt')).message, /binary/i);
  assert.match((await buildHistoryPatch(root, frame, 'data.bin')).message, /binary/i);
  const large = await buildHistoryPatch(root, frame, 'large.txt');
  assert.equal(large.truncated, true);
  assert.equal(large.hunks.flatMap(hunk => hunk.lines).length, 160);
  const longLine = await buildHistoryPatch(root, frame, 'long-line.txt');
  assert.equal(longLine.truncated, true);
  assert.deepEqual(longLine.hunks, [{ lines: [{ kind: 'after', newLine: 1, text: 'shown' }] }]);
  const largePatch = await buildHistoryPatch(root, frame, 'large-patch.txt');
  assert.equal(largePatch.truncated, true);
  assert.match(largePatch.message, /patch exceeds/);
  const oversize = await buildHistoryPatch(root, frame, 'oversize.txt');
  assert.equal(oversize.truncated, true);
  assert.deepEqual(oversize.hunks, []);
});
