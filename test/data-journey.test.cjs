'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDataJourneys } = require('../src/data-journey.cjs');

const methods = [
  ['api', 'api/orders.py', 10, 14, 'h', 'FUNCTION'],
  ['svc', 'core/service.py', 5, 9, 's', 'FUNCTION'],
  ['repo', 'infrastructure/neo4j/repo.py', 3, 8, 'r', 'FUNCTION'],
  ['lone', 'api/other.py', 1, 4, 'l', 'FUNCTION']
];
const rows = Object.fromEntries(methods.map(([id, file, start, end, , type]) => [id, { id, qualifiedName: file.replace(/\//g, '.').replace(/\.py$/, '') + '.fn_' + id, file, start, end, type }]));
const analysis = {
  files: new Map(methods.map(([id, file]) => [file, { methods: [id] }])),
  methods: new Map(Object.entries(rows)),
  edges: [
    { from: { id: 'api' }, to: { id: 'svc' }, sites: [{ line: 11 }] },
    { from: { id: 'svc' }, to: { id: 'repo' }, sites: [{ line: 6 }] }
  ],
  components: new Map(),
  ownerOfMethod: id => ({ api: 'a', svc: 's', repo: 'r', lone: 'a' })[id]
};
const unified = { nodes: [
  { id: 'cb:a', files: ['api/orders.py', 'api/other.py'] }, { id: 'cb:s', files: ['core/service.py'] },
  { id: 'cb:r', files: ['infrastructure/neo4j/repo.py'] }, { id: 'cb:c', files: ['web/panel.tsx'] },
  { id: 'box:@runtime/neo4j', files: [] }
] };
const endpoint = (route, line, extra = {}) => ({ method: 'GET', route, file: 'api/orders.py', line, decoratorLine: line - 1,
  function: 'fn', responseModel: null, statusCode: null, operationId: null, responseKeys: [], params: [], returns: null, ...extra });
const graph = {
  edges: [{ kind: 'http', source: 'symbol:web%2Fpanel.tsx#Panel', method: 'GET', route: '/orders/{id}', targetFile: 'api/orders.py',
    targetLine: 10, file: 'web/panel.tsx', line: 7 }],
  pythonApi: {
    endpoints: [
      endpoint('/orders/{id}', 10, { responseModel: 'Out', responseKeys: [404, 422],
        params: [{ name: 'id', type: 'str', injected: false, kind: null }, { name: 'repo', type: 'Repo', injected: false, kind: null }] }),
      endpoint('/orders', 2, { method: 'POST', file: 'api/other.py', statusCode: 201, returns: 'Out',
        params: [{ name: 'body', type: 'In', injected: false, kind: null }, { name: 'q', type: 'int', injected: false, kind: null }] })
    ],
    models: [
      { file: 'api/orders.py', label: 'Out', line: 1, bases: ['BaseModel'], decorators: [], fields: [{ name: 'id', type: 'str' }], more: 0 },
      { file: 'api/orders.py', label: 'In', line: 5, bases: ['Out'], decorators: [], fields: [{ name: 'qty', type: 'int' }], more: 0 }
    ],
    aliases: [{ file: 'api/orders.py', name: 'Repo', type: 'Port', injected: true, kind: null }],
    symbols: [{ file: 'core/service.py', key: 'fn_svc', label: 'fn_svc', kind: 'function', line: 5, startLine: 5, endLine: 9,
      parameters: 'id: str', returns: 'Out' }]
  }
};
const repoText = ['', '', 'def fn_repo(self, id):', '    with self._driver.session() as session:', '        session.execute_read(self._q, id)', '', '', ''].join('\n');
const read = async file => (file === 'infrastructure/neo4j/repo.py' ? repoText : '');

test('a journey runs client, handler, logic, adapter and store from recorded evidence', async () => {
  const result = await buildDataJourneys({ root: '/x', unified, analysis, sourceGraph: graph, read });
  const journey = result.endpoints.find(item => item.id === 'GET /orders/{id}');
  assert.deepEqual(journey.steps.map(step => step.role), ['client', 'handler', 'logic', 'adapter', 'store']);
  assert.deepEqual(journey.steps.map(step => step.box), ['cb:c', 'cb:a', 'cb:s', 'cb:r', 'box:@runtime/neo4j']);
  assert.equal(journey.steps[0].function, 'Panel');
  assert.deepEqual([journey.steps[1].in, journey.steps[1].out], ['id: str', 'Out']);
  assert.deepEqual([journey.steps[2].in, journey.steps[2].out], ['id: str', 'Out']);
  assert.deepEqual(journey.input.injected, ['repo']);
  assert.deepEqual(journey.output, { type: 'Out', status: 200, errors: [404, 422] });
  assert.deepEqual(journey.store.map(item => [item.op, item.line]), [['read', 5]]);
  assert.equal(journey.steps.some(step => step.note), false);
  assert.deepEqual(result.byBox['cb:r'], { handles: [], calls: [], reads: 1, writes: 0, inTypes: [], outTypes: [] });
  assert.deepEqual(result.byBox['cb:a'].handles, ['GET /orders/{id}', 'POST /orders']);
  assert.deepEqual(result.byBox['cb:c'].calls, ['GET /orders/{id}']);
});

test('a missing link ends the journey with a note, and types come from annotations', async () => {
  const result = await buildDataJourneys({ root: '/x', unified, analysis, sourceGraph: graph, read: async () => '' });
  const journey = result.endpoints.find(item => item.id === 'GET /orders/{id}');
  assert.deepEqual(journey.steps.map(step => step.role), ['client', 'handler', 'logic', 'logic']);
  assert.equal(journey.steps.at(-1).note, 'no recorded call beyond this point');
  assert.equal(journey.store.length, 0);
  const post = result.endpoints.find(item => item.id === 'POST /orders');
  assert.deepEqual(post.input.body, { type: 'In' });
  assert.deepEqual(post.input.query, [{ name: 'q', type: 'int' }]);
  assert.equal(post.output.status, 201);
  assert.deepEqual(post.steps.map(step => step.role), ['handler']);
  assert.equal(post.steps[0].note, 'no recorded call beyond this point');
  assert.deepEqual(result.types.In.fields.map(field => field.name), ['id', 'qty']);
  assert.deepEqual(result.coverage, { endpoints: 2, withClients: 1, withStore: 0, truncated: false });
});

test('without Python routes the result is empty and says why', async () => {
  const result = await buildDataJourneys({ root: '/x', unified, analysis, sourceGraph: { edges: [] } });
  assert.deepEqual(result.endpoints, []);
  assert.match(result.coverage.reason, /Python FastAPI/);
});

// A call on a Protocol-typed parameter with no recorded call edge to the implementation.
const bridgeAnalysis = { ...analysis, edges: [analysis.edges[0]] };
const bridgeApi = (extra = {}) => ({ ...graph, pythonApi: { ...graph.pythonApi, endpoints: [graph.pythonApi.endpoints[0]],
  symbols: [
    { file: 'core/service.py', key: 'fn_svc', label: 'fn_svc', kind: 'function', line: 5, startLine: 5, endLine: 9,
      parameters: 'id: str, repo: Port', returns: 'Out', paramList: [{ name: 'id', type: 'str', injected: false, kind: null }, { name: 'repo', type: 'Port', injected: false, kind: null }] },
    { file: 'infrastructure/neo4j/repo.py', key: 'Neo.get_order_detail', label: 'get_order_detail', kind: 'method', line: 3, startLine: 3, endLine: 8,
      parameters: 'id: str', returns: 'dict', paramList: [] }
  ],
  classes: [
    { file: 'core/ports.py', key: 'Port', label: 'Port', bases: ['Protocol'], methods: ['get_order_detail'] },
    { file: 'infrastructure/neo4j/repo.py', key: 'Neo', label: 'Neo', bases: [], methods: ['get_order_detail'] },
    ...(extra.classes ?? [])
  ],
  calls: [{ file: 'core/service.py', owner: 'fn_svc', callee: 'repo.get_order_detail', line: 6 }],
  instantiations: extra.instantiations ?? [{ label: 'Neo', file: 'scripts/serve.py', line: 12 }, { label: 'Neo', file: 'tests/test_x.py', line: 1 }] } });
const bridgeRead = async file => (file.startsWith('infrastructure/neo4j/') ? repoText : '');

test('a Protocol call bridges to its single wired store implementation, marked as inferred', async () => {
  const result = await buildDataJourneys({ root: '/x', unified, analysis: bridgeAnalysis, sourceGraph: bridgeApi(), read: bridgeRead });
  const journey = result.endpoints[0];
  assert.deepEqual(journey.steps.map(step => step.role), ['client', 'handler', 'logic', 'adapter', 'store']);
  assert.equal(journey.steps[3].function, 'repo.fn_repo');
  assert.equal(journey.steps[3].inferred.rule,
    'port → implementation (Protocol method name, single implementation, wired in scripts/serve.py:12)');
  assert.ok(journey.steps[4].inferred);
  assert.deepEqual(journey.store.map(item => [item.op, item.line]), [['read', 5]]);
  assert.equal(journey.steps.some(step => step.note), false);
});

test('the port bridge is refused with two store implementations or an implementation nobody constructs', async () => {
  const twin = { file: 'infrastructure/neo4j/other.py', key: 'Other', label: 'Other', bases: [], methods: ['get_order_detail'] };
  const two = await buildDataJourneys({ root: '/x', unified, analysis: bridgeAnalysis, sourceGraph: bridgeApi({ classes: [twin] }), read: bridgeRead });
  assert.equal(two.endpoints[0].steps.some(step => step.role === 'adapter'), false);
  assert.equal(two.endpoints[0].steps.at(-1).note, 'no recorded call beyond this point');
  const unwired = await buildDataJourneys({ root: '/x', unified, analysis: bridgeAnalysis,
    sourceGraph: bridgeApi({ instantiations: [{ label: 'Neo', file: 'tests/test_x.py', line: 1 }] }), read: bridgeRead });
  assert.equal(unwired.endpoints[0].steps.some(step => step.role === 'store'), false);
  assert.equal(unwired.endpoints[0].steps.at(-1).note, 'no recorded call beyond this point');
});

test('types unfold one level of nested model types', async () => {
  const api = { ...graph.pythonApi, models: [...graph.pythonApi.models,
    { file: 'api/orders.py', label: 'Inner', line: 9, bases: ['BaseModel'], decorators: [], fields: [{ name: 'deep', type: 'Deepest' }], more: 0 },
    { file: 'api/orders.py', label: 'Deepest', line: 12, bases: ['BaseModel'], decorators: [], fields: [], more: 0 }] };
  api.models[0] = { ...api.models[0], fields: [{ name: 'inner', type: 'list[Inner]' }] };
  const result = await buildDataJourneys({ root: '/x', unified, analysis, sourceGraph: { ...graph, pythonApi: api }, read });
  assert.ok(result.types.Inner);
  assert.equal(result.types.Deepest, undefined);
});
