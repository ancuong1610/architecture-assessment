const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { changedLines, historyRefs, historyCommits, historyFrame } = require('../src/architecture-history.cjs');

function runGit(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-history-test-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const git = (...args) => runGit(root, ...args);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Architecture Test');
  git('config', 'user.email', 'architecture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const commit = subject => {
    git('add', '-A');
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  return { root, git, write, commit };
}

test('enumerates local and remote branches and compares a commit with its first parent and branch base', async t => {
  const { root, git, write, commit } = fixture(t);
  write('api/start.ts', 'export function start() { return 1; }\n');
  write('legacy/end.ts', 'export function oldEnd() {}\n');
  write('legacy/stays.ts', 'export function stays() {}\n');
  const initial = commit('Initial commit');
  git('switch', '-qc', 'feature');
  write('api/start.ts', 'import { finish } from "../service/finish";\nexport function start() { return finish(); }\n');
  write('service/finish.ts', 'export function finish() { return 2; }\n');
  const featureFirst = commit('Connect API to service');
  git('rm', '-q', 'legacy/end.ts');
  write('api/start.ts', 'import { finish } from "../service/finish";\nexport function start() { return finish() * 2; }\n');
  const featureHead = commit('Remove legacy endpoint');
  const cancellation = new Error('Comparison changed');
  await assert.rejects(changedLines(root, '', featureHead, featureFirst, ['api/start.ts'], {
    signal: AbortSignal.abort(cancellation)
  }), error => error === cancellation);
  git('switch', '-q', 'main');
  write('main/only.ts', 'export function mainOnly() {}\n');
  const mainHead = commit('Advance main separately');
  git('update-ref', 'refs/remotes/origin/main', mainHead);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  write('api/start.ts', 'export function dirtyOverride() {}\n');
  write('untracked.ts', 'export function untracked() {}\n');

  const refs = await historyRefs(root);
  assert.equal(refs.defaultRef, 'refs/heads/main');
  assert.deepEqual(refs.refs, [
    { ref: 'refs/heads/feature', label: 'feature', head: featureHead, current: false },
    { ref: 'refs/heads/main', label: 'main', head: mainHead, current: true },
    { ref: 'refs/remotes/origin/main', label: 'origin/main', head: mainHead, current: false }
  ]);
  const timeline = await historyCommits(root, 'refs/heads/feature');
  assert.deepEqual(timeline.refs, [refs.refs[0]]);
  assert.equal(timeline.limit, 100);
  assert.equal(timeline.truncated, false);
  assert.equal(timeline.branchBase, initial);
  assert.equal(timeline.branchBaseStatus, 'available');
  assert.deepEqual(timeline.commits.map(({ sha, parents, subject }) => [sha, parents, subject]), [
    [featureHead, [featureFirst], 'Remove legacy endpoint'],
    [featureFirst, [initial], 'Connect API to service'],
    [initial, [], 'Initial commit']
  ]);
  assert.equal((await historyCommits(root, 'refs/heads/main')).branchBaseStatus, 'default-branch');
  await assert.rejects(historyCommits(root, 'refs/heads/feature^'), /available Git references/);
  await assert.rejects(historyFrame(root, 'HEAD'), /full Git commit ID/);
  await assert.rejects(historyFrame(root, featureHead, null), /full Git commit ID/);

  const first = await historyFrame(root, featureHead);
  assert.equal(first.revision, featureHead);
  assert.equal(first.history.base, featureFirst);
  assert.equal(first.history.comparison, 'first-parent');
  assert.deepEqual(first.changes.files.map(({ file, status }) => [file, status]),
    [['api/start.ts', 'M'], ['legacy/end.ts', 'D']]);
  const removed = first.changes.files.find(change => change.status === 'D').symbols[0];
  assert.deepEqual([removed.label, removed.side, removed.status], ['oldEnd', 'baseline', 'removed']);
  assert.deepEqual(first.changes.files.find(change => change.status === 'D').nodes, ['component:legacy']);
  assert.ok(first.history.impactedNodeIds.includes('component:api'));
  assert.ok(first.nodes.some(node => node.label === 'finish'));
  assert.ok(!first.nodes.some(node => ['mainOnly', 'dirtyOverride', 'untracked', 'oldEnd'].includes(node.label)));

  const aggregate = await historyFrame(root, featureHead, timeline.branchBase);
  assert.equal(aggregate.history.comparison, 'branch');
  assert.equal(aggregate.changes.commit, initial);
  assert.ok(aggregate.changes.files.some(change => change.file === 'service/finish.ts' && change.status === 'A'));
  assert.ok(aggregate.review.dependencyChanges.some(edge =>
    edge.sourceLabel === 'api' && edge.targetLabel === 'service' && edge.evidenceSide === 'commit'));

  const empty = await historyFrame(root, initial);
  assert.equal(empty.history.base, null);
  assert.equal(empty.history.comparison, 'root');
  assert.ok(empty.changes.files.every(change => change.status === 'A'));
  assert.equal(empty.review.topologyCompared, true);
  assert.doesNotThrow(() => JSON.stringify(aggregate));
  const same = await historyFrame(root, mainHead, mainHead);
  assert.deepEqual(same.changes.files, []);
  assert.doesNotThrow(() => JSON.stringify(same));
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git('rev-parse', 'HEAD'), mainHead);
  assert.match(fs.readFileSync(path.join(root, 'api/start.ts'), 'utf8'), /dirtyOverride/);
  assert.match(fs.readFileSync(path.join(root, 'untracked.ts'), 'utf8'), /untracked/);
});

test('matches committed source hunks to body-only JS and Python edits in a scoped workspace', async t => {
  const { root, write, commit } = fixture(t);
  const js = 'sub/src/quote ü\t.js';
  const py = 'sub/service/worker.py';
  const source = value => [
    'export function edited() {',
    '  return ' + value,
    '}',
    'export function neighbor() {',
    '  return 10',
    '}',
    ''
  ].join('\n');
  const worker = value => [
    'def before():',
    '    return 1',
    '',
    'def modified():',
    '    item = ' + value,
    '    return str(item)',
    ''
  ].join('\n');
  write(js, source(1));
  write(py, worker(1));
  write('outside.ts', 'export function outside() {}\n');
  const base = commit('Add sources');
  write(js, source(2));
  write(py, worker(2));
  write('outside.ts', 'export function newOutside() {}\n');
  const head = commit('Edit function bodies');
  write('sub/.gitattributes', '* -diff\n');
  write(js, source(50));
  const frame = await historyFrame(path.join(root, 'sub'), head);
  assert.equal(frame.history.base, base);
  assert.equal(frame.project, 'sub');
  assert.deepEqual(frame.changes.files.map(change => change.file).sort(), ['service/worker.py', 'src/quote ü\t.js']);
  assert.equal(frame.review.coverage.inventory, 2);
  assert.deepEqual(frame.changes.files.find(change => change.file.endsWith('.js')).symbols.map(({ label, status }) => [label, status]),
    [['edited', 'modified']]);
  assert.deepEqual(frame.changes.files.find(change => change.file.endsWith('.py')).symbols.map(({ label, status }) => [label, status]),
    [['modified', 'modified']]);
  assert.equal(frame.nodes.some(node => node.label === 'newOutside'), false);
});

test('includes merged ancestry and compares a merge against each of its parents', async t => {
  const { root, git, write, commit } = fixture(t);
  write('base.ts', 'export function initial() {}\n');
  const initial = commit('Start');
  git('switch', '-qc', 'feature');
  write('feature/feature.ts', 'export function useFeature() {}\n');
  const feature = commit('Feature');
  git('switch', '-q', 'main');
  write('main/main.ts', 'export function mainOnly() {}\n');
  const main = commit('Main');
  git('merge', '-q', '--no-ff', '--no-edit', 'feature');
  const merge = git('rev-parse', 'HEAD');
  const timeline = await historyCommits(root, 'refs/heads/main');
  assert.deepEqual(timeline.commits[0].parents, [main, feature]);
  assert.deepEqual(new Set(timeline.commits.map(entry => entry.sha)), new Set([merge, main, feature, initial]));
  assert.equal(timeline.commits.at(-1).sha, initial);
  assert.deepEqual(timeline.refs, [
    { ref: 'refs/heads/feature', label: 'feature', head: feature, current: false },
    { ref: 'refs/heads/main', label: 'main', head: merge, current: true }
  ]);
  const integrated = await historyCommits(root, 'refs/heads/feature');
  assert.equal(integrated.branchBase, feature);
  assert.equal(integrated.branchBaseStatus, 'integrated');
  const frame = await historyFrame(root, merge);
  assert.equal(frame.history.base, main);
  assert.equal(frame.history.parentIndex, 1);
  assert.deepEqual(frame.changes.files.map(change => change.file), ['feature/feature.ts']);
  const explicitFirst = await historyFrame(root, merge, main, 'parent');
  assert.deepEqual(explicitFirst.history, frame.history);
  const second = await historyFrame(root, merge, feature, 'parent');
  assert.equal(second.history.base, feature);
  assert.equal(second.history.comparison, 'merge-parent');
  assert.equal(second.history.parentIndex, 2);
  assert.deepEqual(second.changes.files.map(change => change.file), ['main/main.ts']);
  assert.equal((await historyFrame(root, merge, feature)).history.comparison, 'branch');
  await assert.rejects(historyFrame(root, merge, initial, 'parent'), /Select a parent/);

  const clone = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-history-shallow-')));
  t.after(() => fs.rmSync(clone, { force: true, recursive: true }));
  git('clone', '-q', '--depth=1', pathToFileURL(root).href, clone);
  const shallowTimeline = await historyCommits(clone, 'refs/heads/main');
  assert.deepEqual(shallowTimeline.commits[0].parents, [main, feature]);
  const shallow = await historyFrame(clone, merge);
  assert.equal(shallow.history.base, main);
  assert.equal(shallow.history.comparison, 'unavailable');
  assert.equal(shallow.review.topologyCompared, false);
  assert.deepEqual(shallow.changes.files, []);
  assert.ok(shallow.nodes.some(node => node.label === 'useFeature'));
  const shallowSecond = await historyFrame(clone, merge, feature, 'parent');
  assert.equal(shallowSecond.history.base, feature);
  assert.equal(shallowSecond.history.parentIndex, 2);
  assert.equal(shallowSecond.history.comparison, 'unavailable');
  assert.equal(shallowSecond.review.topologyCompared, false);

  const deeper = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-history-shallow-')));
  t.after(() => fs.rmSync(deeper, { force: true, recursive: true }));
  git('clone', '-q', '--depth=2', pathToFileURL(root).href, deeper);
  const deeperTimeline = await historyCommits(deeper, 'refs/heads/main');
  assert.equal(deeperTimeline.truncated, false);
  assert.equal(deeperTimeline.commits.length, 3);
  for (const sha of [main, feature]) {
    assert.deepEqual(deeperTimeline.commits.find(entry => entry.sha === sha).parents, [initial]);
  }

  git('replace', merge, initial);
  write('.git/info/grafts', main + '\n');
  const original = await historyCommits(root, 'refs/heads/main');
  assert.deepEqual(original.commits, timeline.commits);
});

test('loads a bounded ancestry prefix and includes only the refs at visible tips', async t => {
  const { root, git } = fixture(t);
  const stream = [];
  for (let index = 1; index <= 502; index++) {
    const message = 'Commit ' + index;
    stream.push('commit refs/heads/main', 'mark :' + index,
      'committer Architecture Test <architecture@example.invalid> ' + (1700000000 + index) + ' +0000',
      'data ' + Buffer.byteLength(message), message);
    if (index > 1) stream.push('from :' + (index - 1));
    stream.push('');
  }
  execFileSync('git', ['-C', root, 'fast-import', '--quiet'], { input: stream.join('\n') });
  const olderTip = git('rev-parse', 'HEAD~100');
  git('update-ref', 'refs/heads/older', olderTip);

  const initial = await historyCommits(root, 'refs/heads/main', { limit: 10 });
  assert.equal(initial.limit, 100);
  assert.equal(initial.commits.length, 100);
  assert.equal(initial.truncated, true);
  assert.deepEqual(initial.refs.map(item => item.label), ['main']);
  assert.deepEqual(initial.commits.at(-1).parents, [olderTip]);

  const next = await historyCommits(root, 'refs/heads/main', { limit: 200 });
  assert.equal(next.limit, 200);
  assert.equal(next.commits.length, 200);
  assert.equal(next.truncated, true);
  assert.deepEqual(next.commits.slice(0, initial.limit), initial.commits);
  assert.equal(next.commits[100].sha, olderTip);
  assert.deepEqual(next.refs.map(item => item.label), ['main', 'older']);

  const capped = await historyCommits(root, 'refs/heads/main', { limit: 1000 });
  assert.equal(capped.limit, 500);
  assert.equal(capped.commits.length, 500);
  assert.equal(capped.truncated, true);
});

test('does not infer architecture deltas when one committed snapshot has incomplete source analysis', async t => {
  const { root, write, commit } = fixture(t);
  write('src/app.ts', 'export function broken( {\n');
  commit('Broken source');
  write('src/app.ts', 'export function repaired() {}\n');
  const head = commit('Repair syntax');
  const frame = await historyFrame(root, head);
  assert.equal(frame.review.topologyCompared, false);
  assert.equal(frame.changes.files[0].file, 'src/app.ts');
  assert.deepEqual(frame.changes.files[0].symbols, []);
  assert.match(frame.review.topologyNotice, /incomplete/);
});
