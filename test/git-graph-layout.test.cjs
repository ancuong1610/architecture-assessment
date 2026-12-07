'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { layoutGraph } = require('../media/git-graph.js');

const commit = (sha, parents, time) => ({ sha, parents, time, author: 'A', subject: 'Commit ' + sha });
const graph = {
  defaultRef: 'refs/heads/main',
  branches: [
    { ref: 'refs/heads/main', label: 'main', head: 'm4', current: true },
    { ref: 'refs/heads/feat', label: 'feat', head: 'f2', current: false },
    { ref: 'refs/heads/ancient', label: 'ancient', head: 'zz', current: false }
  ],
  // Newest first, as `git log --date-order` returns them.
  commits: [commit('m4', ['m3', 'f2'], 50), commit('f2', ['f1'], 40), commit('m3', ['g1', 'x'], 35), commit('m2', ['m1'], 30),
    commit('f1', ['m1'], 20), commit('g1', ['m1'], 15), commit('m1', [], 10)]
};

test('commits run left to right oldest to newest, one lane per branch with commits, parents always to the left', () => {
  const layout = layoutGraph(graph);
  assert.deepEqual(layout.lanes.map(lane => lane.label), ['main', 'feat']);
  assert.deepEqual(layout.hidden.map(lane => lane.label), ['ancient']);
  const dot = new Map(layout.dots.map(item => [item.sha, item]));
  assert.ok(dot.get('m1').x < dot.get('f1').x && dot.get('f1').x < dot.get('f2').x && dot.get('f2').x < dot.get('m4').x);
  assert.deepEqual(['m1', 'm2', 'm3', 'm4'].map(sha => dot.get(sha).lane), [0, 0, 0, 0]);
  assert.deepEqual(['f1', 'f2'].map(sha => dot.get(sha).lane), [1, 1]);
  for (const link of layout.links) assert.ok(dot.get(link.parent).x < dot.get(link.child).x);
});

test('a commit that no branch lists follows the lane of the commit that brought it in; merges draw a second link', () => {
  const layout = layoutGraph(graph);
  const dot = new Map(layout.dots.map(item => [item.sha, item]));
  assert.equal(dot.get('g1').lane, 0);
  const into = layout.links.filter(link => link.child === 'm4').map(link => link.parent).sort();
  assert.deepEqual(into, ['f2', 'm3']);
  assert.ok(!layout.links.some(link => link.parent === 'x'), 'a parent outside the window has no link');
});

test('tips carry their branches and lanes know where they start', () => {
  const layout = layoutGraph(graph);
  assert.deepEqual(layout.dots.find(item => item.sha === 'm4').tips, ['refs/heads/main']);
  assert.deepEqual(layout.dots.find(item => item.sha === 'm2').tips, []);
  assert.equal(layout.lanes[1].startX, layout.dots.find(item => item.sha === 'f1').x);
  assert.ok(layout.width > layout.dots.at(-1).x);
});

test('an empty history lays out nothing', () => {
  const layout = layoutGraph({ branches: [], commits: [], defaultRef: null });
  assert.deepEqual([layout.lanes, layout.dots, layout.links], [[], [], []]);
});
