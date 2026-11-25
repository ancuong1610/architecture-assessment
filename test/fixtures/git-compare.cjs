const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { GIT_OPTIONS } = require('../../src/architecture-history.cjs');

const run = promisify(execFile);
const customer = 'frontend/apps/customer';
const bookings = 'backend/src/cct/api/bookings.py';

// Paths describe ownership without coupling future diff tests to generated box ids.
const EXPECTED = {
  a: {
    branch: 'feat/route', openAt: { level: 0 },
    addedFlows: [
      { from: customer, to: 'backend', kind: 'http', evidence: `${customer}/app/client.ts` },
      { from: 'backend', to: 'neo4j', kind: 'db', evidence: bookings }
    ],
    addedRoute: { target: '/api/bookings', file: bookings }
  },
  b: { branch: 'feat/customer-ui', openAt: { path: customer }, level0FlowChanges: 0 },
  c: { branch: 'test/only', kinds: ['tests'], label: 'tests only', level0FlowChanges: 0 },
  d: {
    branch: 'chore/move', movedBoxes: 1,
    from: 'backend/src/cct/core', to: 'backend/src/cct/integrations'
  }
};

async function createCompareRepo(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-compare-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  if (!GIT_OPTIONS) throw new Error('architecture-history.cjs must export the shared GIT_OPTIONS');
  const git = async args => (await run('git', args, {
    ...GIT_OPTIONS, cwd: root, timeout: 30_000, maxBuffer: 4 * 1024 * 1024
  })).stdout.trim();
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  };
  const files = {
    'package.json': '{"workspaces":["frontend/apps/*","frontend/packages/*"]}',
    [`${customer}/package.json`]: '{"name":"@demo/customer","dependencies":{"react":"1","openapi-fetch":"1"}}',
    [`${customer}/app/root.tsx`]: 'import { Button } from "@demo/ui";\nexport const App = () => <Button />;',
    // A base URL alone records configuration, without an HTTP flow until branch a calls it.
    [`${customer}/app/client.ts`]: 'import createClient from "openapi-fetch";\nexport const client = createClient({ baseUrl: "http://api:8000" });\n',
    'frontend/packages/ui/package.json': '{"name":"@demo/ui","exports":"./src/index.tsx","peerDependencies":{"react":"1"}}',
    'frontend/packages/ui/src/index.tsx': 'export const Button = () => <button />;',
    [`${customer}/app/advisor.test.tsx`]: 'import { Button } from "@demo/ui";\nimport { App } from "./root";\nit("shows advisor answer", () => App());',
    'backend/pyproject.toml': '[project]\nname = "cct"\n',
    'backend/src/cct/__init__.py': '',
    'backend/src/cct/api/__init__.py': '',
    'backend/src/cct/api/app.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/api/advisor")\ndef advisor(): pass',
    // Keep the infrastructure directory, but introduce the first DB usage on branch a.
    'backend/src/cct/infrastructure/neo4j/repo.py': '# Neo4j repository implementation will be added with bookings.\n',
    'backend/src/cct/core/llm.py': 'import ollama\nimport pika',
    'backend/tests/test_api.py': 'from cct.api.app import advisor\ndef test_advisor_returns_answer(): pass',
    'docker-compose.yml': 'services:\n  api:\n    build: ./backend\n    depends_on: [ollama]\n  neo4j:\n    image: neo4j:5\n  ollama:\n    image: ollama/ollama:latest\n',
    'README.md': 'See frontend/apps/customer for the browser app.',
    'docs/system.md': 'The backend owns the advisor API.'
  };
  await git(['init', '-b', 'main']);
  await git(['config', 'user.name', 'Git Compare Fixture']);
  await git(['config', 'user.email', 'fixture@example.invalid']);
  const commit = async message => {
    await git(['add', '--all']);
    await git(['-c', 'commit.gpgsign=false', 'commit', '-m', message]);
    return git(['rev-parse', '--verify', 'HEAD^{commit}']);
  };
  for (const [file, content] of Object.entries(files)) await write(file, content);
  const commits = { main: await commit('Mini monorepo baseline') };

  await git(['switch', '-c', EXPECTED.a.branch, 'main']);
  await write(bookings, 'from fastapi import APIRouter\nfrom neo4j import GraphDatabase\n\nrouter = APIRouter()\n\n@router.post("/api/bookings")\ndef create_booking():\n    with GraphDatabase.driver("bolt://neo4j:7687") as driver:\n        driver.execute_query("CREATE (b:Booking) RETURN b")\n    return {"created": True}\n');
  await write(`${customer}/app/client.ts`, files[`${customer}/app/client.ts`] + 'client.POST("/api/bookings");\n');
  commits.a = await commit('Add booking route, customer call and Neo4j query');

  await git(['switch', '-c', EXPECTED.b.branch, 'main']);
  await write(`${customer}/app/root.tsx`, 'import { Button } from "@demo/ui";\nexport const App = () => <main aria-label="Customer dashboard"><Button /></main>;');
  commits.b = await commit('Refine customer dashboard layout');

  await git(['switch', '-c', EXPECTED.c.branch, 'main']);
  await write('backend/tests/test_api.py', files['backend/tests/test_api.py'] + '\ndef test_advisor_handles_empty_question(): pass\n');
  await write(`${customer}/app/dashboard.test.tsx`, 'import { App } from "./root";\nit("shows customer dashboard", () => App());\n');
  commits.c = await commit('Add advisor and dashboard tests');

  await git(['switch', '-c', EXPECTED.d.branch, 'main']);
  await git(['mv', EXPECTED.d.from, EXPECTED.d.to]);
  commits.d = await commit('Move backend integrations folder');
  await git(['switch', 'main']);
  return { root, commits };
}

module.exports = { createCompareRepo, EXPECTED };
