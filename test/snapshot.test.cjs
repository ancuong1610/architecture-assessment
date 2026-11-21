const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { importCodeBoarding } = require('../src/codeboarding.cjs');
const { snapshot, validateFocus, localPath } = require('../src/snapshot.cjs');

test('Git comparison includes committed, modified, deleted and untracked files in a nested workspace', async t => {
  const repository = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-test-')));
  t.after(() => fs.rmSync(repository, { force: true, recursive: true }));
  const run = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const root = path.join(repository, 'app');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'deleted.ts'), 'export const removed = true;');
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function App() {}');
  run('init', '-q');
  run('add', '.');
  run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'initial');
  const base = run('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'committed.ts'), 'export const next = 2;');
  run('add', 'app/committed.ts');
  run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'add file');
  fs.appendFileSync(path.join(root, 'app.ts'), '\nApp();');
  fs.rmSync(path.join(root, 'deleted.ts'));
  fs.writeFileSync(path.join(root, 'new file.ts'), 'export const current = true;');
  fs.writeFileSync(path.join(repository, 'outside.ts'), 'export const outside = true;');

  const graph = await snapshot(root, { base });
  assert.deepEqual(graph.changes.files, [
    { file: 'app.ts', status: 'M' }, { file: 'committed.ts', status: 'A' },
    { file: 'deleted.ts', status: 'D' }, { file: 'new file.ts', status: '?' }
  ]);
  await assert.rejects(snapshot(root, { base: '--help' }), /Git could not compare/);
});

test('requirements are traceable without implying test execution or approval', async () => {
  const graph = await snapshot(path.join(__dirname, '..', 'examples', 'login'));
  assert.equal(graph.requirements[0].status, 'Evidence linked · Review pending');
  assert.equal(graph.requirements[1].status, 'Needs evidence');
  assert.equal(graph.requirements[0].source.exists, true);
  assert.ok(graph.edges.some(edge => edge.kind === 'call' && edge.file === 'frontend/Login.tsx'));
  assert.equal(localPath('../other.ts'), false);
  assert.equal(localPath('/etc/passwd'), false);

  const node = graph.nodes[0].id;
  assert.deepEqual(validateFocus({ version: 1, title: 'Investigate', nodes: [node, node] }, graph).nodes, [node]);
  assert.throws(() => validateFocus({ version: 1, title: 'Investigate', nodes: ['fabricated'] }, graph), /absent/);
  assert.throws(() => validateFocus({ version: 1, title: 'Investigate', nodes: [node], revision: 'old' }, graph), /revision/);
});

test('imports versioned CodeBoarding components, symbols and evidence locations', () => {
  const graph = importCodeBoarding({
    metadata: { format_version: 'v1', repo_name: 'Fixture' },
    files: {
      'frontend/main.ts': { methods: { start: [1, 8, 'function', 'hash', 's1'] } },
      'backend/login.ts': { methods: { login: [4, 8, 'function', 'hash', 's2'] } }
    },
    components: [
      { name: 'Frontend', component_id: 'c1', file_methods: ['s1'] },
      { name: 'Backend', component_id: 'c2', file_methods: ['s2'] }
    ],
    components_relations: [{ src_id: 'c1', dst_id: 'c2', is_static: true, relation: 'Calls login' }],
    edges: [['s1', 's2', [[2, 3], [5, 9]]]]
  }, 'Example');
  assert.equal(graph.project, 'Fixture');
  assert.equal(graph.nodes.length, 6);
  assert.equal(graph.edges.length, 2);
  assert.equal(graph.edges[1].line, 2);
  assert.equal(graph.edges[1].file, 'frontend/main.ts');
  assert.deepEqual(graph.edges[1].callSites, [{ line: 2, column: 3 }, { line: 5, column: 9 }]);
  assert.equal(graph.nodes.find(node => node.label === 'login').endLine, 8);
  const malformed = importCodeBoarding({
    metadata: { format_version: 'v1' },
    files: { 'a.ts': { methods: { a: [1, 2, 'function', 'hash', '42'] } } },
    components: [{ component_id: 'a', name: 'a', file_methods: ['42'] }],
    edges: [[42, '42', []]]
  }, 'Example');
  assert.equal(malformed.edges.length, 0);
  assert.throws(() => importCodeBoarding({ metadata: { format_version: 'v99' }, components: [] }), /legacy or v1/);
});

test('CLI focus expires after a same-commit edit and stays out of Git changes', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-focus-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q', root]);
  const source = path.join(root, 'answer.ts');
  fs.writeFileSync(source, 'export function answer() { return 41; }');
  const original = await snapshot(root);
  const draft = path.join(root, 'draft.json');
  fs.writeFileSync(draft, JSON.stringify({
    version: 1, title: 'Answers', fingerprint: original.fingerprint, nodes: [original.nodes.find(node => node.label === 'answer').id]
  }));
  execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'focus', root, draft]);
  const current = await snapshot(root);
  assert.equal(current.focus.title, 'Answers');
  assert.equal(current.changes.files.some(file => file.file.endsWith('view.json')), false);
  fs.writeFileSync(source, 'export function answer() { return 42; }');
  const updated = await snapshot(root);
  assert.equal(updated.focus, undefined);
  assert.ok(updated.warnings.some(warning => warning.includes('older')));
});

test('imports unversioned exports with a methods index and nested call sites', () => {
  const graph = importCodeBoarding({
    methods_index: {
      'a.ts|start': { file_path: 'a.ts', qualified_name: 'start', type: 'FUNCTION', start_line: 1 },
      'b.ts|end': { file_path: 'b.ts', qualified_name: 'end', type: 'FUNCTION', start_line: 7 }
    },
    components: [
      { name: 'Start', component_id: 'start', file_methods: [{ file_path: 'a.ts', methods: ['start'] }] },
      { name: 'End', component_id: 'end', file_methods: [{ file_path: 'b.ts', methods: ['end'] }] }
    ],
    components_relations: [{
      src_id: 'start', dst_id: 'end', all_edges: [{ source: 'a.ts|start', target: 'b.ts|end', call_sites: [{ line: 3 }] }]
    }]
  }, 'Example');
  assert.equal(graph.nodes.length, 6);
  assert.equal(graph.edges.length, 2);
  assert.equal(graph.edges[1].line, 3);
  assert.equal(graph.coverage.filesSkipped, 0);
});

test('exposes a bounded project brief and component names with README locations', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-brief-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, 'backend'));
  fs.writeFileSync(path.join(root, 'backend/index.ts'), 'export function send() {}');
  fs.writeFileSync(path.join(root, 'README.md'), '# Travel Tools\n\nTravel Tools lets customers search for trips and staff manage bookings.\n\n## Setup\n');
  fs.writeFileSync(path.join(root, 'backend/README.md'), '# Booking Service\n\nThis module validates booking requests and writes records.\n\n- API handles incoming requests.\n');
  const graph = await snapshot(root);
  assert.deepEqual(graph.overview, {title: 'Travel Tools', summary: 'Travel Tools lets customers search for trips and staff manage bookings.',
    highlights: [], source: {file: 'README.md', line: 3}});
  const backend = graph.nodes.find(node => node.id === 'component:backend');
  assert.equal(backend.overview.title, 'Booking Service');
  assert.equal(backend.overview.highlights[0], 'API handles incoming requests.');
  assert.deepEqual(backend.overview.source, {file: 'backend/README.md', line: 3});
});
