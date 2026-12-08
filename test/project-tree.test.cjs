'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { annotateTree, boxForFolder, buildFolderTree, listWorkspaceFiles } = require('../src/project-tree.cjs');

const find = (rows, name) => rows.find(row => row.name === name);

test('buildFolderTree collapses single-folder chains', () => {
  const { rows } = buildFolderTree(['backend/README.md', 'backend/scripts/s.py', 'backend/src/README.md',
    'backend/src/cct/api/a.py', 'backend/src/cct/core/b.py']);
  assert.deepEqual(rows.map(row => row.name), ['backend']);
  const backend = rows[0];
  assert.equal(backend.chain, null);
  assert.deepEqual(backend.children.map(row => row.name), ['cct', 'scripts']);
  const cct = find(backend.children, 'cct');
  assert.equal(cct.path, 'backend/src/cct');
  assert.equal(cct.chain, 'src/cct');
  assert.equal(cct.files, 3);
  assert.deepEqual(cct.children.map(row => row.name), ['api', 'core']);
});

test('buildFolderTree counts every file below a folder', () => {
  const { rows } = buildFolderTree(['a/x.js', 'a/b/y.js', 'a/b/c/z.js', 'a/b/c/w.js', 'd/q.js']);
  assert.equal(find(rows, 'a').files, 4);
  assert.equal(find(find(rows, 'a').children, 'b').files, 3);
  assert.equal(find(rows, 'd').files, 1);
});

test('buildFolderTree puts root files in one row', () => {
  const { rows, rootFiles } = buildFolderTree(['z.md', 'a.md', 'm.json', 'b.txt', 'src/x.js']);
  assert.equal(rootFiles.count, 4);
  assert.deepEqual(rootFiles.names, ['a.md', 'b.txt', 'm.json', 'z.md']);
  assert.deepEqual(rows.map(row => row.name), ['src']);
  assert.equal(buildFolderTree(['a', 'b', 'c', 'd', 'e']).rootFiles.names.length, 4);
  assert.equal(buildFolderTree(['LICENSE', 'README.md', 'package.json']).rootFiles.count, 3);
});

test('buildFolderTree groups dot-folders', () => {
  const { rows, dotFolders } = buildFolderTree(['.github/x', '.agents/y', '.vscode/z', 'src/a.js']);
  assert.ok(rows.every(row => !row.name.startsWith('.')));
  assert.equal(dotFolders.name, '.agents · .github · .vscode');
  assert.equal(dotFolders.files, 3);
  assert.equal(buildFolderTree(['src/a.js']).dotFolders, null);
});

test('buildFolderTree marks test folders', () => {
  const { rows } = buildFolderTree(['test/a.js', 'tests/a.js', '__tests__/a.js', 'spec/a.js', 'src/a.js', 'zoo/a.js']);
  for (const name of ['test', 'tests', '__tests__', 'spec']) assert.equal(find(rows, name).test, true, name);
  assert.equal(find(rows, 'src').test, false);
  assert.deepEqual(rows.map(row => row.name), ['src', 'zoo', '__tests__', 'spec', 'test', 'tests']);
});

test('buildFolderTree opens two levels', () => {
  const { rows } = buildFolderTree(['a/b/c/d.js', 'a/b/e.js', 'a/f.js', 'a/b/g.js', 'a/b/h.js', 'a/b/i.js', 'a/b/c/j.js']);
  const a = rows[0];
  const b = a.children[0];
  const c = b.children[0];
  assert.deepEqual([a.depth, b.depth, c.depth], [0, 1, 2]);
  assert.deepEqual([a.open, b.open, c.open], [true, true, false]);
  assert.ok(b.sample.length <= 3);
  assert.equal(buildFolderTree(['a/b/x.js'], { openDepth: 1 }).rows[0].open, true);
});

test('listWorkspaceFiles is relative to a workspace inside a larger repo', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tree-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const run = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  run('init', '-q');
  await fs.mkdir(path.join(repo, 'sub/a'), { recursive: true });
  await fs.mkdir(path.join(repo, 'sub/.architecture-assessment'), { recursive: true });
  await fs.writeFile(path.join(repo, 'sub/a/x.js'), 'x');
  await fs.writeFile(path.join(repo, 'sub/.architecture-assessment/m.json'), '{}');
  await fs.writeFile(path.join(repo, 'outside.js'), 'x');
  run('add', '-A', '-f');
  run('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  assert.deepEqual(await listWorkspaceFiles(path.join(repo, 'sub')), ['a/x.js']);
});

test('listWorkspaceFiles falls back to a directory walk outside Git', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tree-nogit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'a'));
  await fs.writeFile(path.join(dir, 'a/x.js'), 'x');
  await fs.writeFile(path.join(dir, 'r.md'), 'x');
  assert.deepEqual(await listWorkspaceFiles(dir), ['a/x.js', 'r.md']);
});

const node = (id, extra = {}) => ({ id, kind: 'module', title: id, role: '', code: [], children: [], ...extra });
const modelOf = (...nodes) => ({ nodes, edges: [], meta: {} });

test('boxForFolder prefers the runtime box', () => {
  const model = modelOf(node('box:@runtime/frontend/apps/customer', { kind: 'app' }),
    node('box:frontend/apps/customer/app', { code: ['frontend/apps/customer/app/page.tsx'] }));
  assert.equal(boxForFolder(model, 'frontend/apps/customer').id, 'box:@runtime/frontend/apps/customer');
});

test('boxForFolder ignores synthetic boxes', () => {
  const model = modelOf(node('box:backend/@config', { code: ['backend/pyproject.toml'] }));
  assert.equal(boxForFolder(model, 'backend'), undefined);
});

test('boxForFolder picks the shallowest box inside the folder', () => {
  const model = modelOf(node('box:a', { children: ['box:a/b'], code: ['a/b/x.js', 'a/y.js'] }),
    node('box:a/b', { code: ['a/b/x.js'] }));
  assert.equal(boxForFolder(model, 'a').id, 'box:a');
});

const edge = (method, route, handlerFile) => ({ method, route, handlerFile });

test('annotateTree counts routes by handler file', () => {
  const tree = buildFolderTree(['backend/src/cct/api/a.py', 'backend/src/cct/core/b.py', 'docs/x.md']);
  annotateTree(tree, { model: modelOf(), httpEdges: [edge('get', '/a', 'backend/src/cct/api/a.py'),
    edge('GET', '/a', 'backend/src/cct/api/a.py'), edge('post', '/b', 'backend/src/cct/api/c.py')] });
  const cct = find(tree.rows, 'cct');
  assert.equal(find(cct.children, 'api').routes, 2);
  assert.deepEqual(find(cct.children, 'api').routeList, ['GET /a', 'POST /b']);
  assert.equal(find(cct.children, 'core').routes, undefined);
  assert.equal(find(tree.rows, 'docs').routes, undefined);
  assert.equal(cct.routes, 2);
});

test('annotateTree caps the route list at ten sorted entries', () => {
  const tree = buildFolderTree(['api/a.py']);
  const httpEdges = Array.from({ length: 12 }, (_, i) => edge('get', '/r' + String(i).padStart(2, '0'), 'api/a.py'));
  annotateTree(tree, { model: modelOf(), httpEdges });
  assert.equal(tree.rows[0].routes, 12);
  assert.equal(tree.rows[0].routeList.length, 10);
  assert.equal(tree.rows[0].routeList[0], 'GET /r00');
});

test('annotateTree marks app rows and records the box kind', () => {
  const tree = buildFolderTree(['frontend/apps/customer/app/page.tsx', 'frontend/apps/customer/lib/u.ts', 'docs/x.md']);
  const model = modelOf(node('box:@runtime/frontend/apps/customer', { kind: 'app', children: ['box:frontend/apps/customer/app'] }),
    node('box:frontend/apps/customer/app', { kind: 'module', code: ['frontend/apps/customer/app/page.tsx'] }));
  annotateTree(tree, { model, httpEdges: [] });
  const customer = find(tree.rows, 'customer');
  assert.equal(customer.app, true);
  assert.equal(customer.boxKind, 'app');
  const app = find(customer.children, 'app');
  assert.equal(app.app, true);
  assert.equal(app.boxKind, 'module');
  assert.equal(find(tree.rows, 'docs').app, false);
  assert.equal(find(tree.rows, 'docs').boxId, undefined);
});

test('annotateTree takes the first sentence of the role', () => {
  const tree = buildFolderTree(['a/x.js']);
  const result = annotateTree(tree, { model: modelOf(node('box:a', { title: 'A', role: 'A. B.', code: ['a/x.js'] })), httpEdges: [] });
  assert.equal(result, tree);
  assert.equal(tree.rows[0].role, 'A.');
  assert.equal(tree.rows[0].boxTitle, 'A');
});

test('annotateTree leaves the dot-folder row without a box', () => {
  const tree = buildFolderTree(['.github/w.yml', 'a/x.js']);
  annotateTree(tree, { model: modelOf(node('box:@runtime/.github')), httpEdges: [] });
  assert.equal(tree.dotFolders.boxId, undefined);
  assert.equal(tree.dotFolders.app, false);
});
