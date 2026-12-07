'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { paneRows, changedArrows, explainComparison } = require('../media/git-panes.js');

const node = (id, title, level, children = []) => ({ id, title, role: title + ' role', kind: 'service', level, children });
const baseNodes = [node('a', 'Frontend', 0, ['a1']), node('b', 'API', 0), node('c', 'Queue', 0), node('a1', 'Pages', 1)];
const headNodes = [node('a', 'Frontend', 0, ['a1', 'a2']), node('b', 'API', 0), node('d', 'Database', 0),
  node('a1', 'Pages', 1), node('a2', 'Widgets', 1)];
const overlayBoxes = {
  a: { status: 'changed', text: 'Changed: 2 files' }, c: { status: 'removed', text: 'Removed' },
  d: { status: 'added', text: 'Added' }, a2: { status: 'added', text: 'Added' }
};

test('both sides share one row per box: kept boxes line up, added ones sit on the right only, removed on the left only', () => {
  const rows = paneRows({ baseNodes, nodes: headNodes, overlayBoxes });
  assert.deepEqual(rows.map(row => [row.id, row.status, row.onBase, row.onHead]), [
    ['a', 'changed', true, true], ['b', 'unchanged', true, true], ['d', 'added', false, true], ['c', 'removed', true, false]
  ]);
  assert.equal(rows[0].text, 'Changed: 2 files');
  assert.equal(rows[0].hasChildren, true);
  assert.equal(rows[1].hasChildren, false);
});

test('an added box takes the place right after the box before it on the head side', () => {
  const rows = paneRows({ baseNodes: [node('x', 'X', 0), node('y', 'Y', 0)],
    nodes: [node('x', 'X', 0), node('n', 'New', 0), node('y', 'Y', 0)], overlayBoxes: { n: { status: 'added' } } });
  assert.deepEqual(rows.map(row => row.id), ['x', 'n', 'y']);
  const first = paneRows({ baseNodes: [node('x', 'X', 0)], nodes: [node('n', 'New', 0), node('x', 'X', 0)], overlayBoxes: {} });
  assert.deepEqual(first.map(row => row.id), ['n', 'x']);
});

test('a scope shows the boxes inside one box, on both sides', () => {
  const rows = paneRows({ baseNodes, nodes: headNodes, overlayBoxes, scope: 'a' });
  assert.deepEqual(rows.map(row => [row.id, row.status]), [['a1', 'unchanged'], ['a2', 'added']]);
});

test('a box that exists on both sides but is not in the diff reads as unchanged; moved and unanalysed keep their status', () => {
  const rows = paneRows({ baseNodes: [node('m', 'M', 0), node('u', 'U', 0)], nodes: [node('m', 'M', 0), node('u', 'U', 0)],
    overlayBoxes: { m: { status: 'moved', text: 'Moved' }, u: { status: 'unanalysed', text: 'Changed, not analysed' } } });
  assert.deepEqual(rows.map(row => row.status), ['moved', 'unanalysed']);
});

const flows = [
  { from: 'a', to: 'b', kind: 'http', label: 'Calls', status: 'removed' },
  { from: 'a2', to: 'd', kind: 'db', label: 'Reads', status: 'added' },
  { from: 'a1', to: 'a2', kind: 'imports', label: 'Imports', status: 'added' },
  { from: 'b', to: 'd', kind: 'db', label: 'Stores', status: 'relabelled' }
]

test('changed arrows are lifted to the boxes on show and dropped when they stay inside one box', () => {
  const rows = paneRows({ baseNodes, nodes: headNodes, overlayBoxes });
  const arrows = changedArrows({ flows, rows, baseNodes, nodes: headNodes });
  assert.deepEqual(arrows.map(arrow => [arrow.fromTitle, arrow.toTitle, arrow.status]),
    [['Frontend', 'API', 'removed'], ['Frontend', 'Database', 'added'], ['API', 'Database', 'relabelled']]);
});

test('the meaning line names both sides, the commit distance, the counts and where to look', () => {
  const rows = paneRows({ baseNodes, nodes: headNodes, overlayBoxes });
  const text = explainComparison({ left: 'main', right: 'feat/x', ahead: 12, behind: 0, rows, arrows: 4, files: 9 });
  assert.equal(text, 'Left is main, right is feat/x (12 commits ahead). 1 box added, 1 removed, 1 changed; 4 arrows changed. Coloured boxes are where the change happens.');
});

test('the meaning line says when the left branch has moved on, and when nothing architectural changed', () => {
  const unchanged = paneRows({ baseNodes: [node('x', 'X', 0)], nodes: [node('x', 'X', 0)], overlayBoxes: {} });
  assert.equal(explainComparison({ left: 'main', right: 'feat/x', ahead: 1, behind: 3, rows: unchanged, arrows: 0, files: 2, fork: 'abc1234' }),
    'Left is main as it was where feat/x branched off (abc1234); main has 3 newer commits that right does not include. Right is feat/x (1 commit ahead). Nothing changed in the architecture at this level: no box or arrow was added, removed or changed. 2 files differ.');
  assert.equal(explainComparison({ left: 'a', right: 'b', ahead: 0, behind: 0, rows: unchanged, arrows: 0, files: 0 }),
    'Left is a, right is b (0 commits ahead). Nothing changed in the architecture at this level: no box or arrow was added, removed or changed.');
  const scoped = explainComparison({ left: 'a', right: 'b', ahead: 2, behind: 0, rows: paneRows({ baseNodes, nodes: headNodes, overlayBoxes, scope: 'a' }),
    arrows: 1, files: 3, scopeTitle: 'Frontend' });
  assert.equal(scoped, 'Left is a, right is b (2 commits ahead). Inside Frontend: 1 box added; 1 arrow changed. Coloured boxes are where the change happens.');
});
