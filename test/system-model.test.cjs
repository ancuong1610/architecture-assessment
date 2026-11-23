const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { buildSkeleton, changedNodes, loadModel, saveModel } = require('../src/system-model.cjs');

const customers = 'frontend/apps/customer';
const client = customers + '/app.tsx';
const route = 'backend/api.py';
const unit = (path, language = 'typescript', entry = false) => ({
  path, name: path.split('/').at(-1), kind: 'package', language, entry
});
const site = (file, line) => ({ file, line });
function snapshot(files, edges = []) {
  return { nodes: files.map(file => ({ kind: 'file', id: 'file:' + file, file })),
    sourceHashes: Object.fromEntries(files.map(file => [file, createHash('sha256').update(file).digest('hex')])), edges };
}
function fixture(runtime = []) {
  return { units: [unit('frontend'), unit(customers, 'typescript', true), unit('backend', 'python', true)],
    runtime, imports: [], tests: [], docs: {} };
}

test('level zero has the actor, app, backend, store and external with source evidence', () => {
  const facts = fixture([
    { kind: 'client', unit: customers, target: '/api/advisor/request', ...site(client, 8) },
    { kind: 'route', unit: 'backend', target: '/api/advisor', ...site(route, 3) },
    { kind: 'driver', unit: 'backend', target: 'neo4j', ...site(route, 1) },
    { kind: 'llm', unit: 'backend', target: 'ollama', ...site(route, 2) }
  ]);
  const model = buildSkeleton(facts, snapshot([client, route, customers + '/lib/client.ts']));
  assert.equal(model.meta.runtimeDetected, true);
  const level = model.nodes.filter(node => node.level === 0).map(({ title, kind }) => [title, kind]);
  assert.deepEqual(level, [['User', 'actor'], ['Customer app', 'app'], ['Backend service', 'service'], ['Neo4j', 'store'], ['Ollama', 'external']]);
  assert.deepEqual(model.nodes.find(node => node.kind === 'app').children, ['box:' + client, 'box:' + customers + '/lib']);
  assert.deepEqual(model.edges.map(({ kind, evidence }) => [kind, evidence]), [
    ['runs', [site(client, 1)]],
    ['http', [site(client, 8)]],
    ['db', [site(route, 1)]],
    ['llm', [site(route, 2)]]
  ]);
});

test('falls back to top-level units, keeps folder chains, and aggregates sibling imports', () => {
  const files = ['frontend/' + 'apps/customer/app.ts', 'frontend/packages/ui/index.ts', 'frontend/tests/app.test.ts', route];
  const imports = [2, 3].map(line => ({ kind: 'import', source: 'file:' + files[0], target: 'file:' + files[1], file: files[0], line }));
  const model = buildSkeleton(fixture(), snapshot(files, imports));
  assert.equal(model.meta.runtimeDetected, false);
  assert.equal(model.meta.note, 'runtime flows not detected; showing structure');
  assert.deepEqual(model.nodes.filter(node => node.level === 0).map(node => node.id).sort(), ['box:@runtime/backend', 'box:@runtime/frontend']);
  assert.deepEqual(model.nodes.find(node => node.id === 'box:@runtime/frontend').children,
    ['box:frontend/apps', 'box:frontend/packages', 'box:frontend/tests']);
  assert.deepEqual(model.nodes.find(node => node.id === 'box:frontend/apps').children, ['box:' + customers]);
  assert.deepEqual(model.edges, [{
    from: 'box:frontend/apps', to: 'box:frontend/packages', kind: 'imports', label: 'imports (2)',
    evidence: [site(files[0], 2), site(files[0], 3)]
  }]);
});

test('HTTP evidence selects the most specific service and leaves ambiguous flows absent', () => {
  const request = { kind: 'client', unit: customers, target: '/api/advisor', ...site(client, 8) };
  const backend = { kind: 'route', unit: 'backend', target: '/api/advisor', ...site(route, 3) };
  const other = { kind: 'route', unit: 'proxy', target: '/', ...site('proxy/api.py', 3) };
  const facts = fixture([request, backend, other]);
  facts.units.push(unit('proxy', 'python'));
  const graph = snapshot([client, route, other.file, 'frontend/constructor']);
  const flows = () => buildSkeleton(facts, graph).edges.filter(edge => edge.kind === 'http');
  assert.deepEqual(flows().map(edge => edge.to), ['box:@runtime/backend']);
  other.target = '/api/advisor';
  assert.deepEqual(flows(), []);
});

test('groups children beyond nine under Supporting and keeps evidence on grouped edges', () => {
  const files = Array.from({ length: 12 }, (_, i) => 'frontend/p' + String(i).padStart(2, '0') + '/index.ts');
  files.push('frontend/p11/second.ts');
  const edge = { kind: 'import', source: 'file:' + files[0], target: 'file:' + files[9], file: files[0], line: 1 };
  const model = buildSkeleton(fixture(), snapshot(files, [edge]));
  const frontend = model.nodes.find(node => node.id === 'box:@runtime/frontend');
  assert.equal(frontend.children.length, 9);
  assert.ok(frontend.children.includes('box:frontend/p11'));
  const id = 'box:frontend/@supporting';
  const supporting = model.nodes.find(node => node.id === id);
  assert.equal(supporting.title, 'Supporting');
  assert.deepEqual(supporting.children, ['box:frontend/p07', 'box:frontend/p08', 'box:frontend/p09', 'box:frontend/p10']);
  assert.equal(model.edges.find(edge => edge.to === id).label, 'imports (1)');
});

test('returns changed boxes and their ancestors, with hashes computed from the subtree', () => {
  const graph = snapshot(['frontend/apps/customer/app.ts', 'frontend/packages/ui/index.ts', route]);
  const oldModel = buildSkeleton(fixture(), graph);
  const file = graph.nodes[0].file;
  graph.sourceHashes[file] = 'edited';
  const model = buildSkeleton(fixture(), graph);
  assert.equal(model.nodes.find(node => node.id === 'box:' + file).hash,
    createHash('sha256').update(file + ':edited').digest('hex'));
  assert.deepEqual(changedNodes(oldModel, model).sort(), ['box:@runtime/frontend', 'box:frontend/apps', 'box:' + customers, 'box:' + file].sort());
});

test('groups config and docs last beside code while preserving their files and the card limit', () => {
  const names = ['README', 'guide.md', 'package.json', 'tsconfig.build.json', 'vite.config.ts', 'Dockerfile',
    'pyproject.toml', 'pnpm-lock.yaml', 'test-setup.ts', 'vitest.setup.ts', '.gitignore'];
  const config = names.map(name => 'frontend/' + name).sort();
  const code = Array.from({ length: 9 }, (_, index) => 'frontend/p' + index + '/index.ts');
  const graph = snapshot([...config, ...code, 'backend/README.md', 'backend/guides/intro.md']);
  const model = buildSkeleton(fixture(), graph);
  const node = id => model.nodes.find(item => item.id === id);
  const frontend = node('box:@runtime/frontend');
  const group = node('box:frontend/@config');
  assert.equal(frontend.children.length, 9);
  assert.deepEqual(frontend.children.slice(-2), ['box:frontend/@supporting', group.id]);
  assert.equal(group.title, 'Config & docs');
  assert.equal(group.kind, 'folder');
  assert.deepEqual(group.code, config);
  assert.deepEqual(group.docs, ['frontend/guide.md']);
  assert.ok(config.every(file => node('box:' + file)?.kind === 'file'));
  assert.ok(model.nodes.every(item => item.children.length <= 9));
  assert.deepEqual(node('box:@runtime/backend').children, ['box:backend/README.md', 'box:backend/guides']);
});

test('saves and loads the same model from the repository cache', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(await loadModel(root), null);
  const model = buildSkeleton(fixture(), snapshot([client, route]));
  await saveModel(root, model);
  assert.deepEqual(await loadModel(root), model);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, '.architecture-assessment/model.json'), 'utf8')), model);
});

test('preserves the Config & docs title when saving an enriched model', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const graph = snapshot(['frontend/apps/index.ts', 'frontend/vite.config.ts']);
  const model = buildSkeleton(fixture(), graph);
  model.nodes.find(node => node.id === 'box:frontend/@config').title = 'Build configuration';
  await saveModel(root, model);
  const loaded = await loadModel(root);
  assert.equal(loaded.nodes.find(node => node.id === 'box:frontend/@config').title, 'Config & docs');
});
