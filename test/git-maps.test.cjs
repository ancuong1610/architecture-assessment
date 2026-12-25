'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ELK = require('elkjs');
const { layoutMaps, unionGraph, arrowId, CARD } = require('../media/git-maps.js');

const row = (id, status, onBase = true, onHead = true) => ({ id, title: id, status, onBase, onHead, hasChildren: false });
const arrow = (from, to, kind, base, head) => ({ from, to, kind, base, head, onBase: base !== undefined, onHead: head !== undefined });

test('both maps are laid out once, on the union of both sides: added and removed boxes and arrows all have a place', async () => {
  const rows = [row('web', 'changed'), row('api', 'removed', true, false), row('db', 'added', false, true)];
  const arrows = [arrow('web', 'api', 'http', 'removed', undefined), arrow('web', 'db', 'db', undefined, 'added')];
  assert.deepEqual(unionGraph(rows, arrows).edges.map(edge => edge.id), arrows.map(arrowId));
  const { positions, routes } = await layoutMaps(new ELK(), rows, arrows);
  assert.deepEqual([...positions.keys()].sort(), ['api', 'db', 'web']);
  for (const { width, height } of positions.values()) assert.deepEqual([width, height], [CARD.width, CARD.height]);
  // The two arrows leave one box that sits above the boxes they lead to, and no two boxes overlap.
  assert.ok(positions.get('web').y < positions.get('api').y && positions.get('web').y < positions.get('db').y);
  const boxes = [...positions.values()];
  for (const [index, a] of boxes.entries()) {
    for (const b of boxes.slice(index + 1)) {
      assert.ok(Math.abs(a.x - b.x) >= CARD.width || Math.abs(a.y - b.y) >= CARD.height, 'boxes do not overlap');
    }
  }
  assert.deepEqual([...routes.keys()].sort(), arrows.map(arrowId).sort());
});

test('boxes with no arrows are packed into a block instead of one long row', async () => {
  const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => row(id, 'unchanged'));
  const { positions } = await layoutMaps(new ELK(), rows, []);
  assert.ok(new Set([...positions.values()].map(box => Math.round(box.y))).size > 1);
});

test('the same union layout puts a box that is on both sides at one place', async () => {
  const rows = [row('x', 'changed'), row('y', 'unchanged')];
  const arrows = [arrow('x', 'y', 'http', 'unchanged', 'unchanged')];
  const first = await layoutMaps(new ELK(), rows, arrows);
  const swapped = await layoutMaps(new ELK(), rows.map(item => ({ ...item })), arrows);
  assert.deepEqual([...first.positions], [...swapped.positions]);
});

test('the graph above the maps fits its content: at least 120px, at most 35% of the viewport', () => {
  const css = fs.readFileSync(path.join(__dirname, '../media/git.css'), 'utf8');
  const rule = css.match(/\.git-graph-scroll \{([^}]*)\}/)[1];
  assert.match(rule, /min-height: 120px/);
  assert.match(rule, /max-height: 35vh/);
  assert.doesNotMatch(rule, /\bheight: clamp/);
});

test('boxes without arrows wrap into a grid under the connected ones instead of one long row', async () => {
  const rows = ['app', 'lib', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(id => row(id, 'changed'));
  const arrows = [arrow('app', 'lib', 'calls', 'unchanged', 'unchanged')];
  const { positions, routes } = await layoutMaps(new ELK(), rows, arrows);
  const boxes = [...positions.values()];
  const width = Math.max(...boxes.map(box => box.x + CARD.width)) - Math.min(...boxes.map(box => box.x));
  assert.equal(positions.size, 10);
  assert.ok(width <= CARD.width * 5, `too wide: ${width}`);
  const below = Math.max(positions.get('app').y, positions.get('lib').y) + CARD.height;
  for (const id of 'abcdefgh') assert.ok(positions.get(id).y >= below, id + ' sits under the connected boxes');
  for (const [index, a] of boxes.entries()) for (const b of boxes.slice(index + 1)) {
    assert.ok(Math.abs(a.x - b.x) >= CARD.width || Math.abs(a.y - b.y) >= CARD.height, 'boxes do not overlap');
  }
  assert.equal(routes.size, 1);
});
