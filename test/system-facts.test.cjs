const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { repositoryFiles } = require('../src/analyze.cjs');
const { snapshot } = require('../src/snapshot.cjs');
const { analysesSource, collectSystemFacts, storeAdapterOperations, providerEndpoints } = require('../src/system-facts.cjs');
const { buildSkeleton } = require('../src/system-model.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-facts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'package.json': '{"workspaces":["frontend/apps/*","frontend/packages/*"]}',
    'frontend/apps/customer/package.json': '{"name":"@demo/customer","dependencies":{"react":"1","openapi-fetch":"1"}}',
    'frontend/apps/customer/app/root.tsx': 'import { Button } from "@demo/ui";\nexport const App = () => <Button />;',
    'frontend/apps/customer/app/client.ts': 'import createClient from "openapi-fetch";\nconst client = createClient({ baseUrl: "http://api:8000" });\nclient.GET("/api/advisor");',
    'frontend/packages/ui/package.json': '{"name":"@demo/ui","exports":"./src/index.tsx","peerDependencies":{"react":"1"}}',
    'frontend/packages/ui/src/index.tsx': 'export const Button = () => <button />;',
    'frontend/apps/customer/app/advisor.test.tsx': 'import { Button } from "@demo/ui";\nimport { App } from "./root";\nit("shows advisor answer", () => App());',
    'backend/pyproject.toml': '[project]\nname = "cct"\n',
    'backend/src/cct/__init__.py': '',
    'backend/src/cct/api/__init__.py': '',
    'backend/src/cct/api/app.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/api/advisor")\ndef advisor(): pass',
    'backend/src/cct/infrastructure/neo4j/repo.py': 'from neo4j import GraphDatabase',
    'backend/src/cct/core/llm.py': 'import ollama\nimport pika',
    'backend/tests/test_api.py': 'from cct.api.app import advisor\ndef test_advisor_returns_answer(): pass',
    'docker-compose.yml': 'services:\n  api:\n    build: ./backend\n    depends_on: [neo4j, ollama]\n  neo4j:\n    image: neo4j:5\n  ollama:\n    image: ollama/ollama:latest\n',
    'README.md': 'See frontend/apps/customer for the browser app.',
    'docs/system.md': 'The backend owns the advisor API.'
  };
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
  return collectSystemFacts(root, await snapshot(root, { loadFocus: false }), { repositoryFiles });
}

test('the shared source capability includes component script evidence with original line numbers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-facts-components-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = ['View.vue', 'View.svelte', 'View.astro'];
  for (const file of files) {
    assert.equal(analysesSource(file), true);
    await fs.writeFile(path.join(root, file), '<main></main>\n<script>\nfetch("/api/data");\n</script>\n');
  }
  assert.equal(analysesSource('response.csv'), false);
  const facts = await collectSystemFacts(root, {}, { repositoryFiles: files });
  assert.deepEqual(facts.runtime.map(({ file, line, kind, target }) => ({ file, line, kind, target })),
    [...files].sort().map(file => ({ file, line: 3, kind: 'client', target: '/api/data' })));
});

test('collects evidence for a workspace, Python package and Compose deployment', async t => {
  const facts = await fixture(t);
  assert.ok(facts.units.some(unit => unit.path === 'frontend/apps/customer' && unit.kind === 'package' && unit.entry));
  assert.ok(facts.units.some(unit => unit.path === 'frontend/packages/ui' && unit.kind === 'package'));
  assert.ok(facts.units.some(unit => unit.path === 'backend' && unit.kind === 'package' && unit.language === 'python'));
  assert.deepEqual(facts.units.filter(unit => unit.kind === 'service').map(unit => unit.name), ['api', 'neo4j', 'ollama']);
  const includes = fact => assert.ok(facts.runtime.some(actual => Object.entries(fact).every(([key, value]) => actual[key] === value)), JSON.stringify(fact));
  includes({ kind: 'route', unit: 'backend', target: '/api/advisor', file: 'backend/src/cct/api/app.py', line: 3 });
  includes({ kind: 'client', unit: 'frontend/apps/customer', target: '/api/advisor', file: 'frontend/apps/customer/app/client.ts', line: 3 });
  includes({ kind: 'client', unit: 'frontend/apps/customer', target: 'api', file: 'frontend/apps/customer/app/client.ts', line: 2 });
  assert.deepEqual(facts.runtime.find(fact => fact.kind === 'driver'), {
    kind: 'driver', unit: 'backend', target: 'neo4j', file: 'backend/src/cct/infrastructure/neo4j/repo.py', line: 1
  });
  includes({ kind: 'llm', unit: 'backend', target: 'ollama', file: 'backend/src/cct/core/llm.py', line: 1 });
  includes({ kind: 'queue', unit: 'backend', target: 'pika', file: 'backend/src/cct/core/llm.py', line: 2 });
  includes({ kind: 'compose', unit: '@compose/api', target: 'neo4j', file: 'docker-compose.yml', line: 4 });

  assert.deepEqual(facts.imports.find(link => link.from === 'frontend/apps/customer' && link.to === 'frontend/packages/ui'), {
    from: 'frontend/apps/customer', to: 'frontend/packages/ui', count: 2,
    examples: [
      { file: 'frontend/apps/customer/app/advisor.test.tsx', line: 1 },
      { file: 'frontend/apps/customer/app/root.tsx', line: 1 }
    ]
  });
  assert.deepEqual(facts.tests, [
    { file: 'backend/tests/test_api.py', units: ['backend'], names: ['test_advisor_returns_answer'] },
    { file: 'frontend/apps/customer/app/advisor.test.tsx', units: ['frontend/apps/customer', 'frontend/packages/ui'], names: ['shows advisor answer'] }
  ]);
  assert.deepEqual(facts.docs['frontend/apps/customer'], ['README.md']);
  assert.deepEqual(facts.docs.backend, ['docs/system.md']);
  assert.deepEqual(buildSkeleton(facts, { nodes: [], edges: [] }).nodes.filter(node => node.kind === 'app').map(node => node.title), ['Customer app']);
});

test('owns an entry and client calls under src with the root React manifest', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-facts-root-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"dashboard","dependencies":{"react":"1"}}');
  await fs.writeFile(path.join(root, 'src/main.js'), 'import "react";\nfetch("/api/advisor");');
  const graph = await snapshot(root, { loadFocus: false });
  const facts = await collectSystemFacts(root, graph, { repositoryFiles });
  assert.equal(facts.runtime.find(fact => fact.kind === 'client').unit, '.');
  assert.deepEqual(buildSkeleton(facts, graph).nodes.filter(node => node.kind === 'app').map(node => node.title), ['Dashboard app']);
});

test('store adapters are inferred from a store folder plus session operations, one row per function', () => {
  const repository = [
    'class Repo:', '    def get(self, id):', '        with self._driver.session() as session:',
    '            session.execute_read(self._get, id)', '            session.execute_read(self._again, id)',
    '    def put(self, item):', '        session.execute_write(self._put, item)', '    # session.run("x")'
  ].join('\n');
  const rows = storeAdapterOperations('backend/infra/neo4j/repo.py', repository);
  assert.deepEqual(rows.map(row => [row.line, row.kind, row.rule, row.store]),
    [[4, 'adapter', 'store folder + session operation', 'neo4j'], [7, 'adapter', 'store folder + session operation', 'neo4j']]);
  assert.deepEqual(storeAdapterOperations('backend/infra/neo4j/models.py', 'class Node:\n    pass\n'), []);
  assert.deepEqual(storeAdapterOperations('backend/infra/cache.py', repository), []);
  assert.deepEqual(storeAdapterOperations('backend/tests/neo4j/test_repo.py', repository), []);
  assert.deepEqual(storeAdapterOperations('backend/neo4j/README.md', repository), []);
});

test('provider endpoints are URL literals naming a provider host in code, excluding tests and docs', () => {
  const hosts = new Set(['ollama']);
  const code = 'class M:\n    def __init__(self, base_url: str = "http://ollama:11434"):\n        pass\n' +
    'url = os.environ.get("X_URL", "https://ollama/api/chat")\nother = "http://elsewhere:80"\n# "http://ollama:1"\n';
  assert.deepEqual(providerEndpoints('backend/m.py', code, hosts).map(row => [row.line, row.kind, row.rule]),
    [[2, 'endpoint', 'URL to ollama in code'], [4, 'endpoint', 'URL to ollama in code']]);
  assert.deepEqual(providerEndpoints('backend/m.py', 'x = "http://elsewhere:80"', hosts), []);
  assert.deepEqual(providerEndpoints('backend/tests/test_m.py', code, hosts), []);
  assert.deepEqual(providerEndpoints('docs/guide.md', code, hosts), []);
});
