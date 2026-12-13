'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { analysisAt, healthAt, stateAt } = require('../src/cb-at-commit.cjs');
const { cpSync } = require('node:fs');
const { GENERATOR } = require('../src/engine/index.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { localGit } = require('../src/architecture-history.cjs');
const { comparisonCommits } = require('../src/branch-overview.cjs');
const { branchComparison, composeComparison } = require('../src/unified-compare.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');

async function writeAnalysis(outputDir) {
  await fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(analysis));
}

async function cacheEntries(root) {
  return (await fs.readdir(path.join(root, '.architecture-assessment/cb'))).filter(name => name !== '.gitignore');
}

test('commit analysis materializes committed bytes and caches without running engine again', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const runEngine = async (temp, options) => {
    runs++;
    assert.equal(typeof options.signal?.aborted, 'boolean');
    assert.notEqual(temp, root);
    assert.match(await fs.readFile(path.join(temp, 'backend/src/cct/api/bookings.py'), 'utf8'), /create_booking/);
    await writeAnalysis(options.outputDir);
  };
  const first = await analysisAt(root, commits.a, { runEngine });
  const second = await analysisAt(root, commits.a, { runEngine: () => assert.fail('cache hit ran engine') });
  assert.equal(runs, 1);
  assert.deepEqual(second.components, first.components);
  assert.deepEqual(second.methods, first.methods);
  assert.equal((await cacheEntries(root)).length, 1);
  assert.equal((await localGit(root, ['status', '--short'])).trim(), '');
});

test('historical cache is keyed by commit and by the injected-runner revision', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const runEngine = async (_, { outputDir }) => {
    runs++;
    await writeAnalysis(outputDir);
  };
  await analysisAt(root, commits.a, { runEngine });
  await analysisAt(root, commits.a, { runEngine });
  assert.equal(runs, 1);
  await analysisAt(root, commits.main, { runEngine });
  assert.equal(runs, 2);
  const progress = [];
  await assert.rejects(analysisAt(root, commits.b, { onProgress: line => progress.push(line), runEngine: async (temp, { outputDir, onProgress }) => {
    const message = `Engine output ${outputDir}/analysis.json for ${temp}/app.py`;
    onProgress(message);
    throw new Error(message);
  } }), /Engine output <staging>\/analysis\.json for <staging>\/app\.py/);
  assert.deepEqual(progress, ['Engine output <staging>/analysis.json for <staging>/app.py']);
  assert.equal((await cacheEntries(root)).length, 2, 'the failed commit published nothing');
});

test('engine errors stay readable and do not publish partial analysis', async t => {
  const { root, commits } = await createCompareRepo(t);
  await assert.rejects(analysisAt(root, commits.main, { runEngine: async (_, { outputDir }) => {
    await fs.writeFile(path.join(outputDir, 'analysis.json'), '{}');
    throw new Error('engine failed visibly');
  } }), /engine failed visibly/);
  assert.deepEqual(await cacheEntries(root), []);
  await assert.rejects(analysisAt(root, '../bad'), /full Git commit/);
});

test('the default runner is the native engine: a commit of the pyapp fixture parses with the native generator and is cached', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cb-at-commit-native-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  cpSync(path.join(__dirname, 'fixtures/native-engine/pyapp'), root, { recursive: true });
  await localGit(root, ['init', '-q', '-b', 'main']);
  await localGit(root, ['add', '-A']);
  await localGit(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'fixture']);
  const commit = (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  const progress = [];
  const first = await analysisAt(root, commit, { onProgress: line => progress.push(line) });
  assert.match(first.metadata.generator, /^alpha-native@/);
  assert.equal(first.metadata.generator, GENERATOR);
  assert.ok(first.components.size > 0);
  assert.ok(progress.includes('Reading code'));
  const entries = await cacheEntries(root);
  const cached = entries.filter(name => !name.endsWith('.health.json') && !name.endsWith('.state.json'));
  assert.equal(cached.length, 1);
  assert.equal(entries.length - cached.length, 2, 'the same run cached the health report and the box state');
  const stored = parseAnalysis(await fs.readFile(path.join(root, '.architecture-assessment/cb', cached[0]), 'utf8'));
  assert.equal(stored.metadata.generator, GENERATOR);
  const again = await analysisAt(root, commit);
  assert.deepEqual([...again.components.keys()], [...first.components.keys()]);
  assert.equal((await cacheEntries(root)).length, 3);
});

test('the native engine compares the Git fixture on the unified map', { timeout: 180000 }, async t => {
  const { root, commits } = await createCompareRepo(t);
  const pair = await comparisonCommits(root, { branch: 'refs/heads/' + EXPECTED.a.branch });
  assert.deepEqual([pair.base, pair.head], [commits.main, commits.a]);
  const { base, head, lines } = await branchComparison(root, { ...pair, baseLabel: 'main', headLabel: EXPECTED.a.branch });
  assert.match(head.analysis.metadata.generator, /^alpha-native@/);
  assert.match(base.analysis.metadata.generator, /^alpha-native@/);
  const result = composeComparison(base, head, lines);
  assert.deepEqual([result.comparison.base, result.comparison.head], ['main', EXPECTED.a.branch]);
  assert.ok(result.nodes.length > 0);
});

test('LRU retains 20 analyses and preserves unrelated artifacts', async t => {
  const { root, commits } = await createCompareRepo(t);
  const cache = path.join(root, '.architecture-assessment/cb');
  for (let i = 1; i <= 20; i++) {
    const folder = path.join(cache, i.toString(16).padStart(40, '0'));
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, 'analysis.json');
    await fs.writeFile(file, JSON.stringify(analysis));
    await fs.utimes(file, new Date(i * 1000), new Date(i * 1000));
  }
  const oldest = path.join(cache, '1'.padStart(40, '0'));
  const empty = path.join(cache, 'ff'.padStart(40, '0'));
  await fs.mkdir(empty);
  await fs.writeFile(path.join(oldest, 'keep.txt'), 'unrelated');
  await analysisAt(root, commits.main, { runEngine: async (_, { outputDir }) => {
    await fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(analysis));
  } });
  await assert.rejects(fs.access(path.join(oldest, 'analysis.json')));
  await assert.rejects(fs.access(empty), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(oldest, 'keep.txt'), 'utf8'), 'unrelated');
  const cached = await Promise.all((await cacheEntries(root)).map(name =>
    fs.access(path.join(cache, name, ...(name.endsWith('.json') ? [] : ['analysis.json']))).then(() => 1, () => 0)));
  assert.equal(cached.reduce((a, b) => a + b, 0), 20);
});

test('cache directory symlink is rejected before engine invocation', async t => {
  const { root, commits } = await createCompareRepo(t);
  const parent = path.join(root, '.architecture-assessment');
  await fs.mkdir(parent);
  await fs.symlink(root, path.join(parent, 'cb'));
  await assert.rejects(analysisAt(root, commits.main, { runEngine: () => assert.fail('unsafe cache ran engine') }), /regular directory/);
});

function healthReport(marker, version = 1) {
  return { version, score: marker, counts: {}, boxes: {}, files: {}, cycles: [], skipped: [], commit: null, generatedAt: 'now' };
}

async function writeBoth(outputDir, marker, version) {
  await writeAnalysis(outputDir);
  await fs.writeFile(path.join(outputDir, 'health.json'), JSON.stringify(healthReport(marker, version)));
}

test('healthAt returns the report of that commit, not the working tree', async t => {
  const { root, commits } = await createCompareRepo(t);
  const runEngine = async (temp, { outputDir }) => {
    // The score depends on the committed bytes, so a working-tree read would differ.
    const text = await fs.readFile(path.join(temp, 'backend/src/cct/api/bookings.py'), 'utf8');
    await writeBoth(outputDir, text.length);
  };
  const committed = (await localGit(root, ['show', `${commits.a}:backend/src/cct/api/bookings.py`])).length;
  await fs.writeFile(path.join(root, 'backend/src/cct/api/bookings.py'), '# edited in the working tree\n');
  const report = await healthAt(root, commits.a, { runEngine });
  assert.equal(report.score, committed);
  assert.equal(report.version, 1);
});

test('a second healthAt call reuses the cache (runner called once)', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const runEngine = async (_, { outputDir }) => { runs++; await writeBoth(outputDir, 42); };
  const first = await healthAt(root, commits.a, { runEngine });
  const second = await healthAt(root, commits.a, { runEngine: () => assert.fail('cache hit ran engine') });
  assert.equal(runs, 1);
  assert.deepEqual(second, first);
  // The same run also filled the analysis cache.
  await analysisAt(root, commits.a, { runEngine: () => assert.fail('analysis was not cached by the health run') });
  assert.ok((await cacheEntries(root)).some(name => name.endsWith('.health.json')));
});

test('a changed HEALTH_VERSION does not reuse an older cache', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const health = require('../src/engine/health.cjs');
  const original = health.HEALTH_VERSION;
  const runEngine = async (_, { outputDir }) => { runs++; await writeBoth(outputDir, runs, health.HEALTH_VERSION); };
  await healthAt(root, commits.a, { runEngine });
  delete require.cache[require.resolve('../src/cb-at-commit.cjs')];
  health.HEALTH_VERSION = original + 1;
  t.after(() => { health.HEALTH_VERSION = original; });
  const { healthAt: bumped } = require('../src/cb-at-commit.cjs');
  const report = await bumped(root, commits.a, { runEngine });
  assert.equal(runs, 2);
  assert.equal(report.score, 2);
});

test('healthAt fails clearly when the engine wrote no health report', async t => {
  const { root, commits } = await createCompareRepo(t);
  await assert.rejects(healthAt(root, commits.a, { runEngine: async (_, { outputDir }) => writeAnalysis(outputDir) }), /health/i);
});

test('a malformed health report never breaks analysisAt; only healthAt reports it', async t => {
  const { root, commits } = await createCompareRepo(t);
  const runEngine = async (_, { outputDir }) => {
    await writeAnalysis(outputDir);
    await fs.writeFile(path.join(outputDir, 'health.json'), '{ not json');
  };
  const parsed = await analysisAt(root, commits.a, { runEngine });
  assert.ok(parsed.components.size > 0);
  assert.deepEqual((await cacheEntries(root)).filter(name => name.endsWith('.health.json')), []);
  await analysisAt(root, commits.a, { runEngine: () => assert.fail('analysis was not cached') });
  await assert.rejects(healthAt(root, commits.main, { runEngine }), /health report/i);
});

test('a runner that writes only analysis.json still resolves analysisAt', async t => {
  const { root, commits } = await createCompareRepo(t);
  const parsed = await analysisAt(root, commits.a, { runEngine: async (_, { outputDir }) => writeAnalysis(outputDir) });
  assert.ok(parsed.components.size > 0);
});

async function writeAll(outputDir, score, state) {
  await writeBoth(outputDir, score);
  await fs.writeFile(path.join(outputDir, 'boxes-state.json'), JSON.stringify(state));
}
const STATE = { version: 1, generator: 'x', files: { 'a.py': { hash: 'h', box: 'b1' } }, boxes: { b1: { files: ['a.py'], parent: null, name: 'A' } } };

test('stateAt keeps the box state of a commit and reads it back from the cache', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const runEngine = async (_, { outputDir }) => { runs++; await writeAll(outputDir, 42, STATE); };
  assert.deepEqual(await stateAt(root, commits.a, { runEngine }), STATE);
  assert.deepEqual(await stateAt(root, commits.a, { runEngine: () => assert.fail('cache hit ran engine') }), STATE);
  await healthAt(root, commits.a, { runEngine: () => assert.fail('health was cached by the state run') });
  assert.equal(runs, 1);
  assert.ok((await cacheEntries(root)).some(name => name.endsWith('.state.json')));
});

test('a seeded run gets the earlier state in its output folder and is cached apart from a full run', async t => {
  const { root, commits } = await createCompareRepo(t);
  const seen = [];
  const runEngine = async (_, { outputDir, seeded }) => {
    seen.push({ seeded, state: JSON.parse(await fs.readFile(path.join(outputDir, 'boxes-state.json'), 'utf8').catch(() => 'null')) });
    await writeAll(outputDir, 42, STATE);
  };
  await stateAt(root, commits.b, { runEngine });
  await stateAt(root, commits.b, { runEngine, seed: STATE });
  await stateAt(root, commits.b, { runEngine: () => assert.fail('seeded result was not cached'), seed: STATE });
  assert.deepEqual(seen, [{ seeded: false, state: null }, { seeded: true, state: STATE }]);
});

test('stateAt says so when the engine wrote no box state', async t => {
  const { root, commits } = await createCompareRepo(t);
  await assert.rejects(stateAt(root, commits.a, { runEngine: async (_, { outputDir }) => writeBoth(outputDir, 1) }), /did not write a box state/);
});
