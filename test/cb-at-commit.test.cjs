'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { analysisAt } = require('../src/cb-at-commit.cjs');
const { validateEngine, findUv } = require('../src/cb-engine.cjs');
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

test('commit analysis materializes committed bytes, forces no LLM and caches without running engine again', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const runEngine = async (temp, options) => {
    runs++;
    assert.equal(options.llm, 'none');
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

test('historical cache reuses only the same engine revision and analysis options', async t => {
  const { root, commits } = await createCompareRepo(t);
  await fs.writeFile(path.join(root, 'pyproject.toml'), '[project]\nname = "codeboarding"\n');
  await localGit(root, ['add', 'pyproject.toml']);
  await localGit(root, ['commit', '-m', 'Add test engine manifest']);
  let runs = 0;
  const options = {
    engine: root,
    runEngine: async (_, { outputDir }) => {
      runs++;
      await writeAnalysis(outputDir);
    }
  };
  await analysisAt(root, commits.a, { ...options, binaryLocation: root + '/tools' });
  await analysisAt(root, commits.a, { ...options, binaryLocation: root + '/tools' });
  assert.equal(runs, 1);
  await analysisAt(root, commits.a, { ...options, binaryLocation: root + '/new-tools' });
  assert.equal(runs, 2);
  await localGit(root, ['commit', '--allow-empty', '-m', 'Change engine revision']);
  await analysisAt(root, commits.a, { ...options, binaryLocation: root + '/new-tools' });
  assert.equal(runs, 3);
});

test('concurrent callers share an engine run and can cancel independently', { timeout: 5000 }, async t => {
  const { root, commits } = await createCompareRepo(t);
  const firstController = new AbortController();
  const reason = new Error('First caller cancelled');
  let secondSawProgress;
  const joined = new Promise(resolve => { secondSawProgress = resolve; });
  let runs = 0;
  const runEngine = async (_, { outputDir, signal, onProgress }) => {
    runs++;
    const ticker = setInterval(() => onProgress?.('Analyzing'), 10);
    try {
      await Promise.race([joined, delay(1000, undefined, { ref: false })]);
      signal.throwIfAborted();
      await writeAnalysis(outputDir);
    } finally {
      clearInterval(ticker);
    }
  };
  const first = analysisAt(root, commits.a, { runEngine, signal: firstController.signal });
  const second = analysisAt(root, commits.a, { runEngine, onProgress: () => {
    firstController.abort(reason);
    secondSawProgress();
  } });
  await Promise.all([assert.rejects(first, reason), second]);
  assert.equal(runs, 1);
});

test('last caller cancels the engine and waits for historical staging cleanup', { timeout: 5000 }, async t => {
  const { root, commits } = await createCompareRepo(t);
  const controller = new AbortController();
  const reason = new Error('Cancelled by caller');
  let released = false;
  let staging;
  let tree;
  await assert.rejects(analysisAt(root, commits.a, { signal: controller.signal, runEngine: async (temp, { outputDir, signal }) => {
    staging = outputDir;
    tree = temp;
    assert.equal(path.relative(root, staging).startsWith('..' + path.sep), true);
    assert.equal((await fs.stat(staging)).mode & 0o777, 0o700);
    controller.abort(reason);
    try {
      await delay(1000, undefined, { signal });
    } finally {
      await delay(20);
      released = true;
    }
  } }), reason);
  assert.ok(released);
  await assert.rejects(fs.access(tree), { code: 'ENOENT' });
  await assert.rejects(fs.access(staging), { code: 'ENOENT' });
  assert.deepEqual(await cacheEntries(root), []);
});

test('historical diagnostics scrub staging and extraction paths', async t => {
  const { root, commits } = await createCompareRepo(t);
  const progress = [];
  await assert.rejects(analysisAt(root, commits.main, { onProgress: line => progress.push(line), runEngine: async (temp, { outputDir, onProgress }) => {
    const message = `Engine output ${outputDir}/analysis.json for ${temp}/app.py`;
    onProgress(message);
    throw new Error(message);
  } }), /Engine output <staging>\/analysis\.json for <staging>\/app\.py/);
  assert.deepEqual(progress, ['Engine output <staging>/analysis.json for <staging>/app.py']);
  assert.deepEqual(await cacheEntries(root), []);
});

test('engine errors stay readable and do not publish partial analysis', async t => {
  const { root, commits } = await createCompareRepo(t);
  await assert.rejects(analysisAt(root, commits.main, { engine: path.join(root, 'missing') }), /Set architectureAssessment.codeboardingEngine/);
  await assert.rejects(analysisAt(root, commits.main, { runEngine: async (_, { outputDir }) => {
    await fs.writeFile(path.join(outputDir, 'analysis.json'), '{}');
    throw new Error('engine failed visibly');
  } }), /engine failed visibly/);
  assert.deepEqual(await cacheEntries(root), []);
  await assert.rejects(analysisAt(root, '../bad'), /full Git commit/);
});

test('real engine compares the Git fixture on the unified map when available', { timeout: 180000 }, async t => {
  const engine = process.env.CODEBOARDING_TEST_ENGINE;
  if (!engine) return t.skip('Set CODEBOARDING_TEST_ENGINE to an available no-LLM engine checkout for real integration.');
  try {
    await validateEngine(engine);
    await findUv();
  } catch (error) {
    return t.skip(error.message);
  }
  const { root, commits } = await createCompareRepo(t);
  const pair = await comparisonCommits(root, { branch: 'refs/heads/' + EXPECTED.a.branch });
  assert.deepEqual([pair.base, pair.head], [commits.main, commits.a]);
  const { base, head, lines } = await branchComparison(root, { ...pair, baseLabel: 'main', headLabel: EXPECTED.a.branch },
    { engine });
  assert.ok(head.model?.meta.runtimeDetected);
  const result = composeComparison(base, head, lines);
  assert.deepEqual(result.comparison, { base: 'main', head: EXPECTED.a.branch });
  assert.ok(result.nodes.some(node => ['added', 'modified'].includes(node.change.status) &&
    node.change.reasons.some(reason => reason.file?.endsWith('/bookings.py') && reason.side === 'head')));
  assert.ok(result.flows.some(flow => flow.kind === 'http' && flow.change.status === 'added'));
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
