'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { diffAnalyses } = require('../src/cb-compare.cjs');
const { composeComparison } = require('../src/unified-compare.cjs');
const { visibleGraph } = require('../src/unified-model.cjs');
const { analysis: runtimeFixture, model: runtimeModel, runtimeId } = require('./fixtures/unified-map.cjs');

const box = (id, members, children = [], name = id) => ({ component_id: id, name, description: '',
  can_expand: children.length > 0, key_entities: [], file_methods: members, components: children, components_relations: [] });

function analysis(components, { prefix = '', hashes = {}, calls = [] } = {}) {
  const methods = new Set();
  const identify = component => {
    const { file_methods, components } = component;
    file_methods.forEach(name => methods.add(name));
    return { ...component, file_methods: file_methods.map(name => prefix + name), components: components.map(identify) };
  };
  const tree = components.map(identify);
  const entries = [...methods].map(name => [name + '.js', { methods: {
    [name]: [2, 8, 'FUNCTION', hashes[name] ?? 'stable', prefix + name]
  } }]);
  const edges = calls.map(([from, to, site]) => [prefix + from[1], prefix + to[1], [site]]);
  const relations = calls.map(([from, to]) => ({ src_id: from[0], dst_id: to[0],
    relation: 'calls', is_static: true, key_edges: [[prefix + from[1], prefix + to[1]]] }));
  return parseAnalysis({ metadata: { format_version: 'v1', file_coverage_summary: {} }, description: '',
    files: Object.fromEntries(entries), components: tree, components_relations: relations, edges });
}

test('rename alone preserves identity across changed component and method IDs', () => {
  const base = analysis([box('1', ['f'], [], 'Previous')]);
  const head = analysis([box('7', ['f'], [], 'Current')], { prefix: 'new:' });
  const diff = diffAnalyses(base, head);
  assert.deepEqual([...diff.baseToHead], [['1', '7']]);
  assert.equal(diff.components.size, 1);
  assert.equal(diff.components.get('7').status, 'unchanged');
  assert.equal(diff.components.get('7').renamedFrom, 'Previous');
});

test('a one-to-one split matches the strongest member overlap, then orders ties by id', () => {
  const base = analysis([box('old', ['a', 'b', 'c', 'd'])]);
  const head = analysis([box('10', ['a', 'b']), box('2', ['c', 'd'])]);
  const result = diffAnalyses(base, head);
  assert.equal(result.baseToHead.get('old'), '2');
  assert.equal(result.components.get('10').status, 'added');
  assert.equal(result.components.get('2').status, 'modified');
  assert.deepEqual(result.components.get('2').reasons.map(({ kind, name, side, detail }) => [kind, name, side, detail]),
    [['removed', 'a', 'base', 'Method moved out of this component'],
      ['removed', 'b', 'base', 'Method moved out of this component']]);
});

test('a method moved between children modifies both components and rolls up without fabricating a parent method change', () => {
  const base = analysis([box('root', [], [box('a', ['a1', 'a2', 'move']), box('b', ['b1', 'b2'])])]);
  const head = analysis([box('root', [], [box('a', ['a1', 'a2']), box('b', ['b1', 'b2', 'move'])])]);
  const result = diffAnalyses(base, head);
  assert.equal(result.components.get('root').status, 'modified');
  assert.deepEqual(result.components.get('root').reasons.map(reason => [reason.kind, reason.name]), [['child', 'a'], ['child', 'b']]);
  assert.deepEqual(result.components.get('a').reasons.map(({ kind, file, line, side }) => [kind, file, line, side]),
    [['removed', 'move.js', 2, 'base']]);
  assert.deepEqual(result.components.get('b').reasons.map(({ kind, file, line, side }) => [kind, file, line, side]),
    [['added', 'move.js', 2, 'head']]);
});

test('added and deleted components are explained, and ghosts attach to a matched parent or the root', () => {
  const base = analysis([box('p', [], [box('keep', ['a', 'b', 'c']), box('gone', ['x'])]), box('gone-root', ['y'])]);
  const head = analysis([box('p', [], [box('keep', ['a', 'b', 'c']), box('new', ['z'])])]);
  const diff = diffAnalyses(base, head);
  const ghost = diff.components.get(diff.ghosts.get('gone'));
  assert.equal(diff.baseToHead.get('p'), 'p');
  assert.equal(ghost.parent, 'p');
  assert.equal(ghost.status, 'deleted');
  assert.equal(ghost.reasons[0].file, 'x.js');
  assert.ok(diff.components.get('p').children.includes(ghost.id));
  assert.equal(diff.components.get('p').status, 'modified');
  assert.ok(diff.roots.includes(diff.ghosts.get('gone-root')));
  assert.equal(diff.components.get('new').status, 'added');
  assert.equal(diff.components.get('new').reasons[0].file, 'z.js');
});

test('file sets match when method membership is unavailable on one side', () => {
  const base = analysis([box('old', ['f'])]);
  base.components.get('old').methods = [];
  const result = diffAnalyses(base, analysis([box('new', ['f'])]));
  assert.equal(result.baseToHead.get('old'), 'new');
  assert.equal(result.components.get('new').status, 'modified');
});

test('content hash changes and overlapping Git hunks retain the correct revision and source line', () => {
  const base = analysis([box('a', ['a', 'b', 'c'])], { hashes: { b: '', c: '' } });
  const head = analysis([box('a', ['a', 'b', 'c'])], { hashes: { a: 'change', b: '', c: '' } });
  const changedLines = new Map([['b.js', { before: [], after: [[1, 1], [6, 7]] }],
    ['c.js', { before: [[8, 8]], after: [[9, 10]] }]]);
  const { reasons } = diffAnalyses(base, head, { changedLines }).components.get('a');
  assert.deepEqual(reasons.map(({ kind, file, line, side }) => [kind, file, line, side]),
    [['changed', 'a.js', 2, 'head'], ['changed', 'b.js', 6, 'head'], ['changed', 'c.js', 8, 'base']]);
});

test('relations follow matched endpoint identities and compare call-site sets, retaining deleted relations', () => {
  const base = analysis([box('a', ['a']), box('b', ['b']), box('c', ['c'])], { calls: [
    [['a', 'a'], ['b', 'b'], [4, 1]], [['b', 'b'], ['c', 'c'], [5, 1]], [['c', 'c'], ['a', 'a'], [6, 1]]
  ] });
  const head = analysis([box('x', ['a']), box('y', ['b']), box('z', ['c'])], { prefix: 'new:', calls: [
    [['x', 'a'], ['y', 'b'], [4, 1]], [['y', 'b'], ['z', 'c'], [5, 4]], [['z', 'c'], ['y', 'b'], [6, 1]]
  ] });
  const compare = diffAnalyses(base, head);
  assert.deepEqual(Object.fromEntries(compare.relations.map(({ from, to, status }) => [from + to, status])),
    { xy: 'unchanged', yz: 'modified', zy: 'added', zx: 'deleted' });
  const model = composeComparison({ analysis: base }, { analysis: head });
  const changes = visibleGraph(model, { mode: 'changes' });
  assert.deepEqual(changes.edges.map(edge => edge.change.status).sort(), ['added', 'deleted', 'modified']);
  const deletion = changes.edges.find(edge => edge.change.status === 'deleted');
  assert.equal(deletion.sites[0].revisionSide, 'base');
  assert.equal(deletion.change.reasons[0].file, 'c.js');
  assert.equal(visibleGraph(model, { mode: 'changes', selectedIds: ['cb:x'] }).edges.length, 4);
});

test('removed runtime flows stay visible in Changes with historical evidence and a ghost endpoint', () => {
  const parsed = parseAnalysis(runtimeFixture);
  const base = { analysis: parsed, model: runtimeModel };
  const store = runtimeId('store');
  const model = { ...runtimeModel, nodes: runtimeModel.nodes.filter(node => node.id !== store),
    edges: runtimeModel.edges.filter(edge => edge.to !== store) };
  const comparison = composeComparison(base, { analysis: parsed, model });
  assert.equal(comparison.nodes.find(node => node.id === store).change.status, 'deleted');
  const flow = visibleGraph(comparison, { mode: 'changes' }).edges.find(edge => edge.to === store);
  assert.equal(flow.change.status, 'deleted');
  assert.equal(flow.evidence[0].revisionSide, 'base');
});
