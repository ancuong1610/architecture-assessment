const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assessment-turn-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  write('app.ts', "import { value } from './dependency';\nexport function app() { return value(); }\n");
  write('dependency.ts', 'export function value() { return 1; }\n');
  write('notes.md', '# Design\n\nThe replacement dependency is available.\n');
  fs.mkdirSync(file('.architecture-assessment'));
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [{
    id: 'replacement', doc: 'notes.md', quote: 'The replacement dependency is available.',
    kind: 'structural', predicate: { op: 'exists', args: ['replacement.ts'] }
  }] }));
  git('add', '.');
  git('commit', '-qm', 'fixture');
  return { root, file, write, git };
}

test('v2.2d turn capture disables shorthand with a truncated inventory', async t => {
  const { root, file, write } = fixture(t);
  fs.mkdirSync(file('alpha'));
  write('alpha/app.py', '');
  const claim = { id: 'app', kind: 'structural', predicate: { op: 'exists', args: ['app.py'] } };
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [claim] }));
  // The retained prefix cannot establish that no other app.py occurs beyond the cutoff.
  const inventory = ['alpha/app.py'];
  Object.defineProperty(inventory, 'evidenceInventory', { value: { paths: [...inventory], truncated: true, git: true } });
  const source = require('../src/analyze.cjs');
  const mock = t.mock.method(source, 'repositoryFiles', async () => inventory);
  const turnsPath = require.resolve('../src/turns.cjs');
  const { readIntent, beginTurn, endTurn } = require(turnsPath);
  t.after(() => { mock.mock.restore(); delete require.cache[turnsPath]; });

  const graph = await require('../src/snapshot.cjs').snapshot(root, { loadFocus: false });
  const live = await readIntent(root, graph);
  assert.equal(live.statuses[0].value, 'not built');
  await beginTurn(root, 'truncated', 0);
  const turn = await endTurn(root, 'truncated', 0);
  assert.deepEqual(turn.intent.statuses, live.statuses);
});

test('turn captures edits, additions, renames, removals, import changes and the intent delta', async t => {
  const { root, file, write, git } = fixture(t);
  const { beginTurn, endTurn, recordTouched } = require('../src/turns.cjs');
  const start = await beginTurn(root, 'session', 0);
  assert.match(start.fingerprint, /^[a-f0-9]{64}$/);
  fs.renameSync(file('dependency.ts'), file('replacement.ts'));
  write('app.ts', "import { value } from './replacement';\nexport function app() { return value() + 1; }\n");
  write('extra.ts', 'export function extra() {}\n');
  await Promise.all(['app.ts', 'dependency.ts', 'replacement.ts', 'extra.ts', 'app.ts']
    .map(name => recordTouched(root, 'session', 0, name)));
  const result = await endTurn(root, 'session', 0);
  assert.ok(result.changed.some(node => node.id === 'file:app.ts'));
  assert.ok(result.added.some(node => node.id === 'file:extra.ts'));
  assert.ok(result.added.some(node => node.id === 'file:replacement.ts'));
  assert.ok(result.removed.some(node => node.id === 'file:dependency.ts'));
  assert.ok(result.addedEdges.some(edge => edge.target === 'file:replacement.ts'));
  assert.ok(result.removedEdges.some(edge => edge.target === 'file:dependency.ts'));
  assert.deepEqual(result.touchedPaths, ['app.ts', 'dependency.ts', 'extra.ts', 'replacement.ts']);
  assert.deepEqual(result.attribution['app.ts'], { source: 'agent', session: 'session', index: 0 });
  assert.equal(result.baselineAttribution['app.ts'].source, 'unknown');
  assert.equal(result.baselineAttribution['app.ts'].author, 'Fixture');
  assert.equal(result.statusChanges[0].before.value, 'not built');
  assert.equal(result.statusChanges[0].after.value, 'holds');
  const state = file('.architecture-assessment/state');
  assert.equal(fs.readFileSync(path.join(state, '.gitignore'), 'utf8'), '*\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'turn-session-0.json'), 'utf8')).fingerprint, result.fingerprint);
  assert.equal(git('status', '--short').includes('state/'), false);

  await beginTurn(root, 'session', 1);
  fs.rmSync(file('extra.ts'));
  const deletion = await endTurn(root, 'session', 1);
  assert.ok(deletion.removed.some(node => node.id === 'file:extra.ts'));
  assert.equal(deletion.attribution['extra.ts'].source, 'unconfirmed');
});

test('turn attribution distinguishes between-turn changes, mixed edits, and no-op turns', async t => {
  const { root, write } = fixture(t);
  const { beginTurn, endTurn, recordTouched } = require('../src/turns.cjs');
  await beginTurn(root, 'prior', 0);
  const prior = await endTurn(root, 'prior', 0);
  for (const key of ['added', 'removed', 'changed', 'addedEdges', 'removedEdges', 'statusChanges', 'touchedPaths']) {
    assert.deepEqual(prior[key], [], key);
  }
  assert.deepEqual(prior.attribution, {});

  write('notes.md', '# Design\n\nUpdated by the developer.\n');
  write('dependency.ts', 'export function value() { return 2; }\n');
  await beginTurn(root, 'next', 0);
  await recordTouched(root, 'next', 0, 'notes.md');
  await recordTouched(root, 'next', 0, 'dependency.ts');
  write('dependency.ts', 'export function value() { return 3; }\n');
  const next = await endTurn(root, 'next', 0);
  assert.deepEqual(next.attribution['notes.md'], { source: 'human' });
  assert.deepEqual(next.attribution['dependency.ts'], { source: 'mixed', session: 'next', index: 0 });
  assert.deepEqual(next.statusChanges, []);

  await beginTurn(root, 'next', 1);
  write('notes.md', '# Design\n\nChanged while the agent turn is open.\n');
  const unconfirmed = await endTurn(root, 'next', 1);
  assert.deepEqual(unconfirmed.attribution['notes.md'], { source: 'unconfirmed' });
  assert.equal(unconfirmed.statusChanges[0].before.unanchored, true);
  assert.equal(unconfirmed.statusChanges[0].after.value, 'pending');

  await beginTurn(root, 'next', 2);
  write('notes.md', '# Design\n\nThe replacement dependency is available.\n');
  const pending = await endTurn(root, 'next', 2);
  assert.deepEqual(pending.statusChanges, []);
  assert.equal(pending.intent.statuses[0].value, 'pending');
});

test('overlapping sessions report ambiguous agent attribution and reject unsafe state paths', async t => {
  const { root, file, write } = fixture(t);
  const { beginTurn, endTurn, recordTouched } = require('../src/turns.cjs');
  await assert.rejects(beginTurn(root, '../escape', 0), /session/i);
  await beginTurn(root, 'first', 0);
  await beginTurn(root, 'second', 0);
  await assert.rejects(recordTouched(root, 'first', 0, '../escape'), /path/i);
  await recordTouched(root, 'first', 0, file('app.ts'));
  write('app.ts', 'export function app() { return 3; }\n');
  assert.deepEqual((await endTurn(root, 'second', 0)).attribution['app.ts'], { source: 'unconfirmed' });
  assert.deepEqual((await endTurn(root, 'first', 0)).attribution['app.ts'], { source: 'agent', ambiguous: true });
});

test('same-index hook retries share their start and completed turn', async t => {
  const { root, file, git, write } = fixture(t);
  const { beginTurn, endTurn, recordTouched } = require('../src/turns.cjs');
  fs.mkdirSync(file('.architecture-assessment/state'));
  write('.architecture-assessment/state/.gitignore', '');
  const starts = await Promise.all(Array.from({ length: 3 }, () => beginTurn(root, 'retry', 0)));
  assert.ok(starts.every(start => start.fingerprint === starts[0].fingerprint));
  assert.equal(fs.readdirSync(file('.architecture-assessment/state')).filter(name => name.startsWith('touch-')).length, 1);
  write('app.ts', 'export function app() { return 3; }\n');
  await recordTouched(root, 'retry', 0, 'app.ts');
  const [first, second] = await Promise.all([endTurn(root, 'retry', 0), endTurn(root, 'retry', 0)]);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)));
  assert.deepEqual(first.touchedPaths, ['app.ts']);
  assert.deepEqual(await beginTurn(root, 'retry', 0), starts[0]);
  await assert.rejects(recordTouched(root, 'retry', 0, 'app.ts'), /active turn/);
  assert.deepEqual(fs.readdirSync(file('.architecture-assessment/state')).sort(), ['.gitignore', 'turn-retry-0.json']);
  assert.equal(git('status', '--short').includes('state/'), false);
});

test('a no-op on dirty evidence does not report a stale-status change', async t => {
  const { root, write } = fixture(t);
  const { beginTurn, endTurn } = require('../src/turns.cjs');
  write('replacement.ts', 'export function value() { return 1; }\n');
  let now = Date.now() + 60_000;
  t.mock.method(Date, 'now', () => now);
  await beginTurn(root, 'dirty', 0);
  now += 5000;
  const turn = await endTurn(root, 'dirty', 0);
  assert.equal(turn.intent.statuses[0].stale, true);
  assert.deepEqual(turn.statusChanges, []);
});

test('turn CLI defaults to the next index and the latest turn for hook events', t => {
  const { root, write } = fixture(t);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'turn', ...args
  ], { encoding: 'utf8' }));
  assert.equal(cli('begin', root, '--session', 'hook').index, 0);
  assert.equal(cli('begin', root, '--session', 'hook').index, 0);
  write('app.ts', 'export function app() { return 3; }\n');
  cli('touch', root, '--session', 'hook', '--path', 'app.ts');
  assert.equal(cli('end', root, '--session', 'hook').attribution['app.ts'].source, 'agent');
  assert.equal(cli('begin', root, '--session', 'hook').index, 1);
  assert.equal(cli('end', root, '--session', 'hook', '--index', '1').index, 1);
});
