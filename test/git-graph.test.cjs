'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readGraph } = require('../src/git-graph.cjs');
const { createCompareRepo } = require('./fixtures/git-compare.cjs');

test('the graph lists branches by name and the commits behind them, oldest parents first resolvable', async t => {
  const { root, commits } = await createCompareRepo(t);
  const graph = await readGraph(root);
  assert.deepEqual(graph.branches.map(branch => branch.label),
    ['main', 'chore/move', 'feat/customer-ui', 'feat/route', 'test/only']);
  assert.equal(graph.defaultRef, 'refs/heads/main');
  assert.equal(graph.branches[0].current, true);
  assert.equal(graph.branches[0].head, commits.main);
  assert.equal(graph.truncated, false);
  assert.equal(graph.commits.length, 5);
  const byId = new Map(graph.commits.map(commit => [commit.sha, commit]));
  assert.deepEqual(byId.get(commits.a).parents, [commits.main]);
  assert.deepEqual(byId.get(commits.main).parents, []);
  assert.equal(byId.get(commits.a).subject, 'Add booking route, customer call and Neo4j query');
  assert.ok(Number.isFinite(byId.get(commits.a).time));
  // Newest first, so a commit always precedes its parents.
  const order = graph.commits.map(commit => commit.sha);
  assert.ok(order.indexOf(commits.a) < order.indexOf(commits.main));
});

test('the graph stops at the commit limit and says so', async t => {
  const { root } = await createCompareRepo(t);
  const graph = await readGraph(root, { limit: 3 });
  assert.equal(graph.commits.length, 3);
  assert.equal(graph.truncated, true);
  assert.equal(graph.limit, 3);
  assert.ok(graph.branches.length === 5, 'every branch stays listed even when its tip is cut');
});
