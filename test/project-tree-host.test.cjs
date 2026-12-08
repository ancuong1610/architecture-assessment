const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProjectTreeHost } = require('../src/project-tree-host.cjs');

const answer = { folders: [{ folder: 'src', sentence: 'Holds the application code.', sources: ['files'], readmeOutdated: false }] };

async function setup(t, { executable = '/bin/engine', run } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'project-tree-host-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src/deep'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/a.js'), 'export const a = 1;\n');
  await fs.writeFile(path.join(root, 'src/deep/b.js'), 'export const b = 2;\n');
  const posts = [];
  const revealed = [];
  const calls = [];
  let snapshot = { fingerprint: 'f1', nodes: [], edges: [], changes: { commit: 'abcdef1234567' } };
  const host = createProjectTreeHost({
    root,
    post: message => posts.push(message),
    snapshot: () => snapshot,
    engine: async () => ({ engine: 'claude', executable }),
    listFiles: async () => ['src/a.js', 'src/deep/b.js'],
    loadModel: async () => null,
    run: run ?? (async (...args) => { calls.push(args); return answer; }),
    revealFolder: async folder => { revealed.push(folder); }
  });
  return { root, host, posts, revealed, calls, setSnapshot: value => { snapshot = value; } };
}

test('Project tree request posts placeholders then sentences', async t => {
  const { host, posts } = await setup(t);
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  assert.deepEqual(posts.map(post => post.type), ['project-tree', 'project-tree']);
  assert.deepEqual(posts.map(post => post.status.state), ['running', 'done']);
  assert.equal(posts[0].fingerprint, 'f1');
  assert.ok(posts[0].rows.length);
  assert.equal(posts[0].sentences.src.from, 'none');
  assert.equal(posts[1].sentences.src.text, 'Holds the application code.');
  assert.equal(posts[1].status.commit, 'abcdef1');
});

test('Project tree runs once per fingerprint', async t => {
  const { host, calls, posts } = await setup(t);
  await Promise.all([host.receive({ type: 'project-tree-request', fingerprint: 'f1' }),
    host.receive({ type: 'project-tree-request', fingerprint: 'f1' })]);
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  assert.equal(calls.length, 1);
  assert.equal(posts.at(-1).status.state, 'done');
});

test('Project tree result for an old fingerprint is not posted after a refresh', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { host, posts, setSnapshot } = await setup(t, { run: async () => { await gate; return answer; } });
  const pending = host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  while (posts.length < 1) await new Promise(resolve => setImmediate(resolve));
  setSnapshot({ fingerprint: 'f2', nodes: [], edges: [] });
  release();
  await pending;
  assert.deepEqual(posts.map(post => post.status.state), ['running']);
});

test('Project tree without an engine posts no-engine and never runs', async t => {
  const { host, posts, calls } = await setup(t, { executable: null });
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].status.state, 'no-engine');
  assert.equal(calls.length, 0);
});

test('Project tree stop aborts the run and posts stopped; failures post failed with the tree', async t => {
  const stopped = await setup(t, { run: (_engine, _prompt, { signal }) => new Promise((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason))) });
  const pending = stopped.host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  while (stopped.posts.length < 1) await new Promise(resolve => setImmediate(resolve));
  await stopped.host.receive({ type: 'project-tree-stop' });
  await pending;
  assert.deepEqual(stopped.posts.map(post => post.status.state), ['running', 'stopped']);
  const failed = await setup(t, { run: async () => { throw new Error('engine exploded'); } });
  await failed.host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  assert.equal(failed.posts.at(-1).status.state, 'failed');
  assert.match(failed.posts.at(-1).status.message, /engine exploded/);
  assert.ok(failed.posts.at(-1).rows.length);
});

test('Stop while a newer run is still preparing leaves that run alone', async t => {
  const { host, posts } = await setup(t);
  const pending = host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  await host.receive({ type: 'project-tree-stop' });
  await pending;
  assert.ok(posts.every(post => post.status.state !== 'stopped'));
  assert.equal(posts.at(-1).status.state, 'done');
});

test('explanations still show when the cache cannot be written', async t => {
  const { host, posts, root } = await setup(t);
  await fs.mkdir(path.join(root, '.architecture-assessment/explanations/project-tree.json'), { recursive: true });
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  assert.equal(posts.at(-1).status.state, 'done');
  assert.equal(posts.at(-1).sentences.src.from, 'ai');
});

test('the posted tree carries its quick links', async t => {
  const { host, posts } = await setup(t);
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  assert.ok(posts.every(post => Array.isArray(post.quickLinks)));
});

test('the running notice already carries cached sentences', async t => {
  const { host, posts, setSnapshot } = await setup(t, { run: async (_engine, prompt) => {
    const sent = JSON.parse(prompt.split('\n').find(line => line.startsWith('{')));
    return { folders: sent.folders.filter(folder => folder.path === 'src').map(folder => ({ folder: folder.path, sentence: 'Holds the application code.', sources: ['files'], readmeOutdated: false })) };
  } });
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  setSnapshot({ fingerprint: 'f2', nodes: [], edges: [], changes: { commit: 'abcdef1234567' } });
  host.snapshotChanged();
  await host.receive({ type: 'project-tree-request', fingerprint: 'f2' });
  const running = posts.filter(post => post.fingerprint === 'f2' && post.status.state === 'running').at(-1);
  assert.equal(running.sentences.src.from, 'ai');
});

test('project-tree-open rejects paths outside the workspace', async t => {
  const { host, root, revealed } = await setup(t);
  await host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  for (const bad of ['../x', '..', path.resolve(root, 'src'), 'src/../../x', 'a · b', 'missing', 'src/a.js', 5, undefined])
    await host.receive({ type: 'project-tree-open', path: bad });
  assert.deepEqual(revealed, []);
  await host.receive({ type: 'project-tree-open', path: 'src/deep' });
  assert.deepEqual(revealed, [path.join(root, 'src/deep')]);
});

test('snapshotChanged aborts a run for an old fingerprint without posting', async t => {
  let seen;
  const { host, posts, setSnapshot } = await setup(t, { run: (_engine, _prompt, { signal }) => {
    seen = signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  const pending = host.receive({ type: 'project-tree-request', fingerprint: 'f1' });
  while (!seen) await new Promise(resolve => setImmediate(resolve));
  setSnapshot({ fingerprint: 'f2', nodes: [], edges: [] });
  host.snapshotChanged();
  await pending;
  assert.equal(seen.aborted, true);
  assert.deepEqual(posts.map(post => post.status.state), ['running']);
});

test('project-tree-open accepts a folder whose name starts with two dots', async t => {
  const { host, root, revealed } = await setup(t);
  await fs.mkdir(path.join(root, '..foo'));
  await host.receive({ type: 'project-tree-open', path: '..foo' });
  assert.deepEqual(revealed, [path.join(root, '..foo')]);
});
