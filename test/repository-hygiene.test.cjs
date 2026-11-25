'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { extractClaims, writeClaims } = require('../src/extract.cjs');
const { writeFocusDraft, historyFingerprint } = require('../src/visual-focus.cjs');
const { writeSelection } = require('../src/map-state.cjs');
const { stateDirectory, beginTurn, recordTouched, recordBashHint, endTurn } = require('../src/turns.cjs');
const IGNORE = '# Written by Architecture Assessment. claims.json is meant to be committed and shared.\nview.json\nmodel.json\nhistory-view.json\nselection.json\nclaims.previous.json\n.claims-*\nstate/\ngit/\nbranch-summary.json\n';
async function workspace(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'assessment-hygiene-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const graph = { revision: 'a'.repeat(40), fingerprint: 'test', nodes: [{ id: 'file:a.js' }], edges: [] };
const focus = { version: 1, title: 'Focus', nodes: ['file:a.js'] };
const writers = {
  claims: async root => { const folder = path.join(root, '.architecture-assessment'); await fs.mkdir(folder); await writeClaims(path.join(folder, 'claims.json'), { claims: [] }); },
  focus: root => writeFocusDraft(root, graph, focus),
  history: root => { const historical = { ...graph, history: { head: graph.revision, base: 'b'.repeat(40) } }; return writeFocusDraft(root, historical, { ...focus, fingerprint: historyFingerprint(historical) }); },
  selection: root => writeSelection(root, { nodes: graph.nodes }),
  state: root => stateDirectory(root, true)
};
for (const [name, write] of Object.entries(writers)) test(`${name} creates the exact shared ignore file`, async t => {
  const root = await workspace(t);
  await write(root);
  assert.equal(await fs.readFile(path.join(root, '.architecture-assessment/.gitignore'), 'utf8'), IGNORE);
});

test('concurrent initial writers publish one complete ignore file without staging leftovers', async t => {
  const root = await workspace(t);
  await Promise.all([writers.focus(root), writers.selection(root), writers.state(root)]);
  const folder = path.join(root, '.architecture-assessment');
  assert.equal(await fs.readFile(path.join(folder, '.gitignore'), 'utf8'), IGNORE);
  assert.equal((await fs.readdir(folder)).some(name => name.startsWith('.claims-ignore-')), false);
});

test('focus and selection staging stay out of Git status before publication', async t => {
  const root = await workspace(t);
  execFileSync('git', ['init', '-q', root]);
  const observed = [];
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (temporary, target) => {
    if (['view.json', 'history-view.json', 'selection.json'].includes(path.basename(target))) {
      const status = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
      observed.push(status.trim());
    }
    await rename(temporary, target);
  });
  for (const write of [writers.focus, writers.history, writers.selection]) await write(root);
  assert.deepEqual(observed, Array(3).fill('?? .architecture-assessment/.gitignore'));
});

test('concurrent writers preserve a user-edited ignore file', async t => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, '.architecture-assessment'));
  const target = path.join(root, '.architecture-assessment/.gitignore');
  await fs.writeFile(target, '# custom\nlocal.json\n');
  await Promise.all([writers.focus(root), writers.selection(root), writers.state(root)]);
  assert.equal(await fs.readFile(target, 'utf8'), '# custom\nlocal.json\n');
});

test('existing generated ignore files gain the branch summary rule', async t => {
  const root = await workspace(t);
  const folder = path.join(root, '.architecture-assessment');
  await fs.mkdir(folder);
  const target = path.join(folder, '.gitignore');
  await fs.writeFile(target, IGNORE.replace('branch-summary.json\n', ''));
  await Promise.all([writers.focus(root), writers.selection(root)]);
  assert.equal(await fs.readFile(target, 'utf8'), IGNORE);
});

test('an explicit claims output cannot replace the assessment ignore file', async t => {
  const root = await workspace(t);
  const folder = path.join(root, '.architecture-assessment');
  await fs.mkdir(folder);
  const target = path.join(folder, '.gitignore');
  const custom = '# custom\nlocal.json\n';
  await fs.writeFile(target, custom);
  await assert.rejects(writeClaims(target, { claims: [] }), /reserved for assessment ignore rules/);
  await assert.rejects(extractClaims(root, { output: target, executable: 'unused-test-executable' }), /reserved for assessment ignore rules/);
  assert.equal(await fs.readFile(target, 'utf8'), custom);
});

test('continuing a turn recreates a missing shared ignore file before writing state', async t => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, 'main.js'), 'export const main = 1;\n');
  await beginTurn(root, 'existing', 0);
  const ignore = path.join(root, '.architecture-assessment/.gitignore');
  for (const write of [
    () => recordTouched(root, 'existing', 0, 'main.js'),
    () => recordBashHint(root, 'existing', 'ls'),
    () => endTurn(root, 'existing', 0)
  ]) {
    await fs.rm(ignore);
    await write();
    assert.equal(await fs.readFile(ignore, 'utf8'), IGNORE);
  }
});

test('extract, highlight, selection and turn state leave only shareable claims and ignore untracked', async t => {
  const root = await workspace(t);
  const executable = path.join(root, 'fake-claude.cjs');
  await fs.writeFile(executable, `#!${process.execPath}\nrequire('node:fs').readFileSync(0); console.log(JSON.stringify({result: JSON.stringify({claims: []})}));\n`, { mode: 0o700 });
  await fs.writeFile(path.join(root, 'README.md'), '# Project\n');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'add', 'README.md', 'fake-claude.cjs']);
  await extractClaims(root, { engine: 'claude', executable });
  await extractClaims(root, { engine: 'claude', executable });
  await writers.focus(root);
  await writers.history(root);
  await writers.selection(root);
  const state = await writers.state(root);
  assert.equal(await fs.readFile(path.join(state, '.gitignore'), 'utf8'), '*\n');
  // Simulate an in-flight extraction: both staging directories and lock are ignored.
  await fs.mkdir(path.join(root, '.architecture-assessment/.claims-inflight'));
  await fs.mkdir(path.join(root, '.architecture-assessment/.claims-write.lock'));
  await fs.writeFile(path.join(root, '.architecture-assessment/.claims-inflight/claims.json'), '{}');
  await fs.writeFile(path.join(root, '.architecture-assessment/.claims-write.lock/owner'), 'test');
  const status = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
  assert.deepEqual(status.split('\n').filter(line => line.startsWith('?? ')).sort(), [
    '?? .architecture-assessment/.gitignore', '?? .architecture-assessment/claims.json'
  ]);
});
