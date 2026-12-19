const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline/promises');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const test = require('node:test');
const { snapshot, validateFocus, VIEW } = require('../src/snapshot.cjs');
const { beginTurn, endTurn, recordTouched } = require('../src/turns.cjs');
const { saveModel } = require('../src/system-model.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');
const unifiedFixture = require('./fixtures/unified-map.cjs');
const { compareRefs } = require('../src/branch-overview.cjs');
const { SUMMARY_FILE, GIT_FOCUS_FILE } = require('../src/branch-summary.cjs');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assessment-mcp-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  write('README.md', '# Service\n\nThe fixture evaluates import relationships and claim anchoring.\n');
  git('add', '.');
  git('commit', '-qm', 'before installation');
  const beforeInstallation = git('rev-parse', 'HEAD');
  write('api/main.ts', "import { store } from '../db/store';\nexport const run = () => store();\n");
  write('db/store.ts', 'export function store() { return 1; }\n');
  write('design.md', '# Design\n\nThe API uses the store.\n');
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [
    { id: 'imports', doc: 'design.md', quote: 'The API uses the store.', kind: 'structural', time: 'current',
      predicate: { op: 'depends_on', args: ['api/main.ts', 'db/store.ts'] } },
    { id: 'unlinked', doc: 'design.md', quote: 'A future idea.', kind: 'descriptive', time: 'forward' }
  ] }));
  git('add', '.');
  git('commit', '-qm', 'fixture');
  return { root, write, git, beforeInstallation };
}

function client(t, root, env = process.env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'serve', root],
    { stdio: ['pipe', 'pipe', 'pipe'], env });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => stderr += chunk);
  child.stdin.on('error', () => {});
  t.after(() => child.kill());
  let nextId = 0;
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  async function read() {
    const reply = await lines.next();
    assert.ok(!reply.done, stderr || 'Server closed without replying');
    return JSON.parse(reply.value);
  }
  async function request(method, params) {
    const id = ++nextId;
    send({ jsonrpc: '2.0', id, method, params });
    const response = await read();
    assert.equal(response.id, id);
    assert.equal(response.jsonrpc, '2.0');
    return response;
  }
  async function call(name, args = {}, isError = false) {
    const { result } = await request('tools/call', { name, arguments: args });
    assert.equal(result.isError, isError);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    const data = JSON.parse(result.content[0].text);
    assert.match(data.fingerprint, /^[a-f0-9]{64}$/);
    return data;
  }
  async function close() {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.equal((await lines.next()).done, true, 'Unexpected extra stdout');
    assert.equal(stderr, '');
  }
  return { child, send, read, request, call, close };
}

const apiBox = {
  id: 'box:@runtime/api', level: 0, title: 'API', kind: 'service', role: 'Serves requests',
  tech: ['TypeScript'], code: ['api/main.ts'], behaviours: [{ name: 'serves a request', file: 'api/main.test.ts', line: 4 }],
  responsibilities: ['Read the store'], docs: ['design.md'], children: ['box:api/main.ts'], hash: 'api'
};
const dbBox = {
  id: 'box:@runtime/db', level: 0, title: 'Store', kind: 'store', role: 'Stores records',
  tech: [], code: ['db/store.ts'], behaviours: [], responsibilities: [], docs: [], children: [], hash: 'db'
};
const leafBox = {
  id: 'box:api/main.ts', level: 1, title: 'main.ts', kind: 'file', role: 'Entry point',
  tech: [], code: ['api/main.ts'], behaviours: [], responsibilities: [], docs: [], children: [], hash: 'main'
};
const semanticEdge = { from: apiBox.id, to: dbBox.id, kind: 'db', label: 'reads records' };
const semanticModel = {
  nodes: [apiBox, dbBox, leafBox],
  edges: [{ ...semanticEdge, evidence: [{ file: 'api/main.ts', line: 2 }] }],
  meta: { runtimeDetected: true }
};

const analysisPath = '.codeboarding/analysis.json';
const web = unifiedFixture.runtimeId('web');
const shared = 'box:@cb-shared';
const outside = 'box:@cb-outside';
const handlers = 'cb:2.1';
const inner = 'cb:2.1.10';
const route = 'cb:2.2';

async function unifiedWorkspace(t, configure = () => {}) {
  const workspace = fixture(t);
  const analysis = structuredClone(unifiedFixture.analysis);
  const model = structuredClone(unifiedFixture.model);
  configure({ analysis, model });
  workspace.write(analysisPath, JSON.stringify(analysis));
  await saveModel(workspace.root, model);
  return workspace;
}

test('get_component returns unified membership, call directions, and runtime evidence', async t => {
  const { root } = await unifiedWorkspace(t, ({ analysis }) => {
    analysis.components.push({ ...analysis.components[0], component_id: '12', name: 'Unused', file_methods: [] });
  });
  const server = client(t, root);
  const component = await server.call('get_component', { id: handlers });
  assert.deepEqual(component, {
    id: handlers, title: 'Web handlers', kind: 'component', source: 'codeboarding',
    description: 'Web handlers description', componentDescription: null,
    fileCount: 1, files: ['web/handlers.js'], methodCount: 2,
    keyEntities: [{ qualifiedName: 'outer', file: 'web/handlers.js', line: 1 },
      { qualifiedName: 'unlocated', file: null, line: null }],
    relations: {
      calls: [
        { other: route, label: 'calls API / dispatches', isStatic: true, hasCallSites: true,
          callSites: [{ file: 'web/handlers.js', line: 7 }] },
        { other: 'cb:11', label: 'runs tool', isStatic: true, hasCallSites: true,
          callSites: [{ file: 'web/handlers.js', line: 9 }] }
      ],
      calledBy: [{ other: route, label: 'replies', isStatic: true, hasCallSites: true,
        callSites: [{ file: 'api/routes.js', line: 12 }] }],
      inferred: [{ direction: 'outgoing', other: route, label: 'documents endpoint', isStatic: true,
        hasCallSites: false, callSites: [] }]
    },
    runtimeFlows: [
      { from: unifiedFixture.runtimeId('user'), to: handlers, kind: 'runs', label: 'Uses',
        evidence: [{ file: 'web/handlers.js', line: 2 }] },
      { from: handlers, to: unifiedFixture.runtimeId('api'), kind: 'http', label: 'Request',
        evidence: [{ file: 'web/handlers.js', line: 5 }, { file: 'web/handlers.js', line: 35 }] }
    ],
    children: ['cb:2.1.2', inner], truncated: false, fingerprint: component.fingerprint,
    analysisFingerprint: component.analysisFingerprint, modelFingerprint: component.modelFingerprint
  });
  const runtime = await server.call('get_component', { id: web });
  assert.equal(runtime.source, 'runtime');
  assert.equal(runtime.methodCount, 4);
  assert.deepEqual(runtime.children, [handlers, 'cb:10']);
  assert.deepEqual((await server.call('get_component', { id: shared })).children, ['cb:11']);
  assert.deepEqual((await server.call('get_component', { id: outside })).children, ['cb:12']);
  await server.close();
});

test('get_component separates inferred relations and preserves their site provenance', async t => {
  const { root } = await unifiedWorkspace(t, ({ analysis }) => {
    analysis.components_relations.push(
      { src_id: '2.1.10', dst_id: '2.2', relation: 'possible dispatch', is_static: false,
        key_edges: [['inner', 'route']] },
      { src_id: '10', dst_id: '2.1.10', relation: 'possible caller', is_static: true, key_edges: [] }
    );
  });
  const server = client(t, root);
  const { relations } = await server.call('get_component', { id: handlers });
  assert.ok(relations.calls.some(edge => edge.other === route && edge.label.includes('dispatches')));
  assert.ok(!relations.calls.some(edge => edge.label.includes('possible dispatch')));
  assert.deepEqual(relations.inferred, [
    { direction: 'outgoing', other: route, label: 'documents endpoint', isStatic: true, hasCallSites: false, callSites: [] },
    { direction: 'outgoing', other: route, label: 'possible dispatch', isStatic: false,
      hasCallSites: true, callSites: [{ file: 'web/handlers.js', line: 7 }] },
    { direction: 'incoming', other: 'cb:10', label: 'possible caller', isStatic: true, hasCallSites: false,
      callSites: [] }
  ]);
  await server.close();
});

test('get_overview adds Level 0 unified nodes and lifted edges', async t => {
  const { root } = await unifiedWorkspace(t);
  const server = client(t, root);
  const overview = await server.call('get_overview');
  const { map } = overview;
  assert.equal(overview.level, 'semantic');
  assert.deepEqual(map.nodes.map(node => node.id), [
    shared, unifiedFixture.runtimeId('api'), unifiedFixture.runtimeId('store'), unifiedFixture.runtimeId('user'), web
  ]);
  assert.deepEqual(map.nodes.find(node => node.id === web),
    { id: web, title: 'Web app', kind: 'app', counts: { files: 3, methods: 4 } });
  assert.ok(map.edges.some(edge => edge.from === web && edge.to === shared && edge.kind === 'calls'));
  assert.ok(map.edges.some(edge => edge.from === web && edge.to === unifiedFixture.runtimeId('api') &&
    edge.kind === 'http' && edge.label === 'Request'));
  assert.equal(map.truncated, false);
  assert.deepEqual((await server.call('get_overview', { level: 'file' })).map, map);
  await server.close();
});

test('focus_view publishes exact unified IDs and get_view_state resolves them', async t => {
  const { root, write } = await unifiedWorkspace(t, ({ analysis }) => {
    analysis.components = analysis.components.filter(component => component.component_id !== '10');
  });
  const server = client(t, root);
  const runtime = await server.call('get_component', { id: web });
  assert.equal(runtime.componentDescription, 'Web handlers description');
  for (const id of [web, shared, inner]) {
    const result = await server.call('focus_view', { id, note: 'Inspect unified component.' });
    assert.equal(result.focus, VIEW);
    const draft = JSON.parse(fs.readFileSync(path.join(root, VIEW), 'utf8'));
    assert.deepEqual(draft.nodes, [id]);
    assert.equal(draft.action, 'focus');
    assert.equal(draft.fingerprint, result.fingerprint);
    assert.match(draft.analysisFingerprint, /^[a-f0-9]{64}$/);
    assert.match(draft.modelFingerprint, /^[a-f0-9]{64}$/);
  }
  const worker = new Worker(path.resolve(__dirname, '../src/worker.cjs'), {
    workerData: { root, includeMapState: true, options: {} }
  });
  t.after(() => worker.terminate());
  const [{ result: snapshotResult, error }] = await once(worker, 'message');
  assert.equal(error, undefined);
  assert.deepEqual(snapshotResult.focus?.nodes, [inner]);
  assert.equal(snapshotResult.focus.action, 'focus');
  write('.architecture-assessment/selection.json', JSON.stringify({
    fingerprint: runtime.fingerprint, nodes: [inner]
  }));
  const view = await server.call('get_view_state');
  assert.deepEqual(view.focus.nodes, [inner]);
  assert.deepEqual(view.selection, [{ id: inner, label: 'Inner handler', file: 'web/handlers.js' }]);
  for (const name of ['get_component', 'focus_view']) {
    const error = await server.call(name, { id: handlers }, true);
    assert.match(error.error, /Unknown unified map ID/);
    assert.equal(error.unknownId, handlers);
    assert.ok(error.suggestions.includes(inner));
  }
  assert.deepEqual((await server.call('get_view_state')).focus.nodes, [inner]);
  const differentAnalysis = structuredClone(unifiedFixture.analysis);
  differentAnalysis.description = 'Reanalysis with the same component IDs';
  write(analysisPath, JSON.stringify(differentAnalysis));
  assert.equal((await server.call('get_view_state')).focus, null);
  await server.call('focus_view', { id: inner });
  await saveModel(root, { ...unifiedFixture.model, meta: { ...unifiedFixture.model.meta, regenerated: true } });
  assert.equal((await server.call('get_view_state')).focus, null);
  const staleWorker = new Worker(path.resolve(__dirname, '../src/worker.cjs'), {
    workerData: { root, includeMapState: true, options: {} }
  });
  t.after(() => staleWorker.terminate());
  const [{ result: staleSnapshot }] = await once(staleWorker, 'message');
  assert.equal(staleSnapshot.focus, undefined);
  await server.close();
});

test('focus_view rejects stale analysis or model fingerprints before publishing a unified focus', async t => {
  const { root, write } = await unifiedWorkspace(t);
  const server = client(t, root);
  const { analysisFingerprint, modelFingerprint } = await server.call('get_overview');
  assert.match(analysisFingerprint, /^[a-f0-9]{64}$/);
  assert.match(modelFingerprint, /^[a-f0-9]{64}$/);
  const component = await server.call('get_component', { id: inner });
  assert.equal(component.analysisFingerprint, analysisFingerprint);
  assert.equal(component.modelFingerprint, modelFingerprint);
  await server.call('focus_view', { id: handlers, analysisFingerprint, modelFingerprint });
  const saved = fs.readFileSync(path.join(root, VIEW), 'utf8');

  write(analysisPath, JSON.stringify({ ...unifiedFixture.analysis, description: 'New analysis with the same IDs' }));
  const analysisError = await server.call('focus_view', { id: inner, analysisFingerprint }, true);
  assert.match(analysisError.error, /analysisFingerprint does not match.*get_component/);
  const missingId = await server.call('focus_view', { id: 'cb:removed', analysisFingerprint }, true);
  assert.match(missingId.error, /analysisFingerprint does not match.*get_component/);
  assert.equal(fs.readFileSync(path.join(root, VIEW), 'utf8'), saved);
  const fresh = await server.call('get_component', { id: inner });
  assert.notEqual(fresh.analysisFingerprint, analysisFingerprint);

  await saveModel(root, { ...unifiedFixture.model, meta: { ...unifiedFixture.model.meta, regenerated: true } });
  const modelError = await server.call('focus_view', { id: inner, modelFingerprint }, true);
  assert.match(modelError.error, /modelFingerprint does not match.*get_component/);
  assert.equal(fs.readFileSync(path.join(root, VIEW), 'utf8'), saved);

  const bare = await server.call('focus_view', { id: inner });
  assert.match(bare.note, /Bound to the current unified analysis/);
  assert.equal(bare.analysisFingerprint, fresh.analysisFingerprint);
  assert.notEqual(bare.modelFingerprint, modelFingerprint);
  assert.deepEqual((await server.call('get_view_state')).focus.nodes, [inner]);
  await server.close();
});

test('compare_branches unified mode returns the commit-bound map from the native engine, scoped to a box',
  { skip: process.platform === 'win32' }, async t => {
    const { root, git, write } = fixture(t);
    const sourceFile = 'web/handlers.js';
    write(sourceFile, 'export function handle() { return 1; }\n');
    git('add', sourceFile);
    git('commit', '-qm', 'Baseline source');
    const base = git('rev-parse', 'HEAD');
    git('branch', 'baseline', base);
    git('checkout', '-qb', 'feature');
    write(sourceFile, 'export function handle() { return 2; }\nexport function extra() { return handle(); }\n');
    git('add', sourceFile);
    git('commit', '-qm', 'Head revision');
    const head = git('rev-parse', 'HEAD');
    // The worktree differs from the committed head; the comparison must use the commits.
    write(sourceFile, '// uncommitted\n');
    const server = client(t, root);
    const refs = { target: 'refs/heads/baseline', branch: 'refs/heads/feature', mode: 'unified' };
    const whole = await server.call('compare_branches', refs);
    assert.deepEqual([whole.base, whole.head, whole.mode], [base, head, 'unified']);
    assert.match(whole.map.nodes.map(node => node.title).join(' '), /\S/);
    const changed = whole.map.nodes.find(node => node.change.status !== 'unchanged');
    assert.ok(changed, 'the committed change shows on the map');
    const scoped = await server.call('compare_branches', { ...refs, id: changed.id });
    assert.ok(scoped.map.nodes.some(node => node.id === changed.id));
    assert.ok(scoped.map.nodes.length <= whole.map.nodes.length);
    assert.match((await server.call('compare_branches', { ...refs, id: 'cb:unknown' }, true)).error, /Unknown comparison box/);
    await server.close();
  });

test('unified MCP tools report missing analysis and support analysis without runtime boxes', async t => {
  const { root, write } = fixture(t);
  const server = client(t, root);
  assert.equal(Object.hasOwn(await server.call('get_overview'), 'map'), false);
  for (const name of ['get_component', 'focus_view']) {
    assert.match((await server.call(name, { id: handlers }, true)).error, /Missing \.codeboarding\/analysis\.json/);
  }
  write(analysisPath, JSON.stringify(unifiedFixture.analysis));
  const { map, analysisFingerprint, modelFingerprint } = await server.call('get_overview');
  assert.deepEqual(map.nodes.map(node => node.id), ['cb:2', 'cb:10', 'cb:11']);
  assert.equal(modelFingerprint, null);
  const component = await server.call('get_component', { id: handlers });
  assert.deepEqual(component.runtimeFlows, []);
  assert.equal(component.modelFingerprint, null);
  await server.call('focus_view', { id: handlers, analysisFingerprint, modelFingerprint });
  assert.deepEqual((await server.call('get_view_state')).focus.nodes, [handlers]);
  await server.close();
});

test('invalid unified analysis preserves existing overview and runtime focus tools', async t => {
  const { root, write } = fixture(t);
  await saveModel(root, semanticModel);
  const server = client(t, root);
  const overview = await server.call('get_overview', { level: 'file' });
  write(analysisPath, '{');
  const { mapError, ...fallback } = await server.call('get_overview', { level: 'file' });
  assert.match(mapError, /analysis\.json.*valid JSON/);
  assert.deepEqual(fallback, overview);
  for (const name of ['get_component', 'focus_view']) {
    assert.equal((await server.call(name, { id: handlers }, true)).error, mapError);
  }
  await server.call('focus_view', { id: apiBox.id });
  write('.architecture-assessment/selection.json', JSON.stringify({
    fingerprint: overview.fingerprint, nodes: [apiBox.id]
  }));
  const view = await server.call('get_view_state');
  assert.deepEqual(view.focus.nodes, [apiBox.id]);
  assert.deepEqual(view.selection, [{ id: apiBox.id, label: 'API', file: 'api/main.ts' }]);
  await server.close();
});

test('unified MCP overview and component evidence are capped', async t => {
  const files = Array.from({ length: 55 }, (_, index) => `web/fixture-${String(index).padStart(2, '0')}.js`);
  const { root } = await unifiedWorkspace(t, ({ analysis, model }) => {
    for (const file of files) analysis.files[file] = { methods: {} };
    analysis.edges.find(([from, to]) => from === 'inner' && to === 'route')[2] =
      Array.from({ length: 60 }, (_, index) => [index + 1, 2]);
    model.edges[0].evidence =
      Array.from({ length: 35 }, (_, index) => unifiedFixture.site('web/handlers.js', index + 1));
    const services = Array.from({ length: 16 }, (_, index) => 'extra-' + index);
    model.nodes.push(...services.map(name => unifiedFixture.box(name, 'service', name)));
    model.edges.push(...services.flatMap(from => services.filter(to => from !== to)
      .map(to => unifiedFixture.flow(from, to, 'http', 'Request', []))));
  });
  const server = client(t, root);
  const { map } = await server.call('get_overview');
  assert.equal(map.nodes.length + map.edges.length, 200);
  assert.equal(map.truncated, true);
  const nodeIds = new Set(map.nodes.map(node => node.id));
  assert.ok(map.edges.every(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to)));
  const runtime = await server.call('get_component', { id: web });
  assert.equal(runtime.fileCount, files.length + 3);
  assert.deepEqual(runtime.files, ['web/a.js', 'web/b.js', ...files.slice(0, 48)]);
  assert.equal(runtime.runtimeFlows.find(flow => flow.kind === 'http').evidence.length, 12);
  assert.equal(runtime.truncated, true);
  const component = await server.call('get_component', { id: inner });
  const calls = component.relations.calls.find(relation => relation.other === route);
  assert.deepEqual(calls.callSites.map(site => site.line), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(calls.callSites.every(site => site.file === 'web/handlers.js'));
  assert.equal(component.truncated, true);
  await server.close();
});

test('semantic overview returns level-0 boxes with roles and labels', async t => {
  const { root } = fixture(t);
  await saveModel(root, semanticModel);
  const server = client(t, root);
  const summary = ({ id, title, kind, role, tech }) => ({ id, title, kind, role, tech });
  const overview = await server.call('get_overview');
  assert.equal(overview.level, 'semantic');
  assert.deepEqual(overview.nodes, [apiBox, dbBox].map(summary));
  assert.deepEqual(overview.edges, [semanticEdge]);
  const drill = await server.call('get_overview', { level: 'semantic', id: apiBox.id });
  assert.deepEqual(drill.nodes, [summary(leafBox)]);
  assert.deepEqual(drill.edges, []);
  await server.close();
});

test('get_element returns a box with code paths and behaviours', async t => {
  const { root } = fixture(t);
  await saveModel(root, semanticModel);
  const server = client(t, root);
  assert.deepEqual((await server.call('get_element', { id: apiBox.id })).element, apiBox);
  const missing = await server.call('get_element', { id: 'box:api/man.ts' }, true);
  assert.ok(missing.suggestions.includes(leafBox.id));
  await server.close();
});

test('focus and highlight accept box IDs and old node IDs', async t => {
  const { root, write } = fixture(t);
  await saveModel(root, semanticModel);
  const graph = await snapshot(root);
  write('.architecture-assessment/selection.json', JSON.stringify({ fingerprint: graph.fingerprint, nodes: [apiBox.id] }));
  const server = client(t, root);
  await server.call('focus_view', { id: apiBox.id, level: 'semantic', note: 'Inspect API responsibilities.' });
  const persisted = JSON.parse(fs.readFileSync(path.join(root, VIEW), 'utf8'));
  assert.equal(persisted.action, 'focus');
  assert.deepEqual(persisted.nodes, [apiBox.id]);
  const view = await server.call('get_view_state');
  assert.deepEqual(view.focus.nodes, [apiBox.id]);
  assert.deepEqual(view.selection, [{ id: apiBox.id, label: 'API', file: 'api/main.ts' }]);
  const ids = [apiBox.id, 'file:db/store.ts'];
  await server.call('highlight', { nodes: [...ids, apiBox.id] });
  assert.deepEqual((await server.call('get_view_state')).highlights, ids);
  await server.call('highlight', { nodes: [...ids, 'box:missing'] }, true);
  assert.deepEqual((await server.call('get_view_state')).highlights, ids);
  await server.close();
});

test('system/component/file/symbol levels are unchanged when a semantic model exists', async t => {
  const { root } = fixture(t);
  const server = client(t, root);
  const levels = ['system', 'component', 'file', 'symbol'];
  const legacy = [];
  for (const level of levels) legacy.push(await server.call('get_overview', { level }));
  const fallback = await server.call('get_overview');
  assert.match(fallback.note, /build architecture map/i);
  assert.deepEqual(fallback.nodes, legacy[0].nodes);
  assert.deepEqual(fallback.relations, legacy[0].relations);
  assert.deepEqual(await server.call('get_overview', { id: apiBox.id }), fallback);
  await saveModel(root, semanticModel);
  for (const [index, level] of levels.entries()) {
    assert.deepEqual(await server.call('get_overview', { level }), legacy[index]);
  }
  await server.close();
});

test('serve exchanges MCP messages with a real client and advertises available tools', { timeout: 30000 }, async t => {
  const { root, write, git, beforeInstallation } = fixture(t);
  const revision = git('rev-parse', 'HEAD');
  await beginTurn(root, 'mcp', 0);
  write('db/store.ts', 'export function store() { return 2; }\n');
  await recordTouched(root, 'mcp', 0, 'db/store.ts');
  const turn = await endTurn(root, 'mcp', 0);
  const graph = await snapshot(root);
  write('.architecture-assessment/selection.json', JSON.stringify({
    fingerprint: graph.fingerprint, nodes: [{ id: 'file:api/main.ts', label: 'main.ts' }],
    level: 'file', perspective: 'architecture', type: 'graph'
  }));

  const server = client(t, root);
  const initialized = await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  assert.equal(typeof initialized.result.serverInfo.version, 'string');
  server.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const { result: list } = await server.request('tools/list');
  assert.deepEqual(list.tools.map(tool => tool.name), [
    'get_overview', 'get_component', 'get_element', 'get_dependencies', 'get_changes', 'get_intent', 'get_view_state', 'focus_view', 'highlight',
    'list_features', 'show_feature', 'show_file', 'get_insights',
    'compare_branches', 'post_branch_summary', 'get_forecast', 'get_level_facts', 'post_explanation', 'get_naming_facts', 'post_box_names', 'readiness'
  ]);
  assert.ok(list.tools.every(tool => tool.description && tool.inputSchema.type === 'object'));

  const overview = await server.call('get_overview');
  assert.equal(overview.fingerprint, graph.fingerprint);
  assert.ok(overview.nodes.some(node => node.id === 'component:api'));
  assert.ok(overview.relations.some(edge => edge.source === 'component:api' && edge.target === 'component:db'));

  const element = await server.call('get_element', { id: 'file:api/main.ts' });
  assert.equal(element.element.id, 'file:api/main.ts');
  assert.ok(element.relations.some(edge => edge.target === 'file:db/store.ts'));
  assert.equal(element.evidence[0].file, 'api/main.ts');
  assert.equal(element.attribution.author, 'Fixture');

  const dependencies = await server.call('get_dependencies', { id: 'file:api/main.ts' });
  assert.ok(dependencies.dependencies.some(edge => edge.target === 'file:db/store.ts'));
  assert.deepEqual(dependencies.dependents, []);

  const changes = await server.call('get_changes', { session: 'mcp', index: 0 });
  assert.equal(changes.turns[0].fingerprint, turn.fingerprint);
  assert.ok(changes.turns[0].changed.some(node => node.id === 'file:db/store.ts'));
  assert.equal((await server.call('get_changes', { sinceCommit: revision })).turns.length, 1);
  assert.deepEqual((await server.call('get_changes', { sinceCommit: beforeInstallation })).turns, []);

  const intent = await server.call('get_intent', { element: 'component:api', document: 'design.md', status: 'holds', time: 'current' });
  assert.deepEqual(intent.claims.map(claim => claim.id), ['imports']);
  assert.deepEqual(intent.claims[0].lines, [3, 3]);
  assert.equal(intent.claims[0].status, 'holds');
  assert.equal((await server.call('get_intent', { time: 'forward' })).claims[0].id, 'unlinked');
  const cliIntent = JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'intent', root, '--claims', path.join(root, '.architecture-assessment/claims.json')
  ], { encoding: 'utf8' }));
  assert.deepEqual((await server.call('get_intent')).claims.map(({ id, status }) => [id, status]),
    cliIntent.statuses.map(({ claimId, value }) => [claimId, value]));

  const view = await server.call('get_view_state');
  assert.equal(view.level, 'file');
  assert.equal(view.selection[0].id, 'file:api/main.ts');
  await server.call('focus_view', { id: 'file:api/main.ts', level: 'file', perspective: 'intent', type: 'graph', note: 'Inspect the import.' });
  const draft = JSON.parse(fs.readFileSync(path.join(root, VIEW), 'utf8'));
  assert.deepEqual(validateFocus(draft, graph).nodes, ['file:api/main.ts']);
  assert.deepEqual(draft.notes, ['Inspect the import.']);
  assert.deepEqual((await snapshot(root)).focus.nodes, ['file:api/main.ts']);
  assert.equal((await server.call('get_view_state')).perspective, 'intent');

  await server.call('highlight', { nodes: ['file:api/main.ts', 'file:db/store.ts'], note: 'Follow both files.' });
  assert.deepEqual((await snapshot(root)).focus.nodes, ['file:api/main.ts', 'file:db/store.ts']);
  assert.deepEqual((await server.call('get_view_state')).highlights, ['file:api/main.ts', 'file:db/store.ts']);
  const missing = await server.call('focus_view', { id: 'file:api/mian.ts' }, true);
  assert.ok(missing.suggestions.includes('file:api/main.ts'));
  assert.ok(missing.suggestions.length <= 5);
  assert.deepEqual((await snapshot(root)).focus.nodes, ['file:api/main.ts', 'file:db/store.ts']);

  fs.rmSync(path.join(root, '.architecture-assessment/claims.json'));
  const empty = await server.call('get_intent');
  assert.deepEqual(empty.claims, []);
  assert.match(empty.note, /claims.json/);
  assert.equal((await server.call('get_intent', { session: 'mcp', index: 0 })).claims.length, 2);
  assert.equal((await server.request('not/a/method')).error.code, -32601);
  server.child.stdin.write('{broken\n');
  assert.equal((await server.read()).error.code, -32700);
  await server.close();
});

test('v2.2d MCP exposes resolved operands for live and recorded claims', { timeout: 30000 }, async t => {
  const { root, write } = fixture(t);
  write('src/run.ts', 'export function run() {}');
  const predicate = { op: 'exists', args: ['run.ts'] };
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [
    { id: 'run', kind: 'structural', time: 'forward', predicate }
  ] }));
  await beginTurn(root, 'resolved', 0);
  await endTurn(root, 'resolved', 0);

  const server = client(t, root);
  for (const args of [{}, { session: 'resolved', index: 0 }]) {
    const { claims: [claim] } = await server.call('get_intent', args);
    assert.equal(claim.status, 'holds');
    assert.deepEqual(claim.predicate, predicate);
    assert.deepEqual(claim.resolvedArgs, ['src/run.ts']);
    const { claims } = await server.call('get_intent', { ...args, element: 'file:src/run.ts' });
    assert.deepEqual(claims.map(item => item.id), ['run']);
  }
  await server.close();
});

test('v2.2f MCP omits an oversized resolved operand and flags the claim', { timeout: 30000 }, async t => {
  const { root, write } = fixture(t);
  const file = 'long-source-prefix/a.ts';
  // Build a qualified name longer than the response limit using ordinary symbol segments.
  const scopes = Array.from({ length: 9 }, (_, index) => `scope${index}`.padEnd(110, 'x'));
  const leaf = 'x'.repeat(11);
  const symbol = [...scopes, leaf].join('.');
  const operand = `a.ts#${symbol}`;
  const boundarySymbol = symbol.slice(0, 1024 - file.length - 1);
  const boundaryOperand = `a.ts#${boundarySymbol}`;
  const nestedFunctions = scopes.map(name => `function ${name}() {`).join('\n');
  write(file, `${nestedFunctions}\nfunction ${leaf}() {}\nfunction x() {}\n${'}'.repeat(scopes.length)}`);
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [
    { id: 'oversized', kind: 'structural', predicate: { op: 'exists', args: [operand] } },
    { id: 'boundary', kind: 'structural', predicate: { op: 'exists', args: [boundaryOperand] } },
  ] }));
  await beginTurn(root, 'resolution-size', 0);
  await endTurn(root, 'resolution-size', 0);

  const server = client(t, root);
  for (const args of [{}, { session: 'resolution-size', index: 0 }]) {
    const { claims, truncated } = await server.call('get_intent', { ...args, element: `file:${file}` });
    assert.equal(truncated, false);
    assert.deepEqual(claims.map(claim => [claim.id, claim.status]), [['oversized', 'holds'], ['boundary', 'holds']]);
    const [oversized, boundary] = claims;
    assert.equal(oversized.truncated, true);
    assert.equal(Object.hasOwn(oversized, 'resolvedArgs'), false);
    assert.deepEqual(oversized.predicate.args, [operand]);
    assert.equal(Object.hasOwn(boundary, 'truncated'), false);
    assert.deepEqual(boundary.resolvedArgs, [`${file}#${boundarySymbol}`]);
  }
  await server.close();
});

test('MCP reports the latest completed turn and keeps edited claims pending until refreshed', { timeout: 30000 }, async t => {
  const { root, write } = fixture(t);
  await beginTurn(root, 'first', 0);
  await beginTurn(root, 'second', 0);
  await endTurn(root, 'second', 0);
  write('design.md', '# Design\n\nThe architecture document changed.\n');
  await endTurn(root, 'first', 0);
  const server = client(t, root);
  assert.equal((await server.call('get_changes')).turns[0].session, 'first');
  assert.equal((await server.call('get_intent', { status: 'pending' })).claims.length, 2);
  await beginTurn(root, 'first', 1);
  assert.deepEqual((await endTurn(root, 'first', 1)).statusChanges, []);
  assert.equal((await server.call('get_intent', { status: 'pending' })).claims.length, 2);
  const claimsFile = path.join(root, '.architecture-assessment/claims.json');
  write('.architecture-assessment/claims.json', fs.readFileSync(claimsFile));
  assert.deepEqual((await server.call('get_intent', { status: 'pending' })).claims, []);
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [{
    id: 'imports', doc: 'design.md', quote: 'The architecture document changed.', kind: 'descriptive'
  }] }));
  assert.deepEqual((await server.call('get_intent')).claims.map(({ id, status }) => [id, status]),
    [['imports', 'unchecked']]);
  await server.close();
});

test('MCP exposes the same actionable fix prompt for live and recorded claims', { timeout: 30000 }, async t => {
  const { root, write } = fixture(t);
  write('design.md', '# Design\n\nThe API exists.\nThe UI is planned.\nThere is a search module.\nAn export module is planned.\nA store rewrite is planned.\n');
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [
    { id: 'holds', doc: 'design.md', quote: 'The API exists.', kind: 'structural',
      predicate: { op: 'exists', args: ['api/main.ts'] } },
    { id: 'built', doc: 'design.md', quote: 'The UI is planned.', kind: 'structural', time: 'forward',
      predicate: { op: 'exists', args: ['api/main.ts'] } },
    { id: 'missing', doc: 'design.md', quote: 'There is a search module.', kind: 'structural',
      predicate: { op: 'exists', args: ['api/search.ts'] } },
    { id: 'open', doc: 'design.md', quote: 'An export module is planned.', kind: 'structural', time: 'forward',
      predicate: { op: 'exists', args: ['api/export.ts'] } },
    { id: 'artifact', doc: 'design.md', quote: 'A store rewrite is planned.', kind: 'structural', time: 'forward', scope: 'part',
      predicate: { op: 'exists', args: ['db/store.ts'] } }
  ] }));
  await beginTurn(root, 'prompts', 0);
  await endTurn(root, 'prompts', 0);
  const server = client(t, root);
  const resolution = 'Decide whether the document or the code is out of date. Make the smaller correct change to one of them, explain which and why, and do not change anything else.';
  const { claims } = await server.call('get_intent');
  const [holds, built, missing, open, artifact] = claims;
  const documentUpdate = 'Update the project document to reflect the verified state of the code. Explain what changed in the document and why.';
  assert.equal(Object.hasOwn(open, 'fixPrompt'), false);
  assert.match(artifact.fixPrompt, /PLANNED, ARTIFACT EXISTS/);
  assert.ok(artifact.fixPrompt.endsWith(documentUpdate));
  assert.equal(Object.hasOwn(holds, 'fixPrompt'), false);
  assert.equal(built.fixPrompt, [
    'The project document design.md:4 says: "The UI is planned.".',
    'The architecture check exists(api/main.ts) returned PLANNED, NOW BUILT (document out of date).',
    ...(built.evidence.length ? [`Evidence: ${built.evidence.join('; ')}`] : []),
    documentUpdate
  ].join('\n'));
  assert.equal(missing.fixPrompt, [
    'The project document design.md:5 says: "There is a search module.".',
    'The architecture check exists(api/search.ts) returned MISMATCH (not built).',
    ...(missing.evidence?.length ? [`Evidence: ${missing.evidence.join('; ')}`] : []),
    ...(missing.hints?.length ? [`Hints: ${missing.hints.join('; ')}`] : []),
    resolution
  ].join('\n'));
  const recorded = await server.call('get_intent', { session: 'prompts', index: 0 });
  assert.deepEqual(recorded.claims.map(item => item.fixPrompt), claims.map(item => item.fixPrompt));
  await server.close();
});

test('MCP accepts long symbol IDs and intent filters for filenames with hash and percent characters', { timeout: 30000 }, async t => {
  const { root, write } = fixture(t);
  const directory = '文'.repeat(65) + '/' + '図'.repeat(65);
  write(directory + '/code.ts', 'export function search() {}\n');
  write('file#%ZZ.ts', 'export function value() {}\n');
  write('.architecture-assessment/claims.json', JSON.stringify({ claims: [{
    id: 'file', kind: 'structural', predicate: { op: 'exists', args: ['file#%ZZ.ts'] }
  }] }));
  const server = client(t, root);
  const overview = await server.call('get_overview', { level: 'symbol' });
  const id = overview.nodes.find(node => node.label === 'search').id;
  assert.ok(id.length > 1024);
  assert.equal((await server.call('get_element', { id })).element.id, id);
  await server.call('focus_view', { id });
  assert.deepEqual((await snapshot(root)).focus.nodes, [id]);
  assert.deepEqual((await server.call('get_intent', { element: 'file:file#%ZZ.ts' })).claims.map(claim => claim.id), ['file']);
  await server.close();
});

test('MCP bounds graph output and validates its advertised tool inputs', { timeout: 30000 }, async t => {
  const { root, write } = fixture(t);
  write('many.ts', Array.from({ length: 210 }, (_, index) => `export function item${index}() {}\n`).join(''));
  const server = client(t, root);
  const result = await server.call('get_overview', { level: 'symbol' });
  assert.equal(result.nodes.length, 200);
  assert.equal(result.truncated, true);
  assert.match((await server.call('highlight', { nodes: ['file:many.ts'], note: 42 }, true)).error, /note/);
  assert.equal((await server.request('tools/call', {})).error.code, -32602);
  await server.close();
});

test('MCP compares known refs, filters semantic changes, and binds Git focus and summaries to its session', { timeout: 30000 }, async t => {
  const { root, commits } = await createCompareRepo(t);
  const server = client(t, root);
  const ref = name => 'refs/heads/' + name;
  const branch = ref(EXPECTED.a.branch);
  const target = ref('main');
  for (const args of [{ branch: '--output=/tmp/no' }, { branch: 'HEAD~1' }, { branch, target: 'main^{commit}' },
    { branch, other: 'refs/heads/main:path' }]) {
    assert.match((await server.call('compare_branches', args, true)).error, /available Git references/);
  }
  assert.match((await server.call('focus_view', { view: 'git', id: 'box:backend' }, true)).error, /last branch comparison/);

  const compare = await server.call('compare_branches', { branch });
  assert.equal(compare.base, commits.main);
  assert.equal(compare.head, commits.a);
  assert.equal(compare.mode, 'three-dot');
  assert.equal(compare.openAt, null);
  assert.ok(compare.boxes.length > 0 && compare.boxes.every(box => box.status !== 'unchanged' && box.claim.text));
  assert.equal(compare.flows.filter(flow => flow.status === 'added' && flow.claim.text === 'New flow').length, 2);
  const backend = compare.boxes.find(box => box.level === 0 && box.id.includes('backend'));
  assert.ok(backend);
  const scoped = await server.call('compare_branches', { branch, target, id: backend.id, level: 1 });
  assert.ok(scoped.boxes.length > 0 && scoped.boxes.every(box => box.level === 1 && box.id !== backend.id));
  assert.match((await server.call('compare_branches', { branch, id: 'box:unknown' }, true)).error, /Unknown comparison box/);

  const { focus } = await server.call('focus_view', { id: backend.id, view: 'git' });
  assert.equal(focus, GIT_FOCUS_FILE);
  const draft = JSON.parse(fs.readFileSync(path.join(root, focus), 'utf8'));
  assert.deepEqual(draft.nodes, [backend.id]);
  assert.equal(draft.view, 'git');
  assert.equal(draft.base, compare.base);
  assert.equal(draft.head, compare.head);

  const sentence = { text: 'Adds the bookings route.', refs: [backend.id] };
  const invalid = { text: 'Unknown evidence.', refs: ['box:unknown'] };
  const posted = sentences => ({ branch, base: compare.base, sentences });
  assert.match((await server.call('post_branch_summary', posted([invalid]), true)).error, /known comparison refs/);
  assert.equal(fs.existsSync(path.join(root, SUMMARY_FILE)), false);
  const independent = client(t, root);
  assert.match((await independent.call('post_branch_summary', posted([sentence]), true)).error, /last comparison in this session/);
  await independent.close();
  const saved = await server.call('post_branch_summary', posted([invalid, sentence]));
  assert.equal(saved.dropped, 1);
  const artifact = JSON.parse(fs.readFileSync(path.join(root, SUMMARY_FILE), 'utf8'));
  assert.deepEqual(artifact.sentences, [{ ...sentence, ai: true }]);
  assert.equal(artifact.head, compare.head);

  const paired = await server.call('compare_branches', { branch, other: ref(EXPECTED.b.branch), mode: 'two-dot' });
  assert.equal(paired.head, commits.b);
  assert.equal(paired.mode, 'three-dot');
  await server.close();
});

test('MCP returns the shared comparison metadata and named test behaviours', { timeout: 30000 }, async t => {
  const { root } = await createCompareRepo(t);
  const server = client(t, root);
  const refs = { branch: `refs/heads/${EXPECTED.c.branch}`, target: 'refs/heads/main' };
  const compare = await server.call('compare_branches', refs);
  const { diff } = await compareRefs(root, refs);
  const addedTests = boxes => [...new Set(boxes.flatMap(box => box.behaviours.added.map(item => item.test)))].sort();
  assert.deepEqual(addedTests(compare.boxes), [
    'backend/tests/test_api.py::test_advisor_handles_empty_question',
    'frontend/apps/customer/app/dashboard.test.tsx::shows customer dashboard'
  ]);
  const sharedBoxes = diff.boxes.filter(box => box.status !== 'unchanged');
  assert.deepEqual(compare.boxes.map(box => [box.id, box.behaviours]),
    sharedBoxes.map(box => [box.id, box.behaviours]));
  for (const key of ['counts', 'truncated', 'notAnalysed', 'unmappedGroups', 'testOnlyFlows', 'regrouped']) {
    assert.ok(Object.hasOwn(compare, key), `Missing ${key}`);
    assert.deepEqual(compare[key], diff.summary[key], key);
  }
  assert.equal(compare.unmapped, diff.summary.unmappedCount);
  await server.close();
});

test('MCP shows README-only changes and limits unanalysed file details', { timeout: 30000 }, async t => {
  const { root, git, write } = fixture(t);
  git('branch', 'baseline');
  git('switch', '-qc', 'readme');
  write('README.md', '# Service\n\nUpdated README.\n');
  git('add', 'README.md');
  git('commit', '-qm', 'Update README');
  const target = 'refs/heads/baseline';
  const server = client(t, root);
  const readme = await server.call('compare_branches', { branch: 'refs/heads/readme', target });
  assert.equal(readme.counts.files, 1);
  assert.equal(readme.unmapped, 1);
  assert.deepEqual(readme.unmappedGroups, [{ path: '.', files: 1 }]);
  assert.deepEqual(readme.boxes, []);
  assert.deepEqual(readme.flows, []);

  git('switch', '-qc', 'unanalysed', 'baseline');
  const files = Array.from({ length: 51 }, (_, index) => `assets/example-${String(index).padStart(2, '0')}.txt`);
  for (const file of files) write(file, 'Example\n');
  git('add', 'assets');
  git('commit', '-qm', 'Add unanalysed files');
  const refs = { branch: 'refs/heads/unanalysed', target };
  const compare = await server.call('compare_branches', refs);
  const { diff } = await compareRefs(root, refs);
  assert.equal(compare.counts.files, files.length);
  assert.equal(compare.unmapped, files.length);
  assert.equal(compare.truncated, true);
  assert.deepEqual(compare.notAnalysed, files.slice(0, 50));
  assert.deepEqual(compare.notAnalysed, diff.summary.notAnalysed.slice(0, 50));
  assert.deepEqual(compare.unmappedGroups, diff.summary.unmappedGroups);
  await server.close();
});

test('the server records a heartbeat with the agent name, refreshed by tool calls', async t => {
  const { root } = fixture(t);
  const server = client(t, root);
  await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } });
  // One file per server process, so a second agent session never overwrites the first one's heartbeat.
  const dir = path.join(root, '.architecture-assessment', 'agents');
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  assert.match(names[0], /^\d+\.json$/);
  const file = path.join(dir, names[0]);
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(first.client, 'claude-code');
  assert.equal(Number.isInteger(first.pid), true);
  assert.notEqual(first.pid, process.pid);
  assert.equal(first.lastCallAt, null);
  await server.call('get_overview');
  const second = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(second.startedAt, first.startedAt);
  assert.ok(second.lastCallAt >= first.startedAt);
  await server.close();
  // The session ended: its heartbeat goes with it.
  for (let i = 0; i < 50 && fs.readdirSync(dir).length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(fs.readdirSync(dir), []);
});

const { levelKey, writeExplainRequest, EXPLANATION_DIR } = require('../src/level-explain.cjs');

async function explainRequest(server, root) {
  const { analysisFingerprint, modelFingerprint } = await server.call('get_overview');
  const fingerprint = { analysisFingerprint, modelFingerprint };
  const key = levelKey(fingerprint, {});
  await writeExplainRequest(root, { key, fingerprint, level: { title: 'Level 0', caption: 'Systems' },
    facts: [{ id: 'f1', kind: 'shape', text: 'Five boxes.', refs: [] }, { id: 'f2', kind: 'proof', text: 'Two tests.', refs: [] }],
    boxes: [] });
  return key;
}

test('an agent reads the facts on screen and posts an explanation with an ELI5', async t => {
  const { root } = await unifiedWorkspace(t);
  const server = client(t, root);
  const key = await explainRequest(server, root);
  const facts = await server.call('get_level_facts', { key });
  assert.deepEqual(facts.facts.map(fact => fact.id), ['f1', 'f2']);
  assert.equal(facts.level.title, 'Level 0');
  const posted = await server.call('post_explanation', { key,
    eli5: [{ text: 'Five parts, two tests.', refs: ['f1', 'f2'] }],
    sentences: [{ text: 'Five boxes.', refs: ['f1'] }, { text: 'Made up.', refs: ['f9'] }], gaps: [], names: [] });
  assert.deepEqual({ kept: posted.kept, dropped: posted.dropped }, { kept: 2, dropped: 1 });
  const saved = JSON.parse(fs.readFileSync(path.join(root, EXPLANATION_DIR, key + '.json'), 'utf8'));
  assert.equal(saved.key, key);
  assert.deepEqual(saved.eli5, [{ text: 'Five parts, two tests.', refs: ['f1', 'f2'], ai: true }]);
  assert.equal(saved.sentences.length, 1);
  await server.close();
});

test('post_explanation accepts steps over known boxes and facts and rejects too many or too long ones', async t => {
  const { root } = await unifiedWorkspace(t);
  const server = client(t, root);
  const { analysisFingerprint, modelFingerprint } = await server.call('get_overview');
  const fingerprint = { analysisFingerprint, modelFingerprint };
  const key = levelKey(fingerprint, {});
  await writeExplainRequest(root, { key, fingerprint, level: { title: 'Level 0', caption: 'Systems' },
    facts: [{ id: 'f1', kind: 'shape', text: 'Five boxes.', refs: [] }, { id: 'f2', kind: 'proof', text: 'Two tests.', refs: [] }],
    boxes: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] });
  await server.call('get_level_facts', { key });
  const eli5 = [{ text: 'Plain.', refs: ['f1'] }];
  const step = { text: 'A calls B.', boxes: ['a', 'b'], refs: ['f1', 'f2'] };
  const posted = await server.call('post_explanation', { key, eli5, steps: [step,
    { text: 'Ghost box.', boxes: ['ghost'], refs: ['f1'] }, { text: 'Ghost fact.', boxes: ['a'], refs: ['f9'] }] });
  assert.deepEqual({ kept: posted.kept, dropped: posted.dropped }, { kept: 2, dropped: 2 });
  const saved = JSON.parse(fs.readFileSync(path.join(root, EXPLANATION_DIR, key + '.json'), 'utf8'));
  assert.deepEqual(saved.steps, [{ ...step, ai: true }]);
  const nine = await server.call('post_explanation', { key, eli5, steps: Array.from({ length: 9 }, () => step) }, true);
  assert.match(nine.error, /Invalid argument: steps/);
  const long = await server.call('post_explanation', { key, eli5, steps: [{ ...step, text: 'x'.repeat(241) }] }, true);
  assert.match(long.error, /Invalid argument: steps/);
  const wide = await server.call('post_explanation', { key, eli5, steps: [{ ...step, boxes: ['a', 'a', 'a', 'a', 'a', 'a', 'a'] }] }, true);
  assert.match(wide.error, /Invalid argument: steps/);
  const plain = await server.call('post_explanation', { key, eli5 });
  assert.equal(plain.kept, 1);
  await server.close();
});

test('posting an explanation needs the facts first, the same key, a current map and a grounded ELI5', async t => {
  const { root, write } = await unifiedWorkspace(t);
  const server = client(t, root);
  const key = await explainRequest(server, root);
  const early = await server.call('post_explanation', { key, eli5: [{ text: 'x', refs: ['f1'] }] }, true);
  assert.equal(early.error, 'Call get_level_facts first.');
  await server.call('get_level_facts', { key });
  const other = await server.call('post_explanation', { key: 'b'.repeat(64), eli5: [{ text: 'x', refs: ['f1'] }] }, true);
  assert.equal(other.error, 'Call get_level_facts first.');
  const ungrounded = await server.call('post_explanation', { key, eli5: [{ text: 'x', refs: ['f9'] }] }, true);
  assert.equal(ungrounded.error, 'Every ELI5 sentence must cite known fact IDs.');
  const missing = await server.call('get_level_facts', { key: 'c'.repeat(64) }, true);
  assert.match(missing.error, /No explanation request/);
  const analysis = structuredClone(unifiedFixture.analysis);
  analysis.description = 'Changed runtime';
  write(analysisPath, JSON.stringify(analysis));
  const stale = await server.call('post_explanation', { key, eli5: [{ text: 'x', refs: ['f1'] }] }, true);
  assert.equal(stale.error, 'The map changed. Ask again from the map.');
  await server.close();
});

test('get_forecast only reads: stored forecast, stale after a new commit, and a message when none exists', { timeout: 30000 }, async t => {
  const { root, commits } = await createCompareRepo(t);
  const { runForecast } = require('../src/forecast.cjs');
  const server = client(t, root);
  const branch = 'refs/heads/' + EXPECTED.c.branch;
  const none = await server.call('get_forecast', { branch });
  assert.match(none.message, /no forecast yet/i);
  assert.equal(none.forecast, undefined);
  assert.match((await server.call('get_forecast', {}, true)).error, /branch|compare/i);
  await server.call('compare_branches', { branch });
  assert.match((await server.call('get_forecast')).message, /no forecast yet/i);
  assert.equal(fs.existsSync(path.join(root, '.architecture-assessment', 'forecasts')), false, 'the tool never computes');

  await runForecast(root, { base: commits.main, head: commits.c, method: 'baseline', branch });
  const fresh = await server.call('get_forecast');
  assert.equal(fresh.stale, false);
  assert.equal(fresh.method, 'baseline');
  assert.equal(fresh.head, commits.c);
  assert.ok(fresh.forecast.boxes.length > 0);

  const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'pipe' });
  git('switch', '-q', EXPECTED.c.branch);
  fs.writeFileSync(path.join(root, 'notes.md'), 'more\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'Move the branch on');
  const moved = await server.call('get_forecast', { branch });
  assert.equal(moved.stale, true);
  assert.equal(moved.head, commits.c);
});

const { writeNamingRequest, namingKey, NAMING_DIR, readBoxNames } = require('../src/engine/ai-names.cjs');

async function namingRequest(root) {
  const request = { facts: [{ id: 'n1', kind: 'box', text: 'Box "Alpha"; files: a.py', refs: ['a'] },
    { id: 'n2', kind: 'box', text: 'Box "Beta"; files: b.py', refs: ['b'] }],
  boxes: [{ id: 'a', title: 'Alpha', parent: null }, { id: 'b', title: 'Beta', parent: null }] };
  const key = namingKey(request);
  await writeNamingRequest(root, { key, ...request });
  return key;
}

test('an agent reads the naming facts by key and posts box names; unusable names are dropped', async t => {
  const { root } = await unifiedWorkspace(t);
  const server = client(t, root);
  const key = await namingRequest(root);
  const early = await server.call('post_box_names', { key, names: [{ id: 'a', name: 'Core' }] }, true);
  assert.equal(early.error, 'Call get_naming_facts first.');
  const facts = await server.call('get_naming_facts', { key });
  assert.deepEqual(facts.facts.map(fact => fact.id), ['n1', 'n2']);
  assert.deepEqual(facts.boxes.map(box => box.id), ['a', 'b']);
  assert.ok(facts.instructions.length > 0);
  const posted = await server.call('post_box_names', { key, names: [{ id: 'a', name: 'Billing core', description: 'Bills.' },
    { id: 'b', name: 'Files +2' }, { id: 'ghost', name: 'Ghost' }] });
  assert.deepEqual({ kept: posted.kept, dropped: posted.dropped }, { kept: 1, dropped: 2 });
  const saved = JSON.parse(fs.readFileSync(path.join(root, NAMING_DIR, key + '.json'), 'utf8'));
  assert.equal(saved.key, key);
  assert.deepEqual(saved.names, [{ id: 'a', name: 'Billing core', description: 'Bills.' }]);
  assert.equal((await readBoxNames(root, key)).names.length, 1);
  const none = await server.call('post_box_names', { key, names: [{ id: 'b', name: 'x'.repeat(61) }] }, true);
  assert.match(none.error, /No name is usable/);
  const missing = await server.call('get_naming_facts', { key: 'b'.repeat(64) }, true);
  assert.match(missing.error, /No naming request/);
  const other = await server.call('post_box_names', { key: 'b'.repeat(64), names: [{ id: 'a', name: 'Core' }] }, true);
  assert.equal(other.error, 'Call get_naming_facts first.');
  await server.close();
});

test('readiness MCP tool returns the repository readiness report', async t => {
  const { root } = await unifiedWorkspace(t);
  const server = client(t, root);
  const report = await server.call('readiness', {});
  assert.equal(report.version, 1);
  assert.ok(['good', 'partial', 'poor'].includes(report.outcome));
  assert.deepEqual(report.layers.map(l => l.id), ['code', 'docs', 'tests']);
  assert.ok(Array.isArray(report.readingOrder));
  await server.close();
});

function samplelibWorkspace(t) {
  const workspace = fixture(t);
  const source = path.join(__dirname, 'fixtures', 'samplelib');
  const copy = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) { fs.mkdirSync(target, { recursive: true }); copy(path.join(from, entry.name), target); }
      else fs.copyFileSync(path.join(from, entry.name), target);
    }
  };
  copy(source, workspace.root);
  return workspace;
}

test('list_features returns ranked features and get_insights returns gap lines', async t => {
  const { root } = samplelibWorkspace(t);
  const server = client(t, root);
  const listed = await server.call('list_features');
  assert.ok(listed.features.length >= 2);
  for (const feature of listed.features) {
    assert.match(feature.key, /^feature:/);
    assert.equal(typeof feature.title, 'string');
    assert.ok(Array.isArray(feature.files) && feature.files.length);
    assert.ok(feature.evidence && typeof feature.evidence === 'object');
  }
  const ranks = listed.features.map(feature => feature.rank);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
  const insights = await server.call('get_insights');
  assert.ok(Array.isArray(insights.insights) && insights.insights.length);
  for (const item of insights.insights) {
    assert.ok(['documented-untested', 'tested-undocumented', 'neither', 'docs-overpromise'].includes(item.kind));
    assert.ok(item.agentPrompt && item.next && Array.isArray(item.files));
  }
  const scoped = await server.call('get_insights', { scope: listed.features[0].files[0] });
  assert.ok(scoped.insights.length <= insights.insights.length);
  await server.close();
});

test('show_feature and show_file publish a view.json target and validate input', async t => {
  const { root } = samplelibWorkspace(t);
  const server = client(t, root);
  const { features } = await server.call('list_features');
  const key = features[0].key;
  const shown = await server.call('show_feature', { key, note: 'Start here.' });
  assert.equal(shown.focus, VIEW);
  let draft = JSON.parse(fs.readFileSync(path.join(root, VIEW), 'utf8'));
  assert.deepEqual(draft.target, { kind: 'feature', key });
  assert.deepEqual(draft.notes, ['Start here.']);
  assert.equal(draft.action, 'focus');
  assert.match(draft.fingerprint, /^[a-f0-9]{64}$/);
  const view = await server.call('get_view_state');
  assert.deepEqual(view.target, { kind: 'feature', key });

  const file = features[0].files[0];
  await server.call('show_file', { file });
  draft = JSON.parse(fs.readFileSync(path.join(root, VIEW), 'utf8'));
  assert.deepEqual(draft.target, { kind: 'file', file });

  const before = fs.readFileSync(path.join(root, VIEW), 'utf8');
  const unknownFeature = await server.call('show_feature', { key: 'feature:missing' }, true);
  assert.match(unknownFeature.error, /feature/i);
  const unknownFile = await server.call('show_file', { file: 'src/missing.py' }, true);
  assert.match(unknownFile.error, /file/i);
  const missing = await server.call('show_file', {}, true);
  assert.ok(missing.error);
  assert.equal(fs.readFileSync(path.join(root, VIEW), 'utf8'), before);
  await server.close();
});
