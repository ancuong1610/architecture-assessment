'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { composeUnified, visibleGraph: projectGraph, rankComponentFiles, testSupportFile } = require('../src/unified-model.cjs');
const { composeComparison } = require('../src/unified-compare.cjs');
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
const visibleGraph = (unified, state) => projectGraph(unified, { ...state, separateInferred: true });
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

test('site-less relations do not put outside components under Shared code', () => {
  const data = structuredClone(fixture.analysis);
  data.components_relations.find(row => row.relation === 'runs tool').is_static = false;
  data.edges.find(row => row[1] === 'run')[2] = [];
  const unified = composeUnified(options({ analysis: parseAnalysis(data) }));
  const node = unified.nodes.find(node => node.id === outside);
  assert.equal(node.title, 'Tools and scripts');
  assert.equal(node.description, 'Static analysis recorded no calls between these and the running system. ' +
    'Coverage is partial (7 analyzed of 8 files, 1 not analyzed).');
  assert.deepEqual(node.children, ['cb:11']);
  assert.equal(unified.nodes.some(node => node.id === shared), false);
  const inferred = edge(visibleGraph(unified), web, outside, 'inferred');
  assert.deepEqual([inferred.isStatic, inferred.hasCallSites, inferred.siteCount], [false, false, 0]);
  assert.equal(edge(visibleGraph(unified), web, outside, 'calls'), undefined);
});

test('non-static relation provenance stays inferred even with recorded call sites', () => {
  const data = structuredClone(fixture.analysis);
  data.components_relations.find(row => row.relation === 'runs tool').is_static = false;
  const unified = composeUnified(options({ analysis: parseAnalysis(data) }));
  const relation = unified.relations.find(row => row.label === 'runs tool');
  assert.deepEqual([relation.isStatic, relation.hasCallSites], [false, true]);
  const inferred = edge(visibleGraph(unified), web, shared, 'inferred');
  assert.deepEqual([inferred.isStatic, inferred.hasCallSites], [false, true]);
  assert.equal(edge(visibleGraph(unified), web, shared, 'calls'), undefined);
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
  assert.equal(edge(visibleGraph(unified), 'cb:2', 'cb:11', 'calls').count, 1);
  assert.equal(edge(visibleGraph(unified), 'cb:2', 'cb:11', 'inferred').count, 1);
});

test('projections omit evidence-only components while the full analysis keeps their methods and edges', () => {
  const data = structuredClone(fixture.analysis);
  const tests = 'tests/checkout.test.ts', docs = 'docs/setup.md';
  data.files[tests] = { methods: { checkoutTest: [1, 2, 'FUNCTION', '', 'checkoutTest'] } };
  data.files[docs] = { methods: { guide: [1, 2, 'FUNCTION', '', 'guide'] } };
  const owner = data.components.find(component => component.component_id === '11');
  data.components.push({ ...owner, component_id: '12', file_methods: ['checkoutTest'] },
    { ...owner, component_id: '13', file_methods: ['guide'] });
  data.edges.push(['checkoutTest', 'route', [[2, 1]]]);
  data.components_relations.push({ src_id: '12', dst_id: '2.2', relation: 'tests route', is_static: true,
    key_edges: [['checkoutTest', 'route']] });
  const analysis = parseAnalysis(data);
  const unified = composeUnified({ analysis });
  assert.equal(unified.intentAnalysis, analysis);
  assert.equal(analysis.ownerOfMethod('checkoutTest'), '12');
  assert.ok(analysis.edges.some(edge => edge.from.id === 'checkoutTest'));
  for (const model of [unified, composeComparison({ analysis }, { analysis: parseAnalysis(fixture.analysis) })]) {
    assert.equal(model.nodes.some(node => /^cb:1[23]$/.test(node.id)), false);
    assert.equal(model.relations.some(relation => relation.projections.some(projection => projection.from === 'cb:12')), false);
  }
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
  assert.equal(edge(focused, outer, api, 'inferred'), undefined);
  assert.ok(edge(all, outer, api, 'inferred'));
  assert.equal(edge(focused, inner, api, 'calls').id, edge(all, inner, api, 'calls').id);
  const compound = all.nodes.find(node => node.id === handlers);
  assert.equal(compound.parent, web);
  assert.equal(compound.expanded, true);
  assert.equal(visibleGraph(unified, { expanded: [handlers] }).nodes.some(node => node.id === inner), false);
});

test('deduplicates lifted calls, retaining labels, member refs, and call and definition sites', () => {
  const unified = composeUnified(options());
  const calls = edge(visibleGraph(unified), web, api, 'calls');
  assert.deepEqual(calls.labels, ['calls API', 'dispatches']);
  assert.equal(calls.count, 2);
  assert.ok(calls.members.every(id => unified.relations.some(relation => relation.id === id)));
  assert.equal(calls.siteCount, 1);
  const [call] = calls.sites;
  assert.deepEqual([call.file, call.line, call.column, call.to.file, call.to.line], ['web/handlers.js', 7, 2, 'api/routes.js', 8]);
  assert.equal(calls.evidenceCount, 0);
  const inferred = edge(visibleGraph(unified), web, api, 'inferred');
  assert.deepEqual([inferred.label, inferred.isStatic, inferred.hasCallSites], ['documents endpoint', true, false]);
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

test('projects each HTTP handler from its own paired client site and cites the decorator', () => {
  const handler = { file: 'api/routes.js', line: 7, handlerLine: 8 };
  const callers = [{ ...site('web/handlers.js', 5), handler }, site('web/handlers.js', 35)];
  const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'Request', callers)] };
  const unified = composeUnified(options({ model }));
  const http = unified.flows[0];
  const matched = http.projections.find(projection => projection.to === route);
  assert.equal(matched.from, inner);
  assert.deepEqual(matched.rows, [callers[0], { ...handler, side: 'to' }]);
  assert.deepEqual(http.projections.find(projection => projection.to === api).rows, [callers[1]]);
});

test('projects a two-sided HTTP flow to the caller and route components when both are visible', () => {
  const caller = { ...site('web/handlers.js', 5), side: 'from' };
  const handler = { ...site('api/routes.js', 8), side: 'to' };
  const missingLine = { file: 'api/routes.js', side: 'to' };
  for (const target of [handler, site(handler.file, handler.line)]) {
    const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'HTTP /items', [caller, target, missingLine])] };
    const unified = composeUnified(options({ model }));
    const expanded = visibleGraph(unified, { expanded: [web, handlers, api], selected: api });
    assert.deepEqual(expanded.edges.filter(({ kind }) => kind === 'http').map(({ from, to }) => [from, to]),
      [[web, api], [inner, route]]);
    assert.deepEqual(edge(expanded, inner, route, 'http').evidence, [handler, caller]);
    assert.deepEqual(edge(expanded, web, api, 'http').evidence, [missingLine]);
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

test('only pairs a shared flow target with the caller at its recorded call site', () => {
  const caller = { ...site('web/handlers.js', 7), side: 'from' };
  const otherCaller = { ...site('web/handlers.js', 35), side: 'from' };
  const handler = { ...site('api/routes.js', 8), side: 'to' };
  const unpaired = { ...site('api/routes.js', 2), side: 'to' };
  const model = { ...fixture.model, edges: [
    flow('web', 'api', 'http', 'HTTP /items', [caller, otherCaller, handler, unpaired])
  ] };
  const graph = visibleGraph(composeUnified(options({ model })), { expanded: [web, handlers, api] });
  assert.deepEqual(edge(graph, inner, route, 'http').evidence, [handler, caller]);
  assert.deepEqual(edge(graph, handlers, api, 'http').evidence, [otherCaller]);
  assert.deepEqual(edge(graph, web, api, 'http').evidence, [unpaired]);
  assert.equal(edge(graph, handlers, route, 'http'), undefined);
});

test('keeps resolved HTTP targets at service scope when multiple callers are unpaired', () => {
  const handler = { ...site('api/routes.js', 8), side: 'to' };
  const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'HTTP /items',
    [site('web/handlers.js', 5), site('web/handlers.js', 35), handler])] };
  const graph = visibleGraph(composeUnified(options({ model })), { expanded: [web, handlers, api] });
  assert.deepEqual(edge(graph, web, api, 'http').evidence, [handler]);
  assert.ok(graph.edges.filter(edge => edge.kind === 'http').every(edge => edge.to === api));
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
    [web, api, 'calls', 1], [web, api, 'http', 2], [web, api, 'inferred', 3],
    [web, shared, 'calls', 4], [api, web, 'calls', 5], [user, web, 'runs', 6]
  ]);
});

test('caps sites and evidence per edge while retaining their total counts', () => {
  const data = structuredClone(fixture.analysis);
  data.edges.find(([from, to]) => from === 'inner' && to === 'route')[2] =
    Array.from({ length: 60 }, (_, line) => [60 - line, 1]);
  const model = { ...fixture.model, edges: [flow('web', 'api', 'http', 'Request',
    Array.from({ length: 51 }, (_, line) => site('web/handlers.js', 51 - line)))] };
  const unified = composeUnified(options({ model, analysis: parseAnalysis(data) }));
  const graph = visibleGraph(unified);
  const calls = edge(graph, web, api, 'calls');
  const http = edge(graph, web, api, 'http');
  assert.deepEqual([calls.siteCount, calls.sites.length, calls.sites.at(-1).line], [60, 50, 50]);
  assert.deepEqual([http.evidenceCount, http.evidence.length, http.evidence.at(-1).line], [51, 50, 50]);
  const full = edge(visibleGraph(unified, { siteLimit: Infinity }), web, api, 'calls');
  assert.deepEqual(full.sites.map(site => site.line), Array.from({ length: 60 }, (_, i) => i + 1));
});

test('ranks at most five component files by external call sites, method count and path', () => {
  const files = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'omitted.js'];
  const call = (from, to, count, caller = from, callee = to) => ({
    from: { file: from, id: caller }, to: { file: to, id: callee }, sites: Array(count).fill({})
  });
  const analysis = {
    files: new Map(files.slice(0, 6).map(file => [file, { methods: [file,
      ...({ 'a.js': ['other method in a.js'], 'c.js': ['c2', 'c3'], 'd.js': ['other method in d.js'] }[file] ?? [])] }])),
    edges: [call('outside.js', 'd.js', 1), call('d.js', 'd.js', 2, 'other method in d.js'), call('outside.js', 'b.js', 2),
      call('b.js', 'a.js', 10), call('a.js', 'a.js', 14), call(undefined, 'a.js', 20),
      call('outside.js', 'a.js', 50, 'outside.js', 'other method in a.js'), call('other.js', 'f.js', 0)]
  };
  const want = ['d.js', 'b.js', 'c.js', 'a.js', 'e.js'];
  assert.deepEqual(rankComponentFiles(analysis)([...files, 'b.js'], files), want);
  assert.deepEqual(rankComponentFiles({ ...analysis, edges: [...analysis.edges].reverse() })([...files].reverse(), files), want);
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

const loose = (components, files) => {
  const data = structuredClone(fixture.analysis);
  data.files = Object.fromEntries(Object.entries(files).map(([name, id]) =>
    [name, { content_hash: 'h', module_hash: 'm', methods: { [id]: [1, 2, 'FUNCTION', 'mh', id] } }]));
  data.components = components.map(([id, name, members]) => ({ component_id: id, name, description: '',
    can_expand: false, file_methods: members, key_entities: [], components: [], components_relations: [] }));
  data.components_relations = [];
  data.edges = [];
  return composeUnified({ model: { meta: { runtimeDetected: true }, nodes: [
    { id: 'box:@runtime/app', kind: 'app', title: 'App', code: [], children: [] }] }, analysis: parseAnalysis(data) });
};

test('recognises test support files and keeps product helpers', () => {
  for (const file of ['a/conftest.py', 'a/test-utils.tsx', 'a/test_helpers.py', 'a/test-setup.ts', 'a/setupTests.ts',
    'a/vitest.setup.local.ts', 'a/jest.config.js', 'a/vitest-matchers.d.ts', 'a/__mocks__/x.ts', 'a/test-utils/x.ts',
    'a/testutils/x.py', 'a/__fixtures__/x.json', 'a/__helpers__/x.ts']) assert.equal(testSupportFile(file), true, file);
  for (const file of ['a/helpers.ts', 'a/fixtures.py', 'a/utils.ts', 'a/setup.py', 'a/config.ts', 'a/root.tsx'])
    assert.equal(testSupportFile(file), false, file);
});

test('moves test support out of a box and names a single loose file by role', () => {
  const unified = loose([['1', 'Loose Files in App', ['r', 't']]], { 'app/root.tsx': 'r', 'app/test-utils.tsx': 't' });
  const node = unified.nodes.find(node => node.id === 'cb:1');
  assert.equal(node.title, 'App shell \u00b7 root.tsx');
  assert.equal(node.analysisTitle, 'Loose Files in App');
  assert.deepEqual(node.files, ['app/root.tsx']);
  assert.deepEqual(node.methods, ['r']);
  assert.deepEqual(node.supportFiles, ['app/test-utils.tsx']);
  assert.equal(node.description, 'Files directly in app/, not in a subfolder: root.tsx (app shell).');
});

test('a group named after one of several files is renamed after its files, and an other-files bucket says where files sit', () => {
  const unified = loose([['1', 'Organisations', ['a', 'b', 'c', 'd']], ['2', 'Export Openapi', ['e', 'f']],
    ['3', 'Loose Files in Scripts', ['g', 'h', 'i']], ['4', 'Whole', ['j', 'k']]],
  { 'api/orders.py': 'a', 'api/organisations.py': 'b', 'api/persons.py': 'c', 'api/products.py': 'd',
    'exports/export_openapi.py': 'e', 'exports/export_travel_agent_graph.py': 'f',
    'scripts/rebuild.py': 'g', 'scripts/seed/loader.py': 'h', 'scripts/seed/schema.py': 'i',
    'whole/whole.py': 'j', 'whole/other.py': 'k' });
  const node = id => unified.nodes.find(item => item.id === id);
  assert.equal(node('cb:1').title, 'orders, organisations, persons', 'never "+N" in a title');
  assert.equal(node('cb:1').analysisTitle, 'Organisations');
  assert.match(node('cb:1').description, /^The analysis named this group after organisations\.py; it holds 4 files: /);
  assert.equal(node('cb:2').title, 'export: openapi, travel_agent_graph');
  assert.equal(node('cb:3').title, 'Scripts \u00b7 other files');
  assert.equal(node('cb:3').description, 'Files in scripts/ and its subfolders: directly in scripts/: rebuild.py; in seed/: loader.py, schema.py.');
  assert.equal(node('cb:4').title, 'Whole', 'a folder-derived name covering the whole folder is left alone');
  assert.equal(node('cb:4').analysisTitle, undefined);
});

test('hides a support-only component and hands its file to the runtime owner', () => {
  const unified = loose([['1', 'Loose Files in Staff', ['v']]], { 'app/vitest.setup.local.ts': 'v' });
  assert.equal(unified.nodes.some(node => node.id === 'cb:1'), false);
  assert.deepEqual(unified.nodes.find(node => node.id === 'box:@runtime/app').supportFiles, ['app/vitest.setup.local.ts']);
});

test('names a multi-file loose bucket after its folder and keeps product helpers and config', () => {
  const unified = loose([['1', 'Loose Files in Resource Management', ['a', 'b', 'c']]],
    { 'src/resource_management/helpers.ts': 'a', 'src/resource_management/config.ts': 'b', 'src/resource_management/x.ts': 'c' });
  const node = unified.nodes.find(node => node.id === 'cb:1');
  assert.equal(node.title, 'Resource Management \u00b7 top-level files');
  assert.equal(node.files.length, 3);
  assert.equal(node.supportFiles, undefined);
});

test('counts one location once when a class edge and a constructor edge share it', () => {
  const data = structuredClone(fixture.analysis);
  data.files['tools/run.js'].methods.Run = [10, 20, 'CLASS', 'method-hash', 'runClass'];
  data.components.find(component => component.component_id === '11').file_methods.push('runClass');
  data.edges.push(['inner', 'runClass', [[9, 6]]]);
  const analysis = parseAnalysis(data);
  const siteKinds = new WeakMap();
  for (const row of analysis.edges) for (const found of row.sites) {
    siteKinds.set(found, row.to.id === 'runClass' ? 'reference' : 'call');
  }
  const unified = composeUnified(options({ analysis, siteKinds }));
  const relation = unified.relations.find(row => row.analysisLabel === 'runs tool');
  assert.deepEqual(relation.kindCounts, { call: 1, render: 0, reference: 0, unknown: 0 });
  const runs = edge(visibleGraph(unified), web, shared, 'calls');
  assert.equal(runs.siteCount, 1);
  assert.equal(runs.sites.length, 1);
  assert.equal(runs.sites[0].kind, 'call');
  assert.deepEqual(runs.sites[0].targets.map(target => target.id).sort(), ['run', 'runClass']);
});

test('lists a relation the engine declares at two scopes once', () => {
  const data = structuredClone(fixture.analysis);
  const feeds = { src_id: '2.1.2', dst_id: '2.1.10', relation: 'feeds', is_static: true, key_edges: [] };
  data.components_relations.push(feeds);
  data.components[data.components.length - 1].components.find(component => component.component_id === '2.1')
    .components_relations.push({ ...feeds });
  const analysis = parseAnalysis(data);
  assert.equal(analysis.relations.filter(row => row.label === 'feeds').length, 2);
  const labelled = composeUnified(options({ analysis })).relations.filter(row => row.label === 'feeds');
  assert.equal(labelled.length, 1);
});

test('a group with one wrapper component shows the wrapper parts directly', () => {
  const data = structuredClone(fixture.analysis);
  data.files['libs/a.js'] = { content_hash: 'h', module_hash: 'm', methods: { la: [1, 5, 'FUNCTION', 'h', 'la'] } };
  data.files['libs/b.js'] = { content_hash: 'h', module_hash: 'm', methods: { lb: [1, 5, 'FUNCTION', 'h', 'lb'] } };
  data.components = data.components.filter(component => component.component_id !== '11');
  data.components_relations = data.components_relations.filter(row => row.dst_id !== '11');
  data.edges = data.edges.filter(row => row[1] !== 'run');
  delete data.files['tools/run.js'];
  delete data.files['web-other/uncovered.js'];
  const part = (id, name, member) => ({ component_id: id, name, description: name, can_expand: false,
    file_methods: [member], key_entities: [], components: [], components_relations: [] });
  data.components.push({ component_id: '12', name: 'Packages', description: 'Wrapper', can_expand: true, file_methods: [],
    key_entities: [], components: [part('12.1', 'Alpha', 'la'), part('12.2', 'Beta', 'lb')], components_relations: [] });
  data.edges.push(['inner', 'la', [[10, 1]]]);
  data.components_relations.push({ src_id: '2.1.10', dst_id: '12.1', relation: 'uses lib', is_static: true, key_edges: [] });
  const unified = composeUnified(options({ analysis: parseAnalysis(data) }));
  const group = unified.nodes.find(node => node.id === shared);
  assert.deepEqual(group.children, ['cb:12.1', 'cb:12.2']);
  assert.equal(unified.nodes.some(node => node.id === 'cb:12'), false);
  assert.equal(unified.nodes.find(node => node.id === 'cb:12.1').parent, shared);
  assert.ok(edge(visibleGraph(unified, { expanded: [shared], mode: 'all' }), web, 'cb:12.1', 'calls'));
});

function withoutCalls() {
  const data = structuredClone(fixture.analysis);
  data.components_relations.find(row => row.relation === 'runs tool').is_static = false;
  data.edges.find(row => row[1] === 'run')[2] = [];
  return parseAnalysis(data);
}
const manifest = (file, name, dependencies = []) => ({ file, name, dependencies });

test('a workspace package declared by a runtime app is Shared code even with no recorded calls', () => {
  const unified = composeUnified(options({ analysis: withoutCalls(), manifests: [
    manifest('web/package.json', '@x/web', ['@x/tools', '@x/other', 'react']),
    manifest('tools/package.json', '@x/tools'), manifest('web-other/package.json', '@x/other')
  ] }));
  const node = unified.nodes.find(node => node.id === 'cb:11');
  assert.equal(node.parent, shared);
  assert.equal(node.sharedBy, 'manifest');
  assert.deepEqual(node.declaredBy, [{ title: 'Web app', file: 'web/package.json' }]);
  assert.equal(unified.nodes.some(node => node.id === outside), false);
});

test('an undeclared package, or one declared by only part of a component, stays outside', () => {
  const none = composeUnified(options({ analysis: withoutCalls(), manifests: [
    manifest('web/package.json', '@x/web', ['react']), manifest('tools/package.json', '@x/tools')] }));
  assert.equal(none.nodes.find(node => node.id === 'cb:11').parent, outside);
  const partial = composeUnified(options({ analysis: withoutCalls(), manifests: [
    manifest('web/package.json', '@x/web', ['@x/tools']), manifest('tools/package.json', '@x/tools')] }));
  assert.equal(partial.nodes.find(node => node.id === 'cb:11').parent, outside);
});

test('a package declared through another declared package is shared; recorded calls are labelled calls', () => {
  const nested = composeUnified(options({ analysis: withoutCalls(), manifests: [
    manifest('web/package.json', '@x/web', ['@x/tools']), manifest('tools/package.json', '@x/tools', ['@x/other']),
    manifest('web-other/package.json', '@x/other')] }));
  assert.equal(nested.nodes.find(node => node.id === 'cb:11').sharedBy, 'manifest');
  assert.equal(composeUnified(options()).nodes.find(node => node.id === 'cb:11').sharedBy, 'calls');
});

test('parseManifest keeps the name and every dependency field and rejects bad JSON', () => {
  const { parseManifest } = require('../src/unified-model.cjs');
  assert.deepEqual(parseManifest('a/package.json', JSON.stringify({ name: 'a', dependencies: { b: 'workspace:*' },
    devDependencies: { c: '1' }, peerDependencies: { d: '1' } })), { file: 'a/package.json', name: 'a', dependencies: ['b', 'c', 'd'] });
  assert.equal(parseManifest('a/package.json', '{'), null);
});

// A component whose files straddle two folders: ports.py sits beside the kernel files, not with its cluster.
const strayAnalysis = ({ kernel = true } = {}) => {
  const file = id => ({ content_hash: 'h', module_hash: 'm', methods: { [id]: [1, 9, 'FUNCTION', 'mh', id] } });
  const tree = (id, name, members, children = [], relations = []) => ({
    component_id: id, name, description: name + ' description', can_expand: children.length > 0,
    file_methods: members, key_entities: [], components: children, components_relations: relations
  });
  return {
    metadata: { format_version: 'v1', generated_at: '2026-01-01', repo_name: 'example', depth_level: 3,
      file_coverage_summary: { total_files: 6, analyzed: 6, not_analyzed: 0, not_analyzed_by_reason: {} } },
    description: 'Strays',
    files: { 'res/order/o1.py': file('o1'), 'res/order/o2.py': file('o2'), 'res/ports.py': file('ports'),
      'res/k1.py': file('k1'), 'res/k2.py': file('k2'), 'res/inv/i1.py': file('i1'), 'res/inv/i2.py': file('i2') },
    components: [tree('1', 'Res', null, [
      tree('1.1', 'Orders', ['o1', 'o2', 'ports']),
      ...(kernel ? [tree('1.2', 'Loose Files in res', ['k1', 'k2'])] : []),
      tree('1.3', 'Inventory', ['i1', 'i2'])
    ])],
    components_relations: [
      { src_id: '1.3', dst_id: '1.1', relation: 'uses', is_static: true, key_edges: [] },
      ...(kernel ? [{ src_id: '1.3', dst_id: '1.2', relation: 'uses', is_static: true, key_edges: [] }] : [])
    ],
    edges: [['i1', 'ports', [[3, 1]]], ['i2', 'o1', [[4, 1]]]]
  };
};
const strayOptions = overrides => ({ model: undefined, analysis: parseAnalysis(strayAnalysis(overrides)) });

test('a file clustered away from its folder moves to the sibling box that holds that folder', () => {
  const unified = composeUnified(strayOptions());
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  assert.deepEqual(nodes.get('cb:1.1').files, ['res/order/o1.py', 'res/order/o2.py']);
  assert.deepEqual(nodes.get('cb:1.1').methods, ['o1', 'o2']);
  assert.deepEqual(nodes.get('cb:1.1').movedOut, [{ file: 'res/ports.py', to: 'cb:1.2', toTitle: 'Res · top-level files' }]);
  assert.deepEqual(nodes.get('cb:1.2').files, ['res/k1.py', 'res/k2.py', 'res/ports.py']);
  assert.deepEqual(nodes.get('cb:1.2').movedIn, [{ file: 'res/ports.py', from: 'cb:1.1', fromTitle: 'Orders' }]);
  assert.equal(nodes.get('cb:1.1').strays, undefined);
  const edges = projectGraph(unified, { expanded: ['cb:1'], mode: 'all', siteLimit: Infinity, separateInferred: true }).edges;
  assert.equal(edges.find(edge => edge.from === 'cb:1.3' && edge.to === 'cb:1.2').siteCount, 1);
  assert.equal(edges.find(edge => edge.from === 'cb:1.3' && edge.to === 'cb:1.1').siteCount, 1);
});

test('a stray with no sibling for its folder stays in its component and is flagged', () => {
  const unified = composeUnified(strayOptions({ kernel: false }));
  const orders = unified.nodes.find(node => node.id === 'cb:1.1');
  assert.deepEqual(orders.files, ['res/order/o1.py', 'res/order/o2.py', 'res/ports.py']);
  assert.deepEqual(orders.strays, ['res/ports.py']);
  assert.equal(orders.movedOut, undefined);
});

// --- file and symbol levels as call flows -------------------------------------------------------
const { flowLevel } = require('../src/unified-model.cjs');
// files: { path: { name: [start, end, type] } }; leaves: { id: [title, [method names as 'path#name']] }; calls: [from, to, line].
function flowAnalysis(files, leaves, calls) {
  const idOf = (file, name) => file + '#' + name;
  const doc = {
    metadata: { format_version: 'v1', file_coverage_summary: { total_files: 0, analyzed: 0, not_analyzed: 0 } },
    files: Object.fromEntries(Object.entries(files).map(([file, methods]) => [file, { methods: Object.fromEntries(
      Object.entries(methods).map(([name, [start, end, type]]) => [name, [start, end, type, '', idOf(file, name)]])) }])),
    components: Object.entries(leaves).map(([id, [name, members]]) => ({ component_id: id, name, description: '',
      can_expand: false, key_entities: [], file_methods: members, components: [], components_relations: [] })),
    components_relations: [],
    edges: calls.map(([from, to, line]) => [from, to, [[line, 0]]])
  };
  return parseAnalysis(doc);
}
const fn = (start, end) => [start, end, 'FUNCTION'];
const serviceFiles = {
  'svc/api.py': { handle: fn(3, 8) },
  'svc/core.py': { Engine: [1, 30, 'CLASS'], 'Engine.run': [5, 15, 'METHOD'], 'Engine.stop': [16, 20, 'METHOD'], helper: fn(32, 40) },
  'svc/store.py': { save: fn(1, 9) },
  'svc/util.py': { tidy: fn(1, 4) },
  'db/repo.py': { get: fn(1, 5) },
  'db/models.py': { Model: [1, 9, 'CLASS'] }
};
const serviceLeaves = {
  svc: ['Service', ['svc/api.py#handle', 'svc/core.py#Engine', 'svc/core.py#Engine.run', 'svc/core.py#Engine.stop',
    'svc/core.py#helper', 'svc/store.py#save', 'svc/util.py#tidy']],
  db: ['Database', ['db/repo.py#get', 'db/models.py#Model']]
};
const serviceCalls = [
  ['svc/api.py#handle', 'svc/core.py#Engine.run', 5],
  ['svc/core.py#Engine.run', 'svc/store.py#save', 10],
  ['svc/core.py#Engine.run', 'db/repo.py#get', 12],
  ['svc/core.py#Engine.run', 'svc/core.py#helper', 13],
  ['svc/core.py#Engine.stop', 'svc/core.py#Engine.run', 17],
  ['svc/core.py#helper', 'svc/store.py#save', 33],
  ['svc/store.py#save', 'db/models.py#Model', 3],
  ['svc/store.py#save', 'svc/core.py#helper', 4]
];
const serviceFlows = { entries: [{ id: 'route:svc/api.py:3', kind: 'route', name: 'POST /run', file: 'svc/api.py', line: 3 }], paths: [] };

test('file level of a leaf starts at its entries and numbers steps in call order', () => {
  const level = flowLevel(flowAnalysis(serviceFiles, serviceLeaves, serviceCalls), serviceFlows, { boxId: 'svc' });
  assert.deepEqual(level.nodes.map(node => [node.title, node.kind, node.step]), [
    ['api.py', 'file', 1], ['core.py', 'file', 2], ['store.py', 'file', 3], ['Database', 'stub', undefined]]);
  assert.deepEqual(level.nodes[0], { id: 'file:svc/api.py', title: 'api.py', kind: 'file', file: 'svc/api.py', line: 1, step: 1, depth: 0 });
  const label = (from, to) => level.edges.find(edge => edge.from === 'file:' + from && edge.to === to)?.label;
  assert.equal(label('svc/api.py', 'file:svc/core.py'), 'Engine.run');
  assert.equal(label('svc/core.py', 'file:svc/store.py'), 'save');
  // Without entries inside the leaf, the flow starts at its roots: files no file of the leaf calls (util.py calls nothing).
  const fallback = flowLevel(flowAnalysis(serviceFiles, serviceLeaves, serviceCalls), null, { boxId: 'svc' });
  assert.equal(fallback.startedFrom, 'roots');
  assert.deepEqual(fallback.nodes.filter(node => node.depth === 0).map(node => node.title), ['api.py']);
});

test('calls leaving the leaf end in one stub per target box', () => {
  const level = flowLevel(flowAnalysis(serviceFiles, serviceLeaves, serviceCalls), serviceFlows, { boxId: 'svc' });
  const stubs = level.nodes.filter(node => node.kind === 'stub');
  assert.deepEqual(stubs.map(node => [node.id, node.title]), [['stub:db', 'Database']]);
  assert.deepEqual(level.edges.filter(edge => edge.to === 'stub:db').map(edge => [edge.from, edge.label]),
    [['file:svc/core.py', 'get'], ['file:svc/store.py', 'Model']]);
  // At the symbol level, methods fold into their class; a call to another file of the same box ends in a stub naming that file.
  const symbols = flowLevel(flowAnalysis(serviceFiles, serviceLeaves, serviceCalls), serviceFlows, { file: 'svc/core.py' });
  assert.deepEqual(symbols.nodes.filter(node => node.kind === 'symbol').map(node => node.title).sort(), ['Engine', 'helper']);
  assert.deepEqual(symbols.nodes.filter(node => node.kind === 'stub').map(node => node.title).sort(), ['Database', 'store.py']);
  assert.ok(!symbols.edges.some(edge => edge.from === edge.to), 'calls inside one class are not drawn');
  const engineCalls = symbols.edges.filter(edge => edge.from === 'sym:svc/core.py#Engine').map(edge => edge.label).sort();
  assert.deepEqual(engineCalls, ['get', 'helper', 'save']);
});

test('cycles draw a back edge once', () => {
  const level = flowLevel(flowAnalysis(serviceFiles, serviceLeaves, serviceCalls), serviceFlows, { boxId: 'svc' });
  const back = level.edges.filter(edge => edge.back);
  assert.deepEqual(back.map(edge => [edge.from, edge.to, edge.label]), [['file:svc/store.py', 'file:svc/core.py', 'helper']]);
  assert.equal(level.edges.filter(edge => edge.from === 'file:svc/store.py' && edge.to === 'file:svc/core.py').length, 1);
  assert.ok(!level.edges.some(edge => edge.to.startsWith('stub:') && edge.back), 'stubs are never back edges');
});

test('unreachable nodes are listed, not drawn', () => {
  const level = flowLevel(flowAnalysis(serviceFiles, serviceLeaves, serviceCalls), serviceFlows, { boxId: 'svc' });
  assert.deepEqual(level.unreached, [{ id: 'file:svc/util.py', title: 'util.py', file: 'svc/util.py', line: 1 }]);
  assert.ok(!level.nodes.some(node => node.file === 'svc/util.py'));
  assert.equal(level.more, 0);
});

test('more than 12 nodes → 12 drawn and "N more"', () => {
  const files = {};
  const calls = [];
  for (let i = 0; i < 20; i++) files[`big/f${String(i).padStart(2, '0')}.py`] = { run: fn(1, 5) };
  const names = Object.keys(files);
  for (let i = 0; i + 1 < names.length; i++) calls.push([names[i] + '#run', names[i + 1] + '#run', 2]);
  // Several names called between one pair of nodes: the first name and how many more.
  files['big/f00.py'].stop = fn(6, 9);
  files['big/f00.py'].start = fn(10, 12);
  calls.push(['big/f00.py#run', 'big/f01.py#run', 2]);
  const leaves = { big: ['Big', names.flatMap(file => Object.keys(files[file]).map(name => file + '#' + name))] };
  files['big/f01.py'].stop = fn(6, 9);
  files['big/f01.py'].start = fn(10, 12);
  leaves.big[1].push('big/f01.py#stop', 'big/f01.py#start');
  calls.splice(0, 1, ['big/f00.py#run', 'big/f01.py#run', 2], ['big/f00.py#run', 'big/f01.py#stop', 3], ['big/f00.py#run', 'big/f01.py#start', 4]);
  calls.pop();
  const flows = { entries: [{ id: 'main:big/f00.py:1', kind: 'main', name: 'main', file: 'big/f00.py', line: 1 }], paths: [] };
  const level = flowLevel(flowAnalysis(files, leaves, calls), flows, { boxId: 'big' });
  assert.equal(level.nodes.length, 12);
  assert.equal(level.more, 8);
  assert.deepEqual(level.overflow.map(node => node.title), names.slice(12).map(file => file.split('/').at(-1)));
  assert.deepEqual(level.nodes.map(node => node.step), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(level.edges.find(edge => edge.from === 'file:big/f00.py').label, 'run +2 more');
  assert.ok(level.edges.every(edge => level.nodes.some(node => node.id === edge.to)), 'edges only between drawn nodes');
});

test('a call back to an earlier node is a back edge only when it closes a cycle', () => {
  const files = { 'p/a.py': { a: fn(1, 3) }, 'p/b.py': { b: fn(1, 3) }, 'p/c.py': { c: fn(1, 3) } };
  const leaves = { p: ['P', ['p/a.py#a', 'p/b.py#b', 'p/c.py#c']] };
  const flows = { entries: [{ id: 'main:p/a.py:1', kind: 'main', name: 'main', file: 'p/a.py', line: 1 }], paths: [] };
  const diamond = flowLevel(flowAnalysis(files, leaves, [['p/a.py#a', 'p/b.py#b', 1], ['p/a.py#a', 'p/c.py#c', 2],
    ['p/c.py#c', 'p/b.py#b', 1]]), flows, { boxId: 'p' });
  assert.equal(diamond.edges.length, 3);
  assert.deepEqual(diamond.edges.filter(edge => edge.back), [], 'C to B reaches an earlier node but closes no cycle');
  const cycle = flowLevel(flowAnalysis(files, leaves, [['p/a.py#a', 'p/b.py#b', 1], ['p/b.py#b', 'p/a.py#a', 1]]), flows, { boxId: 'p' });
  assert.deepEqual(cycle.edges.filter(edge => edge.back).map(edge => [edge.from, edge.to]), [['file:p/b.py', 'file:p/a.py']]);
});

test('without entry points a level starts at its roots by calls made, and at the most-called only when all is a cycle', () => {
  const files = { 'q/a.py': { a: fn(1, 3) }, 'q/b.py': { b: fn(1, 3) }, 'q/c.py': { c: fn(1, 3) }, 'q/d.py': { d: fn(1, 3) },
    'q/e.py': { e: fn(1, 3) } };
  const leaves = { q: ['Q', Object.keys(files).map(file => file + '#' + Object.keys(files[file])[0])] };
  // a calls d; b calls c and d; nothing calls a or b; e is alone.
  const roots = flowLevel(flowAnalysis(files, leaves, [['q/a.py#a', 'q/d.py#d', 1], ['q/b.py#b', 'q/c.py#c', 1],
    ['q/b.py#b', 'q/d.py#d', 2]]), null, { boxId: 'q' });
  assert.equal(roots.startedFrom, 'roots');
  assert.deepEqual(roots.nodes.filter(node => node.depth === 0).map(node => node.title), ['b.py', 'a.py']);
  assert.deepEqual(roots.unreached, []);
  assert.deepEqual(roots.overflow.map(node => node.title), ['e.py'], 'a file that neither calls nor is called is in "N more"');
  const ring = flowLevel(flowAnalysis(files, leaves, [['q/a.py#a', 'q/b.py#b', 1], ['q/b.py#b', 'q/a.py#a', 1],
    ['q/c.py#c', 'q/a.py#a', 1], ['q/a.py#a', 'q/c.py#c', 2]]), null, { boxId: 'q' });
  assert.equal(ring.startedFrom, 'most-called');
  assert.equal(ring.nodes[0].title, 'a.py');
});

const { capLevels } = require('../src/unified-model.cjs');
test('a CodeBoarding level with 15 boxes shows 12 and groups the rest as N more', () => {
  const doc = {
    metadata: { format_version: 'v1', file_coverage_summary: { total_files: 15, analyzed: 15, not_analyzed: 0 } },
    files: {}, components: [], components_relations: [], edges: []
  };
  for (let i = 0; i < 15; i++) {
    const file = `pkg${String(i).padStart(2, '0')}/mod.py`;
    const methods = Object.fromEntries(Array.from({ length: i + 1 }, (_, k) => [`f${k}`, [k + 1, k + 1, 'FUNCTION', '', `${i}-${k}`]]));
    doc.files[file] = { methods };
    const extra = i % 2 ? { [`pkg${String(i).padStart(2, '0')}/more.py`]: true } : {};
    for (const more of Object.keys(extra)) doc.files[more] = { methods: { g: [1, 1, 'FUNCTION', '', `${i}-more`] } };
    doc.components.push({ component_id: String(i), name: `Box ${i}`, description: '', can_expand: false, key_entities: [],
      file_methods: [...Object.values(methods).map(row => row[4]), ...(i % 2 ? [`${i}-more`] : [])], components: [], components_relations: [] });
  }
  const unified = composeUnified({ analysis: parseAnalysis(doc) });
  assert.equal(unified.nodes.length, 15);
  const capped = capLevels(unified, { max: 12 });
  assert.equal(capped.nodes.length, 12);
  assert.deepEqual(capped.more.map(group => [group.parent, group.boxes.length]), [[null, 3]]);
  // Bigger boxes stay; a kept (selected) box is always drawn.
  assert.ok(capped.more[0].boxes.every(box => box.files <= 1));
  const kept = capLevels(unified, { max: 12, keep: [capped.more[0].boxes[0].id] });
  assert.ok(kept.nodes.some(node => node.id === capped.more[0].boxes[0].id));
  assert.equal(kept.nodes.length, 12);
  assert.ok(unified.nodes.every(node => !/\+\d/.test(node.title)));
  assert.equal(capLevels(capped, { max: 12 }).more.length, 0, 'nothing more to group');
  const small = composeUnified({ analysis: parseAnalysis({ ...doc, components: doc.components.slice(0, 3) }) });
  assert.equal(capLevels(small, { max: 12 }), small, 'a level within the cap is returned as is');
});

test('without entry points a flow starts at most 3 roots, numbers their helpers as steps, and puts the rest in "N more"', () => {
  const files = {};
  const calls = [];
  for (let r = 0; r < 6; r++) {
    files[`w/r${r}.py`] = { [`r${r}`]: fn(1, 5) };
    for (const h of ['a', 'b']) {
      files[`w/h${r}${h}.py`] = { [`h${r}${h}`]: fn(1, 3) };
      calls.push([`w/r${r}.py#r${r}`, `w/h${r}${h}.py#h${r}${h}`, h === 'a' ? 2 : 3]);
    }
  }
  // r4 also calls a helper of r5, so it makes the most calls and is chosen first.
  calls.push(['w/r4.py#r4', 'w/h5a.py#h5a', 4]);
  const leaves = { w: ['W', Object.keys(files).map(file => file + '#' + Object.keys(files[file])[0])] };
  const level = flowLevel(flowAnalysis(files, leaves, calls), null, { boxId: 'w' });
  assert.equal(level.startedFrom, 'roots');
  const roots = level.nodes.filter(node => node.depth === 0).map(node => node.title);
  assert.deepEqual(roots, ['r4.py', 'r0.py', 'r1.py']);
  assert.deepEqual(level.nodes.map(node => [node.title, node.step]), [['r4.py', 1], ['r0.py', 2], ['r1.py', 3],
    ['h4a.py', 4], ['h4b.py', 5], ['h5a.py', 6], ['h0a.py', 7], ['h0b.py', 8], ['h1a.py', 9], ['h1b.py', 10]]);
  assert.equal(level.more, 8);
  assert.deepEqual(level.overflow.map(node => node.title).sort(), ['h2a.py', 'h2b.py', 'h3a.py', 'h3b.py', 'h5b.py', 'r2.py', 'r3.py', 'r5.py']);
  assert.deepEqual(level.unreached, [], 'not reached from the chosen roots: counted in "N more"');
});
