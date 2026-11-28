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
  assert.equal(node.title, 'No recorded calls from the running system');
  assert.equal(node.description, 'Static analysis coverage is partial (7 analyzed of 8 files, 1 not analyzed).');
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
