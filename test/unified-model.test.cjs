'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { composeUnified, visibleGraph } = require('../src/unified-model.cjs');
const fixture = require('./fixtures/unified-map.cjs');
const { box, runtimeId, site, flow } = fixture;
const web = runtimeId('web');
const api = runtimeId('api');
const store = runtimeId('store');
const user = runtimeId('user');
const outside = 'box:@cb-outside';
const shared = 'box:@cb-shared';
const handlers = 'cb:2.1';
const outer = 'cb:2.1.2';
const inner = 'cb:2.1.10';
const route = 'cb:2.2';
const options = (overrides = {}) => ({
  model: fixture.model, analysis: parseAnalysis(fixture.analysis), ...overrides
});
const edge = (graph, from, to, kind) =>
  graph.edges.find(edge => edge.from === from && edge.to === to && edge.kind === kind);

test('keeps maximal components under their runtime box and assigns split leaves by distinct files', () => {
  const unified = composeUnified(options());
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  assert.deepEqual(nodes.get(web).children, [handlers, 'cb:10']);
  assert.deepEqual(nodes.get(handlers).children, [outer, inner]);
  assert.equal(nodes.get(route).parent, api);
  assert.equal(nodes.has('cb:2'), false);
  const split = nodes.get('cb:10');
  assert.equal(split.parent, web);
  assert.equal(split.split, true);
  assert.deepEqual(split.files, ['api/model.js', 'web/a.js', 'web/b.js']);
  assert.equal(nodes.get(user).canExpand, false);
  assert.equal(nodes.get(store).canExpand, false);
});

test('groups components outside runtime folders without matching a partial path prefix', () => {
  const unified = composeUnified(options());
  const node = unified.nodes.find(node => node.id === shared);
  assert.equal(node.parent, null);
  assert.equal(node.title, 'Shared code');
  assert.equal(node.description, 'Called from the running system');
  assert.deepEqual(node.children, ['cb:11']);
  assert.deepEqual(node.files, ['tools/run.js', 'web-other/uncovered.js']);
  assert.equal(unified.nodes.some(node => node.id === outside), false);
});

test('files outside components under the no-calls group when no runtime box calls them', () => {
  const data = structuredClone(fixture.analysis);
  data.components_relations = data.components_relations.filter(row => row.dst_id !== '11');
  data.components.find(row => row.component_id === '2').components_relations = [];
  data.edges = data.edges.filter(row => row[1] !== 'run');
  const unified = composeUnified(options({ analysis: parseAnalysis(data) }));
  const node = unified.nodes.find(node => node.id === outside);
  assert.equal(node.title, 'No calls from the running system');
  assert.equal(node.description, 'Static analysis found no calls into this code from the apps and services');
  assert.deepEqual(node.children, ['cb:11']);
  assert.equal(unified.nodes.some(node => node.id === shared), false);
});

test('flattens a sole component under its runtime box and keeps relations visible', () => {
  const data = structuredClone(fixture.analysis);
  data.components = data.components.filter(row => row.component_id !== '10');
  data.components.find(row => row.component_id === '2').components
    .find(row => row.component_id === '2.1').key_entities.push({
      qualified_name: 'handlers', reference_file: 'web/handlers.js', reference_start_line: 4, reference_end_line: 12
    });
  data.components_relations.push({ src_id: '2.1', dst_id: '11', relation: 'bare', is_static: true, key_edges: [] });
  const unified = composeUnified(options({ analysis: parseAnalysis(data) }));
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  assert.equal(nodes.has(handlers), false);
  assert.deepEqual(nodes.get(web).children, [outer, inner]);
  assert.equal(nodes.get(outer).parent, web);
  assert.equal(nodes.get(web).componentDescription, 'Web handlers description');
  assert.deepEqual(nodes.get(web).keyEntities, [{
    qualifiedName: 'handlers', file: 'web/handlers.js', line: 4, endLine: 12
  }]);
  assert.notEqual(nodes.get(web).description, 'Web handlers description');
  const bare = unified.relations.find(row => row.label === 'bare');
  assert.deepEqual(bare.projections.map(({ from, to }) => [from, to]), [[web, 'cb:11']]);
  assert.equal(nodes.get(api).children.length, 1);
  assert.equal(nodes.get(route).parent, api);
});

test('counts the files and methods a runtime box owns', () => {
  const nodes = new Map(composeUnified(options()).nodes.map(node => [node.id, node]));
  assert.deepEqual(nodes.get(web).files, ['web/a.js', 'web/b.js', 'web/handlers.js']);
  assert.deepEqual(nodes.get(web).methods, ['a', 'b', 'inner', 'outer']);
  assert.deepEqual(nodes.get(api).files, ['api/model.js', 'api/routes.js']);
  assert.deepEqual(nodes.get(user).files, ['web/handlers.js']);
  assert.deepEqual(nodes.get(user).methods, []);
});

test('uses explicit shared-code membership and the most specific enclosing runtime folder', () => {
  const model = { ...fixture.model, nodes: [...fixture.model.nodes,
    box('.', 'service', 'Project'), box('@shared', 'folder', 'Shared code', ['tools/run.js', 'web-other/uncovered.js'])] };
  const unified = composeUnified(options({ model }));
  const parent = id => unified.nodes.find(node => node.id === id).parent;
  assert.equal(parent(handlers), web);
  assert.equal(parent('cb:11'), runtimeId('@shared'));
  assert.equal(unified.nodes.some(node => node.id === outside), false);
});

test('uses CodeBoarding roots directly when runtime detection is false', () => {
  const model = { ...fixture.model, meta: { runtimeDetected: false } };
  const unified = composeUnified(options({ model }));
  assert.deepEqual(visibleGraph(unified).nodes.map(node => node.id), ['cb:2', 'cb:10', 'cb:11']);
  assert.deepEqual(unified.flows, []);
  assert.equal(edge(visibleGraph(unified), 'cb:2', 'cb:11', 'calls').count, 2);
});

test('lifts to the deepest displayed endpoints and applies all three modes', () => {
  const unified = composeUnified(options());
  const collapsed = visibleGraph(unified);
  assert.ok(edge(collapsed, web, api, 'calls'));
  const expanded = [web, handlers];
  const same = visibleGraph(unified, { expanded, mode: 'same-level' });
  const focused = visibleGraph(unified, { expanded, selected: inner });
  const all = visibleGraph(unified, { expanded, selected: inner, mode: 'all' });
  assert.equal(edge(same, inner, api, 'calls'), undefined);
  assert.ok(edge(focused, inner, api, 'calls'));
  assert.equal(edge(focused, outer, api, 'calls'), undefined);
  assert.ok(edge(all, outer, api, 'calls'));
  assert.equal(edge(focused, inner, api, 'calls').id, edge(all, inner, api, 'calls').id);
  const compound = all.nodes.find(node => node.id === handlers);
  assert.equal(compound.parent, web);
  assert.equal(compound.expanded, true);
  assert.equal(visibleGraph(unified, { expanded: [handlers] }).nodes.some(node => node.id === inner), false);
});

test('deduplicates lifted calls, retaining labels, member refs, and call and definition sites', () => {
  const unified = composeUnified(options());
  const calls = edge(visibleGraph(unified), web, api, 'calls');
  assert.deepEqual(calls.labels, ['calls API', 'dispatches', 'documents endpoint']);
  assert.equal(calls.count, 3);
  assert.ok(calls.members.every(id => unified.relations.some(relation => relation.id === id)));
  assert.equal(calls.siteCount, 1);
  const [call] = calls.sites;
  assert.deepEqual([call.file, call.line, call.column, call.to.file, call.to.line], ['web/handlers.js', 7, 2, 'api/routes.js', 8]);
  assert.equal(calls.evidenceCount, 0);
});

test('keeps full runtime edge details in merged labels for the hover tooltip', () => {
  const model = { ...fixture.model, edges: [
    { ...flow('web', 'api', 'http', 'Check availability and then', [site('web/handlers.js', 5)]),
      detail: 'Check availability and then reserve seats' },
    flow('web', 'api', 'http', 'Submit order', [site('web/handlers.js', 35)])
  ] };
  const http = edge(visibleGraph(composeUnified(options({ model }))), web, api, 'http');
  assert.deepEqual(http.labels, ['Check availability and then reserve seats', 'Submit order']);
  assert.equal(http.label, 'Check availability and then reserve seats / Submit order');
});

test('focuses and numbers boundary edges when the selected box is expanded', () => {
  const unified = composeUnified(options());
  const graph = visibleGraph(unified, { expanded: [web, handlers], selected: web });
  const nestedCall = edge(graph, inner, api, 'calls');
  const response = edge(graph, api, inner, 'calls');
  assert.ok(nestedCall.number > 0);
  assert.ok(response.number > nestedCall.number);
  assert.equal(edge(graph, api, store, 'db').number, undefined);
});

test('attributes flow evidence within the evidenced runtime endpoint', () => {
  const unified = composeUnified(options());
  const graph = visibleGraph(unified, { expanded: [web, handlers, api], mode: 'all' });
  assert.deepEqual(edge(graph, inner, api, 'http').evidence, [site('web/handlers.js', 5)]);
  assert.deepEqual(edge(graph, handlers, api, 'http').evidence, [site('web/handlers.js', 35)]);
  assert.deepEqual(edge(graph, route, store, 'db').evidence, [site('api/routes.js', 9)]);
  assert.deepEqual(edge(graph, user, outer, 'runs').evidence, [site('web/handlers.js', 2)]);
  assert.equal(edge(visibleGraph(unified), web, api, 'http').evidenceCount, 2);
});

test('projects a two-sided HTTP flow to the caller and route components when both are visible', () => {
  const caller = { ...site('web/handlers.js', 5), side: 'from' };
  const handler = { ...site('api/routes.js', 8), side: 'to' };
  const missingLine = { file: 'api/routes.js', side: 'to' };
  for (const target of [handler, site(handler.file, handler.line)]) {
    const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'HTTP /items', [caller, target, missingLine])] };
    const unified = composeUnified(options({ model }));
    const expanded = visibleGraph(unified, { expanded: [web, handlers, api], selected: api });
    assert.deepEqual(expanded.edges.filter(({ kind }) => kind === 'http').map(({ from, to }) => [from, to]), [[inner, route]]);
    assert.deepEqual(edge(expanded, inner, route, 'http').evidence, [missingLine, handler, caller]);
    assert.deepEqual(edge(visibleGraph(unified), web, api, 'http').evidence, [missingLine, handler, caller]);
  }
});

test('keeps HTTP on the target frame when the target evidence has no line or is marked as source', () => {
  const caller = site('web/handlers.js', 5);
  for (const target of [{ file: 'api/routes.js', side: 'to' }, { ...site('api/routes.js', 8), side: 'from' }]) {
    const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'HTTP /items', [caller, target])] };
    const unified = composeUnified(options({ model }));
    const graph = visibleGraph(unified, { expanded: [api], mode: 'all' });
    assert.deepEqual(edge(graph, web, api, 'http').evidence, [target, caller]);
    assert.equal(edge(graph, web, route, 'http'), undefined);
  }
});

test('lifts actual runtime flows through Supporting without counting preprojected copies', () => {
  const supporting = runtimeId('@supporting');
  const requests = [site('web/handlers.js', 5)];
  const model = {
    ...fixture.model,
    nodes: [...fixture.model.nodes, box('@supporting', 'folder', 'Supporting', [], [api])],
    edges: [flow('web', '@supporting', 'http', 'Request', requests), flow('web', 'api', 'http', 'Request', requests)]
  };
  const unified = composeUnified(options({ model }));
  assert.equal(edge(visibleGraph(unified), web, supporting, 'http').count, 1);
  const expanded = visibleGraph(unified, { expanded: [supporting], mode: 'all' });
  assert.ok(edge(expanded, web, api, 'http'));
  assert.equal(edge(expanded, web, supporting, 'http'), undefined);
});

test('numbers outgoing edges first and sorts each direction by the other node title', () => {
  const unified = composeUnified(options());
  const edges = visibleGraph(unified, { selected: web }).edges.filter(edge => edge.number).sort((a, b) => a.number - b.number);
  assert.deepEqual(edges.map(({ from, to, kind, number }) => [from, to, kind, number]), [
    [web, api, 'calls', 1], [web, api, 'http', 2], [web, shared, 'calls', 3], [api, web, 'calls', 4], [user, web, 'runs', 5]
  ]);
});

test('caps sites and evidence per edge while retaining their total counts', () => {
  const data = structuredClone(fixture.analysis);
  data.edges.find(([from, to]) => from === 'inner' && to === 'route')[2] =
    Array.from({ length: 60 }, (_, line) => [60 - line, 1]);
  const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'Request',
    Array.from({ length: 51 }, (_, line) => site('web/handlers.js', 51 - line)))] };
  const graph = visibleGraph(composeUnified(options({ model, analysis: parseAnalysis(data) })));
  const calls = edge(graph, web, api, 'calls');
  const http = edge(graph, web, api, 'http');
  assert.deepEqual([calls.siteCount, calls.sites.length, calls.sites.at(-1).line], [60, 50, 50]);
  assert.deepEqual([http.evidenceCount, http.evidence.length, http.evidence.at(-1).line], [51, 50, 50]);
});

test('keeps the visible graph stable when component, method, relation and flow records are reordered', () => {
  const data = structuredClone(fixture.analysis);
  data.files = Object.fromEntries(Object.entries(data.files).reverse());
  data.edges.reverse();
  data.components_relations.reverse();
  data.components.reverse().at(-1).components.reverse();
  const model = { ...fixture.model, nodes: [...fixture.model.nodes].reverse(), edges: [...fixture.model.edges].reverse() };
  const state = { mode: 'all', expanded: [web, handlers, api], selected: inner };
  const expected = visibleGraph(composeUnified(options()), state);
  assert.deepEqual(visibleGraph(composeUnified(options({ model, analysis: parseAnalysis(data) })), state), expected);
});

test('runtime flows stay visible across levels in every edge mode', () => {
  const { composeUnified, visibleGraph } = require('../src/unified-model.cjs');
  const { parseAnalysis } = require('../src/cb-analysis.cjs');
  const analysis = parseAnalysis(JSON.stringify({
    metadata: { generated_at: 'x', repo_name: 'r', depth_level: 2, format_version: 'v1',
      file_coverage_summary: { total_files: 2, analyzed: 2, not_analyzed: 0, not_analyzed_by_reason: {} } },
    description: '', edges: [], components_relations: [],
    files: { 'api/a.py': { content_hash: 'a', module_hash: 'a', methods: { 'api.a.f': [1, 9, 'FUNCTION', 'h1', 'm1'] } },
      'api/b.py': { content_hash: 'b', module_hash: 'b', methods: { 'api.b.g': [1, 9, 'FUNCTION', 'h2', 'm2'] } } },
    components: [{ name: 'API', component_id: '1', description: '', key_entities: [], can_expand: true,
      components_relations: [], components: [
        { name: 'A', component_id: '1.1', description: '', key_entities: [], can_expand: false, file_methods: ['m1'], components: [], components_relations: [] },
        { name: 'B', component_id: '1.2', description: '', key_entities: [], can_expand: false, file_methods: ['m2'], components: [], components_relations: [] }] }]
  }));
  const model = { meta: { runtimeDetected: true }, nodes: [
    { id: 'box:@runtime/api', kind: 'service', title: 'API', code: [], children: [] },
    { id: 'box:@runtime/db', kind: 'store', title: 'DB', code: [], children: [] }],
  edges: [{ from: 'box:@runtime/api', to: 'box:@runtime/db', kind: 'db', label: 'Query', evidence: [{ file: 'api/a.py', line: 3 }] }] };
  const unified = composeUnified({ model, analysis });
  for (const mode of ['same-level', 'focused', 'all']) {
    const edges = visibleGraph(unified, { expanded: ['box:@runtime/api'], mode }).edges.filter(edge => edge.kind === 'db');
    assert.equal(edges.length, 1, mode);
    assert.equal(edges[0].from, 'cb:1.1', mode);
  }
});
