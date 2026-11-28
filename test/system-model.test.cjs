const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { buildSkeleton, changedNodes, loadModel, saveModel, MODEL_PATH } = require('../src/system-model.cjs');
const { collectSystemFacts } = require('../src/system-facts.cjs');
const { buildSystemModel } = require('../src/architect.cjs');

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

async function modelFixture(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-repo-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  return (await buildSystemModel(root, { llm: false, dryRun: true })).model;
}

test('splits a single-package React and Koa monolith and attributes Level 0 edges to source files', async t => {
  const model = await modelFixture(t, {
    'package.json': JSON.stringify({ name: 'example', dependencies: { react: '1', koa: '1', mysql: '1' } }),
    'app/View.tsx': 'import "react";\nimport "../shared/value";\nimport "openai";\nfetch("/api/documents.list");',
    'app/Setup.tsx': 'export const Setup = () => <form action="/setup/install" method="POST" />;',
    'server/routes.ts': 'import Router from "@koa/router";\nimport mount from "koa-mount";\nimport "sequelize";\nimport "ioredis";\nimport "bull";\nimport "../shared/value";\nimport "../plugins/endpoint";\nconst router = new Router();\nrouter.all("/api/*", handler);\napp.use(mount("/setup", router));\nconst loadS3 = () => import("@aws-sdk/client-s3");',
    'shared/value.ts': 'import "postgres";\nexport const value = 1;',
    'plugins/endpoint.ts': 'import Router from "@koa/router";\nconst router = new Router();\nrouter.get("/plugin", handler);\nimport "@anthropic-ai/sdk";',
    '.claude/skills/manage/index.ts': 'import "mysql";\nimport "express";',
    '.github/workflows/test.yml': 'name: test',
    'app/.vscode/settings.json': '{}',
    '__mocks__/driver.ts': 'import "mongodb";',
    'patches/module.patch': 'change',
    'package-lock.json': '{"dependencies":{"neo4j-driver":{}}}',
    'docker-compose.yml': 'services:\n  cache:\n    image: redis\n  db:\n    image: postgres\n  unused:\n    image: mongo\n'
  });
  const level = model.nodes.filter(node => node.level === 0);
  assert.deepEqual(level.map(node => node.title).sort(),
    ['Anthropic', 'Example app', 'OpenAI', 'PostgreSQL', 'Redis', 'S3 storage', 'Server service', 'Shared code', 'User'].sort());
  const app = level.find(node => node.kind === 'app');
  const service = level.find(node => node.kind === 'service');
  const shared = level.find(node => node.title === 'Shared code');
  assert.equal(app.id, 'box:@runtime/app');
  assert.equal(service.id, 'box:@runtime/server');
  assert.ok(service.establishingSites.some(item => item.file === 'server/routes.ts' && item.line === 9));
  assert.ok(level.find(node => node.title === 'Redis').establishingSites.some(item =>
    item.file === 'docker-compose.yml' && item.line === 3));
  assert.deepEqual(shared.children, ['box:shared']);
  assert.ok(service.children.includes('box:plugins'));
  const edge = (source, target, kind) => model.edges.find(item => item.from === source &&
    item.to === level.find(node => node.title === target).id && item.kind === kind);
  assert.deepEqual(edge(app.id, service.title, 'http').evidence, [site('app/Setup.tsx', 1), site('app/View.tsx', 4)]);
  for (const [owner, title, kind, location] of [
    [app, 'OpenAI', 'llm', site('app/View.tsx', 3)],
    [service, 'PostgreSQL', 'db', site('server/routes.ts', 3)],
    [service, 'PostgreSQL', 'db', site('shared/value.ts', 1)],
    [service, 'Redis', 'db', site('server/routes.ts', 4)],
    [service, 'Redis', 'queue', site('server/routes.ts', 5)],
    [service, 'S3 storage', 'storage', site('server/routes.ts', 11)],
    [service, 'Anthropic', 'llm', site('plugins/endpoint.ts', 4)]
  ]) assert.ok(edge(owner.id, title, kind).evidence.some(item => item.file === location.file && item.line === location.line), title);

  const config = model.nodes.filter(node => node.title === 'Config & docs').flatMap(node => node.code);
  for (const file of ['.claude/skills/manage/index.ts', '.github/workflows/test.yml', 'app/.vscode/settings.json',
    '__mocks__/driver.ts', 'patches/module.patch']) assert.ok(config.includes(file), file);
  assert.ok(!model.nodes.some(node => /^(?:box:)?(?:app\/)?(?:\.claude|\.github|\.vscode|__mocks__|patches)(?:\/.*)?$/.test(node.id) &&
    node.kind !== 'file'));
});

test('links import evidence from an unsplit monolith and excludes unused Compose images', async t => {
  const model = await modelFixture(t, {
    'package.json': '{"name":"processor"}',
    'main.js': 'const pg = require("pg");\nconst AWS = require("aws-sdk");\nconst storage = new AWS.S3();',
    'compose.yaml': 'services:\n  unused:\n    image: redis\n'
  });
  assert.deepEqual(model.nodes.filter(node => node.level === 0).map(node => node.title), ['Project', 'PostgreSQL', 'S3 storage']);
  assert.deepEqual(model.edges.map(({ from, kind, evidence }) => [from, kind, evidence]), [
    ['box:@runtime/.', 'db', [site('main.js', 1)]], ['box:@runtime/.', 'storage', [site('main.js', 2)]]
  ]);
});

test('prefers scoped Neo4j driver calls over imports when runtime evidence is capped', async t => {
  const model = await modelFixture(t, {
    'backend/pyproject.toml': '[project]\nname = "backend"',
    'backend/api.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/items")\ndef items(): pass',
    'backend/a.py': 'from neo4j import GraphDatabase',
    'backend/b.py': 'from neo4j import Driver\nvalue = "GraphDatabase.driver()"',
    'backend/c.py': 'from neo4j import GraphDatabase\nfrom others import Fake\nFake.driver()\n# GraphDatabase.driver()',
    'backend/serve.py': 'from neo4j import (\n  GraphDatabase as DB,\n  AsyncGraphDatabase,\n)\n' +
      'import neo4j as graph\nDB.driver()\nAsyncGraphDatabase.driver()\ngraph.GraphDatabase.driver()',
  });
  const flow = model.edges.find(edge => edge.kind === 'db' && edge.to === 'box:@runtime/neo4j');
  assert.deepEqual(flow.evidence, [6, 7, 8].map(line => ({ file: 'backend/serve.py', line, kind: 'operation' })));
});

test('matches routes in distinct folders across supported server and UI source formats', async t => {
  for (const [name, files, directory, clientSite] of [
    ['Express mount', {
      'web/View.vue': '<template><main /></template>\n<script setup lang="ts">\nfetch("/api/documents.list");\n</script>',
      'server/main.js': 'const express = require("express");\nconst webServer = express();\nwebServer.use("/api", router);'
    }, 'server', site('web/View.vue', 3)],
    ['Fastify route', {
      'web/Home.svelte': '<script>\nfetch("/api/documents.list");\n</script>',
      'api/index.ts': 'import fastify from "fastify";\nconst http = fastify();\nhttp.route({ method: "GET", url: "/api/documents.list", handler });'
    }, 'api', site('web/Home.svelte', 2)],
    ['Next.js API route', {
      'web/View.tsx': 'fetch("/api/documents.list");\nexport const View = () => <main />;',
      'pages/api/documents.list.ts': 'export default function handler() {}'
    }, 'pages', site('web/View.tsx', 1)],
    ['Python API', {
      'web/View.tsx': 'fetch("/api/documents.list");\nexport const View = () => <main />;',
      'server/app.py': 'from flask import Blueprint\nrouter = Blueprint("documents", __name__, url_prefix="/api")\n@router.route("/documents.list")\ndef documents(): pass'
    }, 'server', site('web/View.tsx', 1)]
  ]) {
    await t.test(name, async subtest => {
      const model = await modelFixture(subtest, {
        'package.json': '{"dependencies":{"react":"1","vue":"1","svelte":"1"}}',
        ...files,
        'compose.yaml': 'services:\n  project:\n    build: .\n'
      });
      const services = model.nodes.filter(node => node.level === 0 && node.kind === 'service');
      assert.deepEqual(services.map(node => node.id), ['box:@runtime/' + directory]);
      const { from, to, evidence } = model.edges.find(edge => edge.kind === 'http');
      assert.deepEqual([from, to, evidence], ['box:@runtime/web', services[0].id, [clientSite]]);
    });
  }
});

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
  const annotations = kind => {
    const { role, tech } = model.nodes.find(node => node.kind === kind);
    return [role, tech];
  };
  assert.deepEqual(annotations('actor'), ['People using the apps', []]);
  assert.deepEqual(annotations('store'), ['Graph database', ['neo4j']]);
  assert.deepEqual(annotations('external'), ['Local LLM runtime', ['ollama']]);
  assert.deepEqual(annotations('app'), ['', []]);
  assert.deepEqual(model.nodes.find(node => node.kind === 'app').children, ['box:' + client, 'box:' + customers + '/lib']);
  assert.deepEqual(model.edges.map(({ kind, evidence }) => [kind, evidence]), [
    ['runs', [site(client, 1)]],
    ['http', [site(client, 8)]],
    ['db', [site(route, 1)]],
    ['llm', [site(route, 2)]]
  ]);
});

test('describes runtime providers from detected targets, including unknown systems', () => {
  const providers = [
    ['driver', 'postgres', 'Relational database'],
    ['driver', 'pg', 'Relational database'],
    ['driver', 'redis', 'Cache / key-value store'],
    ['driver', 'mongodb', 'Document database'],
    ['llm', 'openai', 'OpenAI API'],
    ['llm', 'anthropic', 'Anthropic API'],
    ['driver', 'mysql', 'External system'],
    ['client', 'https://catalog.example.com/v1', 'External system']
  ];
  const facts = fixture(providers.map(([kind, target], index) => ({
    kind, target, unit: 'backend', ...site(route, index + 1)
  })));
  const model = buildSkeleton(facts, snapshot([client, route]));
  for (const [kind, target, role] of providers) {
    const name = kind === 'client' ? new URL(target).hostname : target;
    const node = model.nodes.find(item => item.id === 'box:@runtime/' + name);
    assert.deepEqual([node.role, node.tech, node.children], [role, [name], []], name);
  }
});

test('keeps connections to providers grouped under Supporting', () => {
  const names = Array.from({ length: 10 }, (_, index) => 'provider-' + index);
  const facts = fixture(names.map((target, index) => ({ kind: 'driver', unit: 'backend', target, ...site(route, index + 1) })));
  const model = buildSkeleton(facts, snapshot([client, route]));
  assert.ok(model.nodes.some(node => node.kind === 'store' && node.level > 0));
  for (const node of model.nodes.filter(node => node.kind === 'store')) {
    assert.ok(model.edges.some(edge => edge.from === 'box:@runtime/backend' && edge.to === node.id), node.id);
  }
});

test('falls back to top-level units and aggregates sibling imports', () => {
  const files = ['frontend/' + 'apps/customer/app.ts', 'frontend/packages/ui/index.ts', 'frontend/tests/app.test.ts', route];
  const imports = [2, 3].map(line => ({ kind: 'import', source: 'file:' + files[0], target: 'file:' + files[1], file: files[0], line }));
  const model = buildSkeleton(fixture(), snapshot(files, imports));
  assert.equal(model.meta.runtimeDetected, false);
  assert.equal(model.meta.note, 'runtime flows not detected; showing structure');
  assert.deepEqual(model.nodes.filter(node => node.level === 0).map(node => node.id).sort(), ['box:@runtime/backend', 'box:@runtime/frontend']);
  assert.deepEqual(model.nodes.find(node => node.id === 'box:@runtime/frontend').children,
    ['box:' + customers, 'box:frontend/packages/ui', 'box:frontend/tests']);
  assert.deepEqual(model.nodes.find(node => node.id === 'box:' + customers).children, ['box:' + files[0]]);
  assert.deepEqual(model.edges, [{
    from: 'box:' + customers, to: 'box:frontend/packages/ui', kind: 'imports', label: 'imports (2)',
    evidence: [site(files[0], 2), site(files[0], 3)]
  }]);
});

test('folds pass-through folders into the deepest box while keeping ancestor config, hashes, and evidence', () => {
  const root = 'backend/src';
  const deepest = root + '/cct/core';
  const entry = deepest + '/main.py';
  const docs = [root + '/README.md', root + '/cct/guide.md', deepest + '/notes.md'];
  const scripts = 'backend/scripts/cli.py';
  const facts = fixture([{ kind: 'route', unit: 'backend', target: '/api', ...site(entry, 3) }]);
  facts.imports.push({ from: 'backend/scripts', to: root + '/cct', count: 1, examples: [site(scripts, 1)] });
  const graph = snapshot([...docs, entry, scripts]);
  const model = buildSkeleton(facts, graph);
  const node = id => model.nodes.find(item => item.id === 'box:' + id);
  const folded = node(deepest);
  assert.deepEqual(node('@runtime/backend').children, ['box:backend/scripts', folded.id]);
  assert.equal(folded.title, 'Src / Cct / Core');
  assert.deepEqual(folded.merged, ['box:' + root, 'box:' + root + '/cct']);
  assert.deepEqual(folded.children, ['box:' + entry, 'box:' + deepest + '/@config']);
  assert.deepEqual(folded.code, [...docs, entry].sort());
  assert.deepEqual(node(deepest + '/@config').code, [...docs].sort());
  assert.ok(docs.every(file => node(file)?.kind === 'file'));
  assert.equal(node(root), undefined);
  assert.equal(node(root + '/cct'), undefined);
  assert.deepEqual(model.edges.find(edge => edge.from === 'box:backend/scripts'), {
    from: 'box:backend/scripts', to: folded.id, kind: 'imports', label: 'imports (1)', evidence: [site(scripts, 1)]
  });
  graph.sourceHashes[docs[0]] = 'edited';
  const updated = buildSkeleton(facts, graph);
  assert.notEqual(updated.nodes.find(item => item.id === folded.id).hash, folded.hash);
});

test('groups small Python initializers, conftest files, and re-export-only script barrels with config', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-boilerplate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const nineteen = Array.from({ length: 19 }, (_, i) => `line_${i} = ${i}`).join('\n\n');
  const files = {
    'backend/__init__.py': nineteen,
    'backend/conftest.py': 'def pytest_configure(config):\n    pass\n',
    'backend/active/__init__.py': nineteen + '\nactive = True\n',
    'backend/only-config/conftest.py': '',
    'frontend/index.ts': '// public API\nexport type { Model } from "./model";\nexport * as module from "./model";\n',
    'frontend/index.js': 'export { default as Widget } from "./widget.js";\n',
    'frontend/main.ts': 'export const app = 1;\n',
    'frontend/active/index.ts': 'export * from "./model";\nexport const active = true;\n',
    'frontend/late-code/index.js': 'export * from "./model.js";\n/*' + ' '.repeat(1200) + '*/\nstart();\n',
    'frontend/side-effect/index.js': 'import "./setup.js";\nexport * from "./model.js";\n'
  };
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  }
  const graph = snapshot(Object.keys(files));
  const facts = await collectSystemFacts(root, graph, { repositoryFiles: Object.keys(files) });
  const model = buildSkeleton(facts, graph);
  const node = id => model.nodes.find(item => item.id === 'box:' + id);
  assert.deepEqual(node('backend/@config')?.code, ['backend/__init__.py', 'backend/conftest.py']);
  assert.deepEqual(node('frontend/@config')?.code, ['frontend/index.js', 'frontend/index.ts']);
  assert.deepEqual(node('backend/only-config/@config')?.code, ['backend/only-config/conftest.py']);
  for (const file of ['backend/active/__init__.py', 'frontend/main.ts', 'frontend/active/index.ts',
    'frontend/late-code/index.js', 'frontend/side-effect/index.js']) {
    const parent = path.posix.dirname(file);
    assert.ok((node(parent) ?? node('@runtime/' + parent)).children.includes('box:' + file), file);
  }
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
  request.handler = { file: route, line: 3, handlerLine: 4 };
  assert.deepEqual(flows().map(edge => [edge.to, edge.evidence]), [
    ['box:@runtime/backend', [{ file: client, line: 8, handler: request.handler }]]
  ]);
  delete request.handler;
  other.target = '/*';
  request.target = '/api/health';
  assert.deepEqual(flows().map(edge => edge.to), ['box:@runtime/proxy']);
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
  assert.deepEqual(changedNodes(oldModel, model).sort(), ['box:@runtime/frontend', 'box:' + customers, 'box:' + file].sort());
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

test('create-only publication skips link and cleanup when the cache identity changes', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, MODEL_PATH);
  const cache = path.dirname(target);
  const model = buildSkeleton(fixture(), snapshot([client, route]));
  const lstat = fs.lstat;
  const open = fs.open;
  const writeFile = fs.writeFile;
  const rm = fs.rm;
  let staged = false;
  t.mock.method(fs, 'lstat', async (file, options) => {
    const stat = await lstat(file, options);
    if (file === cache && staged) stat.ino += typeof stat.ino === 'bigint' ? 1n : 1;
    return stat;
  });
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (path.dirname(file) === cache) staged = true;
    return handle;
  });
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    await writeFile(file, ...args);
    if (path.dirname(file) === cache) staged = true;
  });
  const link = t.mock.method(fs, 'link');
  const remove = t.mock.method(fs, 'rm', (...args) => rm(...args));
  await assert.rejects(saveModel(root, model, { createOnly: true }), /cache directory changed/);
  assert.equal(staged, true);
  assert.equal(link.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
});

test('fills blank roles in legacy models and preserves explicitly saved annotations', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-runtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const facts = fixture([
    { kind: 'driver', unit: 'backend', target: 'neo4j', ...site(route, 1) },
    { kind: 'llm', unit: 'backend', target: 'ollama', ...site(route, 2) }
  ]);
  const model = buildSkeleton(facts, snapshot([client, route]));
  const { nodes } = structuredClone(model);
  for (const node of nodes) {
    if (['actor', 'store', 'external'].includes(node.kind)) {
      node.role = '';
      node.tech = [];
    }
    if (node.kind === 'app') node.role = 'Application role';
  }
  const expected = structuredClone(model);
  expected.nodes.find(node => node.kind === 'app').role = 'Application role';
  const file = path.join(root, '.architecture-assessment/model.json');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify({ ...model, nodes }));
  assert.deepEqual(await loadModel(root), expected);
  const store = expected.nodes.find(node => node.kind === 'store');
  store.role = 'Stores application records';
  store.tech = [];
  await saveModel(root, expected);
  assert.deepEqual(await loadModel(root), expected);
});

test('preserves structural titles when saving an enriched model', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-model-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const graph = snapshot([customers + '/index.ts', 'frontend/vite.config.ts']);
  const model = buildSkeleton(fixture(), graph);
  model.nodes.find(node => node.id === 'box:frontend/@config').title = 'Build configuration';
  model.nodes.find(node => node.id === 'box:' + customers).title = 'Customer workspace';
  await saveModel(root, model);
  const loaded = await loadModel(root);
  assert.equal(loaded.nodes.find(node => node.id === 'box:frontend/@config').title, 'Config & docs');
  assert.equal(loaded.nodes.find(node => node.id === 'box:' + customers).title, 'Apps / Customer');
});
