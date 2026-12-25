'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { paneRows, mapEdges, explainComparison, forecastRows } = require('../media/git-panes.js');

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
// The right side's arrows: the unchanged ones, the added ones and the relabelled one. Removed arrows are only in the flows.
const edges = [
  { from: 'a', to: 'b', kind: 'ws', label: 'Streams' },
  { from: 'a2', to: 'd', kind: 'db', label: 'Reads' },
  { from: 'a1', to: 'a2', kind: 'imports', label: 'Imports' },
  { from: 'b', to: 'd', kind: 'db', label: 'Stores' }
]
const summarise = list => list.map(edge => [edge.fromTitle, edge.toTitle, edge.kind, edge.base, edge.head])

test('map arrows are the union of both sides, lifted to the boxes on show; arrows inside one box are not drawn', () => {
  const rows = paneRows({ baseNodes, nodes: headNodes, overlayBoxes });
  const arrows = mapEdges({ edges, flows, rows, baseNodes, nodes: headNodes });
  assert.deepEqual(summarise(arrows), [
    ['Frontend', 'API', 'ws', 'unchanged', 'unchanged'],
    ['Frontend', 'Database', 'db', undefined, 'added'],
    ['API', 'Database', 'db', 'relabelled', 'relabelled'],
    ['Frontend', 'API', 'http', 'removed', undefined]
  ]);
  // Added arrows exist on the right only, removed ones on the left only; the arrow between Widgets and Pages stays inside Frontend.
  assert.deepEqual(arrows.map(arrow => [arrow.onBase, arrow.onHead, arrow.changed]),
    [[true, true, false], [false, true, true], [true, true, true], [true, false, true]]);
});

test('an arrow that was not touched is drawn on both sides as unchanged', () => {
  const rows = paneRows({ baseNodes: [node('x', 'X', 0), node('y', 'Y', 0)], nodes: [node('x', 'X', 0), node('y', 'Y', 0)], overlayBoxes: {} });
  const arrows = mapEdges({ edges: [{ from: 'x', to: 'y', kind: 'http', label: 'Calls' }], flows: [], rows, baseNodes: [], nodes: [] });
  assert.deepEqual(arrows.map(arrow => [arrow.base, arrow.head, arrow.changed]), [['unchanged', 'unchanged', false]]);
});

test('deeper arrows that lift to the same pair and kind become one arrow, changed if any of them changed', () => {
  const nodes = [node('p', 'P', 0, ['p1', 'p2']), node('q', 'Q', 0, ['q1']), node('p1', 'P1', 1), node('p2', 'P2', 1), node('q1', 'Q1', 1)];
  const rows = paneRows({ baseNodes: nodes, nodes, overlayBoxes: {} });
  const arrows = mapEdges({ rows, baseNodes: nodes, nodes,
    edges: [{ from: 'p1', to: 'q1', kind: 'http' }, { from: 'p2', to: 'q1', kind: 'http' }],
    flows: [{ from: 'p2', to: 'q1', kind: 'http', status: 'added' }] });
  assert.equal(arrows.length, 1);
  assert.deepEqual([arrows[0].base, arrows[0].head, arrows[0].changed], ['unchanged', 'added', true]);
});

test('the meaning line names both sides, the commit distance, the counts and where to look', () => {
  const rows = paneRows({ baseNodes, nodes: headNodes, overlayBoxes });
  const text = explainComparison({ left: 'main', right: 'feat/x', ahead: 12, behind: 3, rows, arrows: 4, files: 9 });
  assert.equal(text, 'Left is main, right is feat/x (12 commits ahead, 3 behind). 1 box added, 1 removed, 1 changed; 4 arrows changed. Coloured boxes are where the change happens.');
});

test('the meaning line says when nothing architectural changed, and where it looked', () => {
  const unchanged = paneRows({ baseNodes: [node('x', 'X', 0)], nodes: [node('x', 'X', 0)], overlayBoxes: {} });
  assert.equal(explainComparison({ left: 'main', right: 'feat/x', ahead: 1, behind: 3, rows: unchanged, arrows: 0, files: 2 }),
    'Left is main, right is feat/x (1 commit ahead, 3 behind). Nothing changed in the architecture at this level: no box or arrow was added, removed or changed. 2 files differ.');
  assert.equal(explainComparison({ left: 'a', right: 'b', ahead: 0, behind: 0, rows: unchanged, arrows: 0, files: 0 }),
    'Left is a, right is b (0 commits ahead, 0 behind). Nothing changed in the architecture at this level: no box or arrow was added, removed or changed.');
  const scoped = explainComparison({ left: 'a', right: 'b', ahead: 2, behind: 0, rows: paneRows({ baseNodes, nodes: headNodes, overlayBoxes, scope: 'a' }),
    arrows: 1, files: 3, scopeTitle: 'Frontend' });
  assert.equal(scoped, 'Left is a, right is b (2 commits ahead, 0 behind). Inside Frontend: 1 box added; 1 arrow changed. Coloured boxes are where the change happens.');
  assert.doesNotMatch(scoped, /branched off/);
});

test('forecastRows draws the base map plus the forecast: changed and removed boxes keep their place, added ones appear on the right only', () => {
  const evidence = [{ file: 'docs/a.md', line: 3 }];
  const forecast = {
    boxes: [{ id: 'b', level: 0, status: 'changed', evidence, reason: 'tests import it' },
      { id: 'c', level: 0, status: 'removed', evidence, reason: 'docs drop it' },
      { newName: 'billing', level: 0, status: 'added', evidence, reason: 'docs name it' }],
    arrows: [{ from: 'a', to: 'billing', kind: 'call', status: 'added', evidence, reason: 'x' },
      { from: 'a', to: 'b', kind: 'call', status: 'removed', evidence, reason: 'y' }]
  };
  const { rows, arrows } = forecastRows({ baseNodes, baseEdges: [{ from: 'a', to: 'b', kind: 'call' }], forecast, scope: null });
  assert.deepEqual(rows.map(row => [row.id, row.status, row.onBase, row.onHead, !!row.forecast]), [
    ['a', 'unchanged', true, true, false], ['b', 'changed', true, true, true], ['c', 'removed', true, false, true],
    ['forecast:billing', 'added', false, true, true]]);
  assert.equal(rows[1].text, 'tests import it');
  assert.equal(rows[3].title, 'billing');
  assert.deepEqual(arrows.map(arrow => [arrow.from, arrow.to, arrow.base, arrow.head, arrow.forecast]),
    [['a', 'b', 'removed', undefined, true], ['a', 'forecast:billing', undefined, 'added', true]]);
});

test('forecastRows puts new level-1 boxes at the top level and inside a level-0 box, and nothing inside a deeper scope', () => {
  const forecast = { boxes: [{ newName: 'ledger', level: 1, status: 'added', evidence: [], reason: '' }], arrows: [] };
  const ids = scope => forecastRows({ baseNodes, forecast, scope }).rows.map(row => row.id);
  assert.ok(ids(null).includes('forecast:ledger'));
  assert.ok(ids('a').includes('forecast:ledger'));
  assert.ok(!ids('a1').includes('forecast:ledger'));
  assert.deepEqual(forecastRows({ baseNodes, forecast: undefined, scope: null }).rows.map(row => row.forecast), [undefined, undefined, undefined]);
});

test('a lone wrapper box is not a map: the top level shows what is inside it', () => {
  const { paneRows, forecastRows } = require('../media/git-panes.js');
  const node = (id, level, children = []) => ({ id, title: id, level, children });
  const base = [node('root', 0, ['src', 'docs']), node('src', 1, ['api']), node('docs', 1), node('api', 2)];
  const head = [node('root', 0, ['src', 'tests']), node('src', 1, ['api']), node('tests', 1), node('api', 2)];
  const rows = paneRows({ baseNodes: base, nodes: head, overlayBoxes: { src: { status: 'changed', text: 'Changed: 2 files' } } });
  assert.deepEqual(rows.map(row => [row.id, row.status]),
    [['src', 'changed'], ['tests', 'added'], ['docs', 'removed']]);
  assert.deepEqual(paneRows({ baseNodes: base, nodes: head, scope: 'src' }).map(row => row.id), ['api']);
  // A single box with nothing inside stays, so the map is never empty.
  assert.deepEqual(paneRows({ baseNodes: [node('root', 0)], nodes: [node('root', 0)] }).map(row => row.id), ['root']);
  const forecast = { boxes: [{ status: 'added', newName: 'worker', level: 1 }, { id: 'docs', status: 'changed', reason: 'plan' }], arrows: [] };
  assert.deepEqual(forecastRows({ baseNodes: base, forecast }).rows.map(row => row.id), ['src', 'docs', 'forecast:worker']);
});
