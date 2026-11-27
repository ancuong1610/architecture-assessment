const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const snapshot = require('../src/snapshot.cjs');
const { GIT_OPTIONS } = require('../src/architecture-history.cjs');
const { repositoryFiles } = require('../src/analyze.cjs');
const { collectSystemFacts } = require('../src/system-facts.cjs');
const { buildSkeleton, saveModel } = require('../src/system-model.cjs');
const { modelAt } = require('../src/model-at.cjs');
const { createCompareRepo } = require('./fixtures/git-compare.cjs');

const directoryFor = root => path.join(root, '.architecture-assessment', 'git');
const cacheFile = (root, commit) => path.join(directoryFor(root), commit + '.json');

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'model-at-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('modelAt matches a plain tree skeleton with matching current-map descriptions', async t => {
  const { root, commits } = await createCompareRepo(t);
  const copy = await temporaryDirectory(t);
  await fs.cp(root, copy, { recursive: true, filter: file => file !== path.join(root, '.git') });
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  const graph = await snapshot.sourceGraph(copy);
  const facts = await collectSystemFacts(copy, graph, { repositoryFiles });
  const expected = buildSkeleton(facts, graph);

  assert.deepEqual(await modelAt(root, commits.main, { cache: false }), expected);
  const customer = expected.nodes.find(node => node.kind === 'app');
  const description = { title: 'Customer dashboard', role: 'Shows products', responsibilities: ['Browse'], tech: ['React'] };
  await saveModel(root, { ...expected, nodes: [{ ...customer, ...description, code: ['current-only.ts'] }] });
  const described = await modelAt(root, commits.main, { cache: false });
  assert.deepEqual(described, { ...expected, nodes: expected.nodes.map(node => node === customer
    ? { ...node, ...description, describedBy: 'current-map' } : node) });
  assert.deepEqual(described.facts, { ...facts });
  assert.deepEqual(await modelAt(root, commits.main, { cache: false, describeFromWorkspace: false }), expected);
  await assert.rejects(fs.stat(directoryFor(root)), { code: 'ENOENT' });
});

test('modelAt reads a cached skeleton without materializing and refreshes descriptions', async t => {
  const { root, commits } = await createCompareRepo(t);
  const first = await modelAt(root, commits.main);
  const target = cacheFile(root, commits.main);
  const stale = new Date('2000-01-01T00:00:00Z');
  await fs.utimes(target, stale, stale);
  const spy = t.mock.method(snapshot, 'materializeTree', () => assert.fail('Cache hit materialized a tree'));
  assert.deepEqual(await modelAt(root, commits.main), first);
  const app = first.nodes.find(node => node.kind === 'app');
  await saveModel(root, { ...first, nodes: [{ ...app, title: 'Updated current title' }] });
  const second = await modelAt(root, commits.main);
  assert.equal(spy.mock.callCount(), 0);
  assert.equal(second.nodes.find(node => node.id === app.id).title, 'Updated current title');
  assert.deepEqual(second.facts, first.facts);
  assert.ok((await fs.stat(target)).mtimeMs > stale.getTime());
  assert.match(await fs.readFile(path.join(directoryFor(root), '..', '.gitignore'), 'utf8'), /^git\/$/m);
});

test('modelAt evicts the least recently used cache entry at 50 commits', async t => {
  const { root, commits } = await createCompareRepo(t);
  await modelAt(root, commits.main);
  const stale = Date.UTC(2000, 0, 1);
  await fs.utimes(cacheFile(root, commits.main), new Date(stale), new Date(stale));
  const fakes = Array.from({ length: 49 }, (_, index) => (index + 1).toString(16).padStart(40, '0'));
  for (const [index, id] of fakes.entries()) {
    const file = cacheFile(root, id);
    const date = new Date(stale + (index + 1) * 1000);
    await fs.writeFile(file, '{}');
    await fs.utimes(file, date, date);
  }

  await modelAt(root, commits.main);
  await modelAt(root, commits.a);
  const remaining = await fs.readdir(directoryFor(root));
  assert.deepEqual(remaining.sort(), [...fakes.slice(1), commits.main, commits.a].map(id => id + '.json').sort());
});

test('modelAt rejects invalid IDs and non-commit Git objects before materializing', async t => {
  const { root, commits } = await createCompareRepo(t);
  const blob = (await snapshot.git(root, ['rev-parse', commits.main + ':README.md'], GIT_OPTIONS)).trim();
  const spy = t.mock.method(snapshot, 'materializeTree', () => assert.fail('Invalid revision materialized a tree'));
  for (const value of ['HEAD', commits.main.slice(0, 12), '--help', '../README.md', 123]) {
    await assert.rejects(modelAt(root, value), /full Git commit ID/);
  }
  for (const value of [blob, '0'.repeat(commits.main.length)]) {
    await assert.rejects(modelAt(root, value), /Git commit is unavailable/);
  }
  assert.equal(spy.mock.callCount(), 0);
  await assert.rejects(fs.stat(directoryFor(root)), { code: 'ENOENT' });
});

test('modelAt redacts the temporary path template when staging cannot start', async t => {
  const { root, commits } = await createCompareRepo(t);
  t.mock.method(fs, 'mkdtemp', async template => { throw new Error('Could not create ' + template); });
  await assert.rejects(modelAt(root, commits.main, { cache: false }), {
    message: 'Could not create <commit tree>'
  });
});

test('modelAt uses relative model and evidence paths and cleans up the materialized tree', async t => {
  const { root, commits } = await createCompareRepo(t);
  const materializeTree = snapshot.materializeTree;
  let temporary;
  t.mock.method(snapshot, 'materializeTree', (root, commit, options, build) =>
    materializeTree(root, commit, options, (temp, context) => {
      temporary = temp;
      return build(temp, context);
    }));

  const model = await modelAt(root, commits.a);
  const files = new Set((await snapshot.git(root, ['ls-tree', '-rz', '--name-only', commits.a], GIT_OPTIONS)).split('\0'));
  assert.ok(model.nodes.some(node => node.docs.length));
  assert.ok(model.edges.some(edge => edge.kind === 'http' && edge.evidence.length));
  for (const node of model.nodes) for (const file of [...node.code, ...node.docs]) assert.ok(files.has(file), file);
  for (const edge of model.edges) for (const { file } of edge.evidence) assert.ok(files.has(file), file);
  for (const { file } of model.facts.runtime) assert.ok(files.has(file), file);
  assert.ok(temporary);
  const serialized = await fs.readFile(cacheFile(root, commits.a), 'utf8');
  assert.ok(!serialized.includes(temporary));
  await assert.rejects(fs.stat(temporary), { code: 'ENOENT' });
});

test('modelAt refuses symlinked cache directories and parents', async t => {
  const { root, commits } = await createCompareRepo(t);
  const outside = await temporaryDirectory(t);
  const directory = directoryFor(root);
  const parent = path.dirname(directory);
  await fs.mkdir(parent);
  await fs.symlink(outside, directory, 'dir');
  await assert.rejects(modelAt(root, commits.main), /cache must be a regular directory/);
  await fs.rm(directory);
  await fs.rmdir(parent);
  await fs.symlink(outside, parent, 'dir');
  await assert.rejects(modelAt(root, commits.main), /cache must be a regular directory/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test('modelAt reports case collisions with a repository-relative path', async t => {
  const { root, commits } = await createCompareRepo(t);
  // Simulate EEXIST on volumes that can represent both casings.
  const writeFile = fs.writeFile;
  let temp;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    const directory = path.dirname(file);
    if (path.basename(file) !== 'README.md' || !path.basename(directory).startsWith('architecture-baseline-')) {
      return writeFile(file, ...args);
    }
    temp = directory;
    throw Object.assign(new Error(`EEXIST: file already exists, open '${file}'`), { code: 'EEXIST', path: file });
  });
  await assert.rejects(modelAt(root, commits.main, { cache: false }), {
    message: 'Two files in this commit differ only by letter case: README.md'
  });
  assert.ok(temp);
  await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
});

test('materializeTree redacts every temporary prefix in an analysis error and removes the tree', async t => {
  const { root, commits } = await createCompareRepo(t);
  let temp;
  await assert.rejects(snapshot.materializeTree(root, commits.main, GIT_OPTIONS, directory => {
    temp = directory;
    const file = path.join(directory, 'README.md');
    throw Object.assign(new Error(`Could not read ${file} from ${directory}`), { path: file });
  }), error => {
    assert.equal(error.message, `Could not read ${path.join('<commit tree>', 'README.md')} from <commit tree>`);
    assert.ok(!JSON.stringify(error).includes(temp));
    return true;
  });
  assert.ok(temp);
  await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
});

test('modelAt aborts during materialization, cleans up, and skips publishing a cache entry', async t => {
  const { root, commits } = await createCompareRepo(t);
  const controller = new AbortController();
  const reason = new Error('Cancelled comparison');
  const mkdtemp = fs.mkdtemp;
  const writeFile = fs.writeFile;
  let temporary;
  let writes = 0;
  t.mock.method(fs, 'mkdtemp', async template => {
    temporary = await mkdtemp(template);
    return temporary;
  });
  t.mock.method(fs, 'writeFile', async (file, contents, options) => {
    if (temporary && file.startsWith(temporary + path.sep)) {
      writes++;
      assert.equal(options.signal, controller.signal);
      await writeFile(file, contents, options);
      controller.abort(reason);
      return;
    }
    return writeFile(file, contents, options);
  });
  await assert.rejects(modelAt(root, commits.main, { signal: controller.signal }), error => error === reason);
  assert.equal(writes, 1);
  await assert.rejects(fs.stat(temporary), { code: 'ENOENT' });
  await assert.rejects(fs.stat(directoryFor(root)), { code: 'ENOENT' });
});
