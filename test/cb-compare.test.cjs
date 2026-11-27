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
  const edges = calls.map(([from, to, site, ...moreSites]) => [prefix + from[1], prefix + to[1], [site, ...moreSites]]);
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

test('a balanced two-way split dissolves the old box and forms both replacements', () => {
  const base = analysis([box('old', ['a', 'b', 'c', 'd'])]);
  const head = analysis([box('10', ['a', 'b']), box('2', ['c', 'd'])]);
  const result = diffAnalyses(base, head);
  assert.equal(result.baseToHead.has('old'), false);
  assert.equal(result.components.get('10').formation, 'formed');
  assert.equal(result.components.get('2').formation, 'formed');
  assert.equal(result.components.get(result.ghosts.get('old')).formation, 'dissolved');
});

test('unchanged method moves regroup both children and their parent on the unified map', () => {
  const base = analysis([box('root', [], [box('a', ['a1', 'a2', 'move']), box('b', ['b1', 'b2'])])]);
  const head = analysis([box('root', [], [box('a', ['a1', 'a2']), box('b', ['b1', 'b2', 'move'])])]);
  const result = diffAnalyses(base, head);
  assert.equal(result.components.get('root').status, 'regrouped');
  assert.deepEqual(result.components.get('root').reasons.map(reason => [reason.kind, reason.name]), [['child', 'a'], ['child', 'b']]);
  const location = ({ file, line, side }) => [file, line, side];
  assert.deepEqual(result.components.get('a').membership.movedOut.map(location), [['move.js', 2, 'base']]);
  assert.deepEqual(result.components.get('b').membership.movedIn.map(location), [['move.js', 2, 'head']]);
  assert.equal(composeComparison({ analysis: base }, { analysis: head }).nodes.find(node => node.id === 'cb:root').change.status, 'regrouped');
});

test('file comparisons mark unmatched components added and deleted with unverified source', () => {
  const keep = box('keep', ['a', 'b', 'c']);
  const base = analysis([box('root', [], [keep, box('gone', ['x'])])]);
  const head = analysis([box('root', [], [keep, box('new', ['z']), box('empty', [])])]);
  const result = composeComparison({ analysis: base }, { analysis: head });
  const change = id => result.nodes.find(node => node.id === 'cb:' + id).change;
  assert.equal(change('root').status, 'modified');
  for (const [id, expected] of [['new', 'added'], ['empty', 'added'], ['deleted:gone', 'deleted']]) {
    assert.equal(change(id).status, expected);
    assert.equal(change(id).source.status, 'content-unknown');
    assert.deepEqual(change(id).source.reasons, []);
  }
});

test('a dissolved component regroups and a moved method with content or hunk changes modifies matched boxes', () => {
  const base = analysis([box('a', ['a1', 'a2', 'move']), box('b', ['b1', 'b2']), box('dissolved', ['x', 'y', 'z'])]);
  const tree = [box('a', ['a1', 'a2']), box('b', ['b1', 'b2', 'move']), box('new-x', ['x']), box('new-y', ['y']), box('new-z', ['z'])];
  const result = diffAnalyses(base, analysis(tree));
  const dissolved = result.components.get(result.ghosts.get('dissolved'));
  assert.equal(dissolved.status, 'regrouped');
  assert.equal(dissolved.formation, 'dissolved');
  assert.deepEqual(dissolved.membership.movedOut.map(reason => reason.file), ['x.js', 'y.js', 'z.js']);
  for (const result of [
    diffAnalyses(base, analysis(tree, { hashes: { move: 'edited' } })),
    diffAnalyses(base, analysis(tree), { changedLines: new Map([['move.js', { before: [[3, 4]], after: [] }]]) })
  ]) {
    for (const id of ['a', 'b']) {
      assert.equal(result.components.get(id).status, 'modified');
      assert.equal(result.components.get(id).source.reasons[0].kind, 'changed');
      assert.equal(result.components.get(id).membership[id === 'a' ? 'movedOut' : 'movedIn'][0].file, 'move.js');
    }
  }
});

test('added and deleted components are explained, and ghosts attach to a matched parent or the root', () => {
  const base = analysis([box('p', [], [box('keep', ['a', 'b', 'c']), box('gone', ['x'])]), box('gone-root', ['y'])]);
  const head = analysis([box('p', [], [box('keep', ['a', 'b', 'c']), box('new', ['z'])])]);
  const changedFiles = [{ status: 'D', path: 'x.js' }, { status: 'D', path: 'y.js' }, { status: 'A', path: 'z.js' }];
  const diff = diffAnalyses(base, head, { changedFiles });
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
  assert.equal(result.components.get('new').status, 'regrouped');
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

test('relations follow matched endpoints and method pairs, retaining deleted relations', () => {
  const base = analysis([box('a', ['a']), box('b', ['b']), box('c', ['c'])], { calls: [
    [['a', 'a'], ['b', 'b'], [4, 1]], [['b', 'b'], ['c', 'c'], [5, 1]], [['c', 'c'], ['a', 'a'], [6, 1]]
  ] });
  const head = analysis([box('x', ['a']), box('y', ['b']), box('z', ['c'])], { prefix: 'new:', calls: [
    [['x', 'a'], ['y', 'b'], [4, 1]], [['y', 'b'], ['z', 'c'], [5, 1]], [['z', 'c'], ['y', 'b'], [6, 1]]
  ] });
  const compare = diffAnalyses(base, head);
  assert.deepEqual(Object.fromEntries(compare.relations.map(({ from, to, status }) => [from + to, status])),
    { xy: 'unchanged', yz: 'unchanged', zy: 'added', zx: 'deleted' });
  const model = composeComparison({ analysis: base }, { analysis: head });
  const changes = visibleGraph(model, { mode: 'changes' });
  assert.deepEqual(changes.edges.map(edge => edge.change.status).sort(), ['added', 'deleted']);
  const deletion = changes.edges.find(edge => edge.change.status === 'deleted');
  assert.equal(deletion.sites[0].revisionSide, 'base');
  assert.equal(deletion.change.reasons[0].file, 'c.js');
  assert.equal(visibleGraph(model, { mode: 'changes', selectedIds: ['cb:x'] }).edges.length, 3);
});

test('removed runtime flows stay visible in Changes with historical evidence and a ghost endpoint', () => {
  const parsed = parseAnalysis(runtimeFixture);
  const base = { analysis: parsed, model: runtimeModel };
  const store = runtimeId('store');
  const model = { ...runtimeModel, nodes: runtimeModel.nodes.filter(node => node.id !== store),
    edges: runtimeModel.edges.filter(edge => edge.to !== store) };
  const lines = new Map([['api/routes.js', { before: [[9, 9]], after: [] }]]);
  const comparison = composeComparison(base, { analysis: parsed, model }, lines);
  assert.equal(comparison.nodes.find(node => node.id === store).change.status, 'deleted');
  const flow = visibleGraph(comparison, { mode: 'changes' }).edges.find(edge => edge.to === store);
  assert.equal(flow.change.status, 'deleted');
  assert.equal(flow.evidence[0].revisionSide, 'base');
});

test('rolls additions and deletions up through unmatched parents on both comparison layers', () => {
  const base = analysis([box('old', [], [box('old-child', ['gone'])])]);
  const head = analysis([box('new', [], [box('new-child', ['added'])])]);
  const lines = new Map([['added.js', { before: [], after: [[1, 8]] }],
    ['gone.js', { before: [[1, 8]], after: [] }]]);
  const diff = diffAnalyses(base, head, { changedLines: lines });
  assert.equal(diff.components.get('new').status, 'added');
  assert.equal(diff.components.get(diff.ghosts.get('old')).status, 'deleted');
  assert.equal(diff.components.get(diff.ghosts.get('old-child')).parent, diff.ghosts.get('old'));
  const unified = composeComparison({ analysis: base }, { analysis: head }, lines);
  assert.equal(unified.nodes.find(node => node.id === 'cb:new').change.status, 'added');
  const old = unified.nodes.find(node => node.id === 'cb:deleted:old');
  assert.equal(old.change.status, 'deleted');
  assert.deepEqual(old.children, ['cb:deleted:old-child']);
});

test('missing method hashes do not assert unchanged content for a moved method', () => {
  const base = analysis([box('a', ['a1', 'a2', 'm']), box('b', ['b1', 'b2'])], { hashes: { m: '' } });
  const head = analysis([box('a', ['a1', 'a2']), box('b', ['b1', 'b2', 'm'])]);
  const diff = diffAnalyses(base, head);
  for (const id of ['a', 'b']) {
    const component = diff.components.get(id);
    assert.equal(component.status, 'regrouped');
    assert.equal(component.source.status, 'content-unknown');
    assert.equal(component.source.unknownCount, 1);
    assert.ok(component.reasons.some(reason => reason.kind === 'content-unknown'));
  }
});

test('a clean split records dissolution and formation even when all method hashes are missing', () => {
  const options = { hashes: { a: '', b: '', c: '' } };
  const base = analysis([box('old', ['a', 'b', 'c'])], options);
  const head = analysis([box('first', ['a']), box('second', ['b']), box('third', ['c'])], options);
  const { components, ghosts } = diffAnalyses(base, head);
  const old = components.get(ghosts.get('old'));
  assert.equal(old.status, 'regrouped');
  assert.equal(old.formation, 'dissolved');
  assert.deepEqual(old.membership.movedOut.map(({ file, line, side }) => [file, line, side]),
    [['a.js', 2, 'base'], ['b.js', 2, 'base'], ['c.js', 2, 'base']]);
  for (const id of ['first', 'second', 'third']) {
    assert.equal(components.get(id).formation, 'formed');
    assert.equal(components.get(id).status, 'regrouped');
    assert.equal(components.get(id).source.status, 'content-unknown');
  }
});

test('a method omitted by an export from a byte-identical file is a coverage difference', () => {
  const base = analysis([box('group', ['a', 'b'])]);
  const head = analysis([box('group', ['a'])]);
  base.files.get('b.js').contentHash = 'same';
  head.files.set('b.js', { contentHash: 'same', methods: [] });
  const group = diffAnalyses(base, head).components.get('group');
  assert.equal(group.status, 'content-unknown');
  assert.equal(group.membership.indexedOut[0].file, 'b.js');
  assert.equal(group.source.reasons.some(reason => reason.kind === 'removed'), false);
});

test('parent and sole child are matched only within corresponding scopes', () => {
  const base = analysis([box('2', [], [box('1', ['f'])])]);
  const head = analysis([box('3', [], [box('2', ['f'])])]);
  assert.deepEqual([...diffAnalyses(base, head).baseToHead], [['2', '3'], ['1', '2']]);
});

test('verified file renames preserve method and component identity', () => {
  const base = analysis([box('old', ['f'])]);
  const head = analysis([box('new', ['f'])]);
  head.files.set('renamed.js', head.files.get('f.js'));
  head.files.delete('f.js');
  head.methods.get('f').file = 'renamed.js';
  head.components.get('new').files = ['renamed.js'];
  const result = diffAnalyses(base, head, { changedFiles: [{ status: 'R', from: 'f.js', path: 'renamed.js' }] });
  assert.equal(result.baseToHead.get('old'), 'new');
  assert.equal(result.components.get('new').status, 'unchanged');
});

test('a call shifted by inserted Git lines is unchanged', () => {
  const tree = [box('a', ['a']), box('b', ['b'])];
  const aCall = line => ({ calls: [[['a', 'a'], ['b', 'b'], [line, 1]]] });
  const base = analysis(tree, aCall(4));
  const head = analysis(tree, aCall(6));
  const result = diffAnalyses(base, head, { changedLines: new Map([['a.js', { before: [], after: [[1, 2]] }]]) });
  assert.equal(result.relations[0].status, 'unchanged');
  assert.deepEqual(result.relations[0].reasons, []);
});

test('merging boxes with the same method edge marks a disappearing relation as regrouped', () => {
  const base = analysis([box('a', ['a']), box('b', ['b'])], { calls: [[['a', 'a'], ['b', 'b'], [4, 1]]] });
  const head = analysis([box('merged', ['a', 'b'])], { calls: [[['merged', 'a'], ['merged', 'b'], [4, 1]]] });
  head.relations = [];
  const result = diffAnalyses(base, head);
  assert.equal(result.relations[0].status, 'regrouped');
  assert.equal(result.relations[0].reasons[0].file, 'a.js');
});

test('a Git rename preserves module-qualified method and call identities', () => {
  const oldMethod = 'old_dir.feature.run';
  const newMethod = 'new_dir.renamed.run';
  const base = analysis([box('old', [oldMethod]), box('callee', ['g'])],
    { calls: [[['old', oldMethod], ['callee', 'g'], [4, 1]]] });
  const head = analysis([box('renamed', [newMethod]), box('callee', ['g'])],
    { calls: [[['renamed', newMethod], ['callee', 'g'], [4, 1]]] });
  function setPath(analysis, box, method, file) {
    const syntheticPath = method + '.js';
    analysis.files.set(file, analysis.files.get(syntheticPath));
    analysis.files.delete(syntheticPath);
    analysis.methods.get(method).file = file;
    analysis.components.get(box).files = [file];
    const [edge] = analysis.edges;
    edge.from.file = edge.sites[0].file = file;
  }
  setPath(base, 'old', oldMethod, 'old_dir/feature.py');
  setPath(head, 'renamed', newMethod, 'new_dir/renamed.py');
  const diff = diffAnalyses(base, head, { changedFiles: [
    { status: 'R', from: 'old_dir/feature.py', path: 'new_dir/renamed.py' }
  ] });
  assert.equal(diff.baseToHead.get('old'), 'renamed');
  assert.equal(diff.components.get('renamed').status, 'unchanged');
  assert.equal(diff.relations[0].status, 'unchanged');
});

test('a split with newly added code keeps grouping and source changes independent', () => {
  const base = analysis([box('old', ['a', 'b', 'c', 'd'])]);
  const head = analysis([box('first', ['a', 'b', 'c', 'new']), box('second', ['d'])]);
  const diff = diffAnalyses(base, head, { changedFiles: [{ status: 'A', path: 'new.js' }] });
  assert.equal(diff.baseToHead.has('old'), false);
  assert.equal(diff.components.get('first').formation, 'formed');
  assert.equal(diff.components.get('first').status, 'regrouped');
  assert.deepEqual(diff.components.get('first').source.reasons.map(({ kind, file }) => [kind, file]), [['added', 'new.js']]);
});

test('an edited line with the same call pair and site does not by itself change a relation', () => {
  const tree = [box('a', ['a']), box('b', ['b'])];
  const options = { calls: [[['a', 'a'], ['b', 'b'], [4, 1]]] };
  const changedLines = new Map([['a.js', { before: [[4, 4]], after: [[4, 4]] }]]);
  assert.equal(diffAnalyses(analysis(tree, options), analysis(tree, options), { changedLines }).relations[0].status, 'unchanged');
});

test('a matched component with different file-only membership cannot claim unchanged', () => {
  const base = analysis([box('group', ['f'])]);
  const head = analysis([box('group', ['f'])]);
  head.components.get('group').files.push('also-indexed.js');
  const component = diffAnalyses(base, head).components.get('group');
  assert.equal(component.status, 'content-unknown');
  assert.deepEqual(component.membership.filesIn.map(reason => reason.file), ['also-indexed.js']);
});

test('an inferred pair with no call site does not hide a newly observed call', () => {
  const tree = [box('a', ['a']), box('b', ['b'])];
  const aCall = { calls: [[['a', 'a'], ['b', 'b'], [4, 1]]] };
  const base = analysis(tree, aCall);
  base.relations[0].isStatic = false;
  for (const edge of [...base.edges, ...base.relations[0].keyEdges]) edge.sites = [];
  const head = analysis(tree, aCall);
  const changedLines = new Map([['a.js', { before: [], after: [[4, 4]] }]]);
  const [relation] = diffAnalyses(base, head, { changedLines }).relations;
  assert.equal(relation.status, 'modified');
  assert.deepEqual(relation.reasons.map(({ kind, side, file, line }) => [kind, side, file, line]),
    [['added', 'head', 'a.js', 4]]);
  const comparison = composeComparison({ analysis: base }, { analysis: head }, changedLines);
  assert.equal(comparison.relations[0].projections[0].change.status, 'modified');
});

test('a new call site on a surviving method pair cites its Git line after translation', () => {
  const tree = [box('a', ['a']), box('b', ['b'])];
  const at = (...sites) => analysis(tree, { calls: [[['a', 'a'], ['b', 'b'], ...sites]] });
  const base = at([4, 1]);
  const head = at([6, 1], [7, 4]);
  for (const [left, right, before, after, kind, side] of [
    [base, head, [], [[1, 2], [7, 7]], 'added', 'head'],
    [head, base, [[1, 2], [7, 7]], [], 'removed', 'base']
  ]) {
    const changedLines = new Map([['a.js', { before, after }]]);
    const result = diffAnalyses(left, right, { changedLines });
    const comparison = composeComparison({ analysis: left }, { analysis: right }, changedLines);
    for (const change of [result.relations[0], comparison.relations[0].projections[0].change]) {
      assert.equal(change.status, 'modified');
      assert.deepEqual(change.reasons.map(reason => [reason.kind, reason.side, reason.file, reason.line]),
        [[kind, side, 'a.js', 7]]);
    }
  }
});

test('an unexplained call site on a surviving pair leaves the relation content unknown', () => {
  const tree = [box('a', ['a']), box('b', ['b'])];
  const base = analysis(tree, { calls: [[['a', 'a'], ['b', 'b'], [4, 1]]] });
  for (const site of [[5, 1], [4, 4]]) {
    const head = analysis(tree, { calls: [[['a', 'a'], ['b', 'b'], [4, 1], site]] });
    const changedLines = new Map([['a.js', { before: [[2, 2]], after: [[2, 2]] }]]);
    for (const options of [undefined, { changedLines }]) {
      const [relation] = diffAnalyses(base, head, options).relations;
      assert.equal(relation.status, 'content-unknown');
      assert.equal(relation.reasons[0].kind, 'content-unknown');
    }
  }
});

test('call site comparison keeps multiplicity without counting key-edge declarations as new sites', () => {
  const tree = [box('a', ['a']), box('b', ['b'])];
  const base = analysis(tree, { calls: [[['a', 'a'], ['b', 'b'], [4, 1]]] });
  const head = analysis(tree, { calls: [[['a', 'a'], ['b', 'b'], [4, 1], [4, 1]]] });
  // The pair appears in both the static members and the separately declared key edges.
  const changedLines = new Map([['a.js', { before: [[4, 4]], after: [[4, 4]] }]]);
  const relation = diffAnalyses(base, head, { changedLines }).relations[0];
  assert.equal(relation.status, 'modified');
  assert.deepEqual(relation.reasons.map(({ kind, side, file, line }) => [kind, side, file, line]),
    [['added', 'head', 'a.js', 4]]);
});

test('an indexed method in a modified file needs Git evidence covering its whole span', () => {
  const absent = analysis([box('group', ['a', 'b'])]);
  const present = analysis([box('group', ['a', 'b', 'method'])]);
  absent.files.set('method.js', { contentHash: 'before', methods: [] });
  present.files.get('method.js').contentHash = 'after';
  const changedFiles = [{ status: 'M', path: 'method.js' }];
  for (const [base, head, field, kind, side] of [
    [absent, present, 'after', 'added', 'head'], [present, absent, 'before', 'removed', 'base']
  ]) {
    for (const [range, expected] of [[[4, 5], 'content-unknown'], [[2, 8], 'modified']]) {
      const changedLines = new Map([['method.js', { before: [], after: [], [field]: [range] }]]);
      const { status, source } = diffAnalyses(base, head, { changedLines, changedFiles }).components.get('group');
      assert.equal(status, expected);
      assert.equal(source.unknownCount, expected === 'content-unknown' ? 1 : 0);
      assert.deepEqual(source.reasons.map(reason => [reason.kind, reason.side, reason.file, reason.line]),
        expected === 'modified' ? [[kind, side, 'method.js', 2]] : []);
    }
  }
});
