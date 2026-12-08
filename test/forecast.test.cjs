'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { forecastKey, runForecast, readForecast, latestForecast } = require('../src/forecast.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');

test('forecastKey is a stable sha256 of base, head and method', () => {
  const key = forecastKey('a'.repeat(40), 'b'.repeat(40), 'baseline');
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, forecastKey('a'.repeat(40), 'b'.repeat(40), 'baseline'));
  assert.notEqual(key, forecastKey('a'.repeat(40), 'b'.repeat(40), 'llm'));
  assert.notEqual(key, forecastKey('b'.repeat(40), 'a'.repeat(40), 'baseline'));
});

test('forecastKey includes the branch, so two branches at the same base and head keep their own forecasts', async t => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  assert.notEqual(forecastKey(a, b, 'baseline', 'refs/heads/one'), forecastKey(a, b, 'baseline', 'refs/heads/two'));
  const { root, commits } = await createCompareRepo(t);
  const [one, two] = ['refs/heads/one', 'refs/heads/two'];
  await runForecast(root, { base: commits.main, head: commits.c, method: 'baseline', branch: one });
  await runForecast(root, { base: commits.main, head: commits.c, method: 'baseline', branch: two });
  assert.equal((await latestForecast(root, { branch: one, head: commits.c })).record.branch, one);
  assert.equal((await latestForecast(root, { branch: two, head: commits.c })).record.branch, two);
});

test('a baseline forecast is stored under .architecture-assessment/forecasts and round-trips', async t => {
  const { root, commits } = await createCompareRepo(t);
  const record = await runForecast(root, { base: commits.main, head: commits.c, method: 'baseline', branch: 'refs/heads/' + EXPECTED.c.branch });
  assert.equal(record.method, 'baseline');
  assert.equal(record.base, commits.main);
  assert.equal(record.head, commits.c);
  assert.ok(record.forecast.boxes.length > 0, 'the test files map to boxes');
  assert.ok(Array.isArray(record.dropped));
  const file = path.join(root, '.architecture-assessment', 'forecasts', forecastKey(commits.main, commits.c, 'baseline', 'refs/heads/' + EXPECTED.c.branch) + '.json');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).head, commits.c);
  assert.deepEqual(await readForecast(root, { base: commits.main, head: commits.c, method: 'baseline', branch: 'refs/heads/' + EXPECTED.c.branch }), record);
  assert.equal(await readForecast(root, { base: commits.main, head: commits.c, method: 'llm' }), undefined);
});

test('an llm forecast goes through the checker and records tokens; a failing engine throws and stores nothing', async t => {
  const { root, commits } = await createCompareRepo(t);
  const text = JSON.stringify({ boxes: [{ id: 'box:invented', status: 'changed', evidence: [{ file: 'x.test.js', line: 1 }], reason: 'x' }], arrows: [] });
  const prompts = [];
  const record = await runForecast(root, { base: commits.main, head: commits.c, method: 'llm',
    run: async prompt => { prompts.push(prompt); return { text, tokens: 42 }; } });
  assert.equal(prompts.length, 1);
  assert.equal(record.method, 'llm');
  assert.equal(record.tokens, 42);
  assert.deepEqual(record.forecast.boxes, []);
  assert.equal(record.dropped.length, 1, 'the invented box is dropped and counted');
  await assert.rejects(runForecast(root, { base: commits.main, head: commits.b, method: 'llm', run: async () => ({ text: 'no json' }) }), /no JSON/);
  assert.equal(await readForecast(root, { base: commits.main, head: commits.b, method: 'llm' }), undefined);
  await assert.rejects(runForecast(root, { base: commits.main, head: commits.c, method: 'llm' }), /engine/i);
});

test('latestForecast returns the newest record of a branch and flags it stale once the head moved', async t => {
  const { root, commits } = await createCompareRepo(t);
  const branch = 'refs/heads/' + EXPECTED.c.branch;
  assert.equal(await latestForecast(root, { branch, head: commits.c }), undefined);
  const first = await runForecast(root, { base: commits.main, head: commits.c, method: 'baseline', branch });
  const fresh = await latestForecast(root, { branch, head: commits.c });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.record.createdAt, first.createdAt);
  const moved = await latestForecast(root, { branch, head: commits.a });
  assert.equal(moved.stale, true);
  assert.equal(await latestForecast(root, { branch: 'refs/heads/other', head: commits.c }), undefined);
});

test('the forecast prompt never takes box descriptions from the checked-out map, which may describe the branch', async t => {
  const { root, commits } = await createCompareRepo(t);
  const { modelAt } = require('../src/model-at.cjs');
  const base = await modelAt(root, commits.main, { describeFromWorkspace: false });
  const workspace = { ...base, meta: base.meta ?? {}, nodes: base.nodes.map(node => ({ ...node, title: 'LEAKED_TITLE', role: 'LEAKED_ROLE' })) };
  await fs.mkdir(path.join(root, '.architecture-assessment'), { recursive: true });
  await fs.writeFile(path.join(root, '.architecture-assessment', 'model.json'), JSON.stringify(workspace));
  let prompt = '';
  await runForecast(root, { base: commits.main, head: commits.c, method: 'llm', run: async text => { prompt = text; return { text: '{"boxes":[],"arrows":[]}' }; } });
  assert.ok(prompt.length > 0);
  assert.doesNotMatch(prompt, /LEAKED_/);
});
