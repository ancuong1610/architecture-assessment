'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analysisAt } = require('../src/cb-at-commit.cjs');
const { validateEngine, findUv } = require('../src/cb-engine.cjs');
const { localGit } = require('../src/architecture-history.cjs');
const { comparisonCommits } = require('../src/branch-overview.cjs');
const { branchComparison, composeComparison } = require('../src/unified-compare.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');

test('commit analysis materializes committed bytes, forces no LLM and caches without running engine again', async t => {
  const { root, commits } = await createCompareRepo(t);
  let runs = 0;
  const runEngine = async (temp, options) => {
    runs++;
    assert.equal(options.llm, 'none');
    assert.notEqual(temp, root);
    assert.match(await fs.readFile(path.join(temp, 'backend/src/cct/api/bookings.py'), 'utf8'), /create_booking/);
    await fs.writeFile(path.join(options.outputDir, 'analysis.json'), JSON.stringify(analysis));
  };
  const first = await analysisAt(root, commits.a, { runEngine });
  const second = await analysisAt(root, commits.a, { runEngine: () => assert.fail('cache hit ran engine') });
  assert.equal(runs, 1);
  assert.deepEqual(second.components, first.components);
  assert.deepEqual(second.methods, first.methods);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, '.architecture-assessment/cb', commits.a, 'analysis.json'))).metadata.format_version, 'v1');
  assert.equal((await localGit(root, ['status', '--short'])).trim(), '');
});

test('engine errors stay readable and do not publish partial analysis', async t => {
  const { root, commits } = await createCompareRepo(t);
  await assert.rejects(analysisAt(root, commits.main, { engine: path.join(root, 'missing') }), /Set architectureAssessment.codeboardingEngine/);
  await assert.rejects(analysisAt(root, commits.main, { runEngine: async (_, { outputDir }) => {
    await fs.writeFile(path.join(outputDir, 'analysis.json'), '{}');
    throw new Error('engine failed visibly');
  } }), /engine failed visibly/);
  await assert.rejects(fs.access(path.join(root, '.architecture-assessment/cb', commits.main, 'analysis.json')));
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
    { engine, binaryLocation: process.env.CODEBOARDING_TEST_BINARIES });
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
  await fs.writeFile(path.join(oldest, 'keep.txt'), 'unrelated');
  await analysisAt(root, commits.main, { runEngine: async (_, { outputDir }) => {
    await fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(analysis));
  } });
  await assert.rejects(fs.access(path.join(oldest, 'analysis.json')));
  assert.equal(await fs.readFile(path.join(oldest, 'keep.txt'), 'utf8'), 'unrelated');
  const cached = await Promise.all((await fs.readdir(cache)).map(name => fs.access(path.join(cache, name, 'analysis.json')).then(() => 1, () => 0)));
  assert.equal(cached.reduce((a, b) => a + b, 0), 20);
});

test('cache directory symlink is rejected before engine invocation', async t => {
  const { root, commits } = await createCompareRepo(t);
  const parent = path.join(root, '.architecture-assessment');
  await fs.mkdir(parent);
  await fs.symlink(root, path.join(parent, 'cb'));
  await assert.rejects(analysisAt(root, commits.main, { runEngine: () => assert.fail('unsafe cache ran engine') }), /regular directory/);
});
