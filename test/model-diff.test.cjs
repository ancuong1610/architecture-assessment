'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { GIT_OPTIONS } = require('../src/architecture-history.cjs');
const { git } = require('../src/snapshot.cjs');
const { modelAt } = require('../src/model-at.cjs');
const { changedFilesFromNameStatus, diffModels, openAt, claimStrength } = require('../src/model-diff.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');

const runtimeId = path => 'box:@runtime/' + path;
const findBox = (diff, id) => diff.boxes.find(box => box.id === id);
const levelZeroFlows = (diff, ...models) => diff.flows.filter(({ from, to }) =>
  models.some(model => [from, to].every(id => model.nodes.some(node => node.id === id && node.level === 0))));

test('semantic diff compares fixture branches from their merge-base', async t => {
  const { root, commits } = await createCompareRepo(t);
  async function compare(branch) {
    const [headCommit, mergeBase] = await Promise.all([
      git(root, ['rev-parse', branch], GIT_OPTIONS),
      git(root, ['merge-base', 'main', branch], GIT_OPTIONS)
    ]);
    const headId = headCommit.trim();
    const baseId = mergeBase.trim();
    assert.equal(baseId, commits.main);
    const [base, head, output] = await Promise.all([
      modelAt(root, baseId),
      modelAt(root, headId),
      git(root, ['diff', '--name-status', '-M', '-z', baseId, headId, '--'], GIT_OPTIONS)
    ]);
    const diff = diffModels(base, head, changedFilesFromNameStatus(output));
    assert.equal(openAt(diff, head, base), diff.summary.openAt);
    return { base, head, diff };
  }

  await t.test('runtime route opens Level 0 with evidenced HTTP and database flows', async () => {
    const { a } = EXPECTED;
    const { base, head, diff } = await compare(a.branch);
    assert.equal(diff.summary.openAt, a.openAt.level === 0 ? null : undefined);
    const flows = levelZeroFlows(diff, head, base);
    assert.equal(flows.length, a.addedFlows.length);
    assert.equal(diff.summary.counts.flows.added, a.addedFlows.length);
    for (const { from, to, kind, evidence } of a.addedFlows) {
      const flow = flows.find(flow => flow.from === runtimeId(from) && flow.to === runtimeId(to) && flow.kind === kind);
      assert.equal(flow?.status, 'added');
      assert.deepEqual(flow.evidence.base, []);
      assert.ok(flow.evidence.head.some(site => site.file === evidence && site.line > 0));
      assert.equal(claimStrength(flow).text, 'New flow');
    }
    const route = findBox(diff, 'box:' + a.addedRoute.file).facts.added.find(fact => fact.kind === 'route');
    assert.ok(route);
    assert.equal(route.target, a.addedRoute.target);
    assert.equal(route.file, a.addedRoute.file);
    assert.ok(!findBox(diff, runtimeId('neo4j')).facts.added.some(fact => fact.kind === 'compose'));
  });

  await t.test('customer UI change opens to the folder inside the app', async () => {
    const { b } = EXPECTED;
    const { base, head, diff } = await compare(b.branch);
    const app = head.nodes.find(node => node.id === runtimeId(b.openAt.path));
    const folder = 'box:' + b.openAt.path + '/app';
    assert.ok(app.children.includes(folder));
    assert.equal(diff.summary.openAt, folder);
    assert.equal(findBox(diff, app.id).status, 'changed');
    assert.equal(findBox(diff, folder).status, 'changed');
    assert.equal(findBox(diff, 'box:' + b.openAt.path + '/app/root.tsx').status, 'changed');
    assert.equal(levelZeroFlows(diff, head, base).length, b.level0FlowChanges);
  });

  await t.test('tests-only changes use the fixture label and make no behaviour claim', async () => {
    const { c } = EXPECTED;
    const { base, head, diff } = await compare(c.branch);
    const boxes = diff.boxes.filter(box => box.files.length);
    assert.ok(boxes.length);
    for (const box of boxes) {
      assert.deepEqual(box.kinds, c.kinds);
      assert.equal(box.testsOnly, true);
      assert.equal(claimStrength(box).text, c.label);
    }
    for (const item of [...diff.boxes, ...diff.flows]) assert.doesNotMatch(claimStrength(item).text, /behaviour/i);
    assert.equal(levelZeroFlows(diff, head, base).length, c.level0FlowChanges);
  });

  await t.test('folder rename is one moved box with zero flow changes', async () => {
    const { d } = EXPECTED;
    const { diff } = await compare(d.branch);
    const moved = diff.boxes.filter(box => box.status === 'moved');
    assert.equal(moved.length, d.movedBoxes);
    assert.equal(moved[0].id, 'box:' + d.to);
    assert.equal(moved[0].from, 'box:' + d.from);
    assert.equal(claimStrength(moved[0]).text, 'Moved');
    assert.equal(diff.summary.counts.boxes.added, 0);
    assert.equal(diff.summary.counts.boxes.removed, 0);
    assert.deepEqual(diff.flows, []);
  });
});

test('name-status parses R100 and keeps spaces and newlines in paths', () => {
  const fields = ['R100', 'old name\n.ts', 'new name\n.ts', 'A', 'added file', 'M', ' leading.ts ',
    'T', 'type change', 'D', 'deleted\n file', ''];
  assert.deepEqual(changedFilesFromNameStatus(fields.join('\0')), [
    { status: 'R', from: 'old name\n.ts', path: 'new name\n.ts' },
    { status: 'A', path: 'added file' },
    { status: 'M', path: ' leading.ts ' },
    { status: 'M', path: 'type change' },
    { status: 'D', path: 'deleted\n file' }
  ]);
  assert.deepEqual(changedFilesFromNameStatus(''), []);
});

const node = (id, level = 0, code = [], children = [], kind = 'folder') => ({ id, level, code, children, kind });
const edge = (from, to, evidence, label = 'imports') => ({ from, to, kind: 'imports', label, evidence });

test('only direct head dependencies with evidence become affected', () => {
  const nodes = [node('changed', 0, ['changed.ts']), node('direct'), node('upstream'), node('empty'), node('base-only')];
  const edges = [
    edge('direct', 'changed', [{ file: 'direct.ts', line: 1 }]),
    edge('upstream', 'direct', [{ file: 'upstream.ts', line: 2 }]),
    edge('empty', 'changed', [])
  ];
  const diff = diffModels(
    { nodes, edges: [...edges, edge('base-only', 'changed', [{ file: 'base-only.ts', line: 3 }])] },
    { nodes, edges },
    [{ path: 'changed.ts', status: 'M' }]
  );
  const direct = findBox(diff, 'direct');
  assert.equal(direct.status, 'affected');
  assert.deepEqual(direct.via, [edges[0]]);
  assert.equal(claimStrength(direct).text, 'Depends on changed code (1 edge)');
  for (const id of ['upstream', 'empty', 'base-only']) assert.equal(findBox(diff, id).status, 'unchanged');
  assert.deepEqual(diff.flows, []);
  assert.equal(diff.summary.regrouped.flows, 1);
});

test('rename remaps folder and file endpoints and rolls up to both parent chains', () => {
  const before = [node('src', 0, ['old.ts'], ['old']), node('dst'),
    node('old', 1, ['old.ts'], ['old-file']), node('old-file', 2, ['old.ts'], [], 'file'), node('consumer')];
  const after = [node('src'), node('dst', 0, ['new.ts'], ['new']),
    node('new', 1, ['new.ts'], ['new-file']), node('new-file', 2, ['new.ts'], [], 'file'), node('consumer')];
  const dependency = (parent, file) => [edge('consumer', parent, [{ file: 'consumer.ts', line: 1 }]),
    edge('consumer', file, [{ file: 'consumer.ts', line: 2 }])];
  const change = { path: 'new.ts', status: 'R', from: 'old.ts' };
  const diff = diffModels(
    { nodes: before, edges: dependency('old', 'old-file') },
    { nodes: after, edges: dependency('new', 'new-file') },
    [change]
  );
  assert.deepEqual(diff.boxes.filter(box => box.status === 'moved').map(box => [box.from, box.id]), [['old', 'new']]);
  assert.deepEqual(diff.flows, []);
  assert.equal(diff.summary.openAt, null);
  assert.deepEqual(findBox(diff, 'src').files, [change]);
  assert.deepEqual(findBox(diff, 'dst').files, [change]);
  assert.equal(claimStrength(findBox(diff, 'consumer')).text, 'Depends on changed code (2 edges)');
});

test('flow relabel preserves both evidence sets and ignores unsupported and unevidenced edges', () => {
  const before = [{ file: 'src.ts', line: 1 }];
  const after = [{ file: 'src.ts', line: 2 }];
  const nodes = [node('source', 0, ['src.ts']), node('target', 0, ['data.csv']), node('other')];
  const base = { nodes, edges: [edge('source', 'target', before, 'old')] };
  const head = { nodes, edges: [edge('source', 'target', after, 'new'), edge('target', 'source', [{ file: 'data.csv', line: 1 }]),
    edge('other', 'target', [])] };
  const change = { path: 'data.csv', status: 'M' };
  const diff = diffModels(base, head, [change]);
  assert.deepEqual(diff.flows, []);
  assert.equal(diff.summary.regrouped.flows, 1);
  const evidenced = diffModels(base, head, [change, { path: 'src.ts', status: 'M' }]);
  assert.deepEqual(evidenced.flows, [
    { from: 'source', to: 'target', kind: 'imports', label: 'new', status: 'relabelled', evidence: { base: before, head: after } }
  ]);
  assert.equal(evidenced.summary.openAt, null);
  assert.deepEqual(diff.summary.notAnalysed, ['data.csv']);
  assert.equal(claimStrength(findBox(diff, 'target')).text, 'Changed, not analysed');
  assert.equal(findBox(diff, 'other').status, 'unchanged');
});

test('regrouping unchanged files suppresses flow and removal claims and marks the new grouping', () => {
  const site = { file: 'source.ts', line: 1 };
  const before = { nodes: [node('before', 0, [site.file]), node('target')], edges: [edge('before', 'target', [site])] };
  const after = { nodes: [node('after', 0, [site.file]), node('target')], edges: [edge('after', 'target', [site])] };
  const regrouped = diffModels(before, after, []);
  assert.deepEqual(regrouped.flows, []);
  assert.deepEqual(regrouped.summary.regrouped, { boxes: 1, flows: 2 });
  assert.equal(regrouped.summary.counts.boxes.added, 0);
  assert.equal(findBox(regrouped, 'before'), undefined);
  const newGrouping = findBox(regrouped, 'after');
  assert.equal(newGrouping.status, 'changed');
  assert.equal(newGrouping.regrouped, true);
  assert.equal(claimStrength(newGrouping).text, 'Changed: 0 files · regrouped');
  const empty = diffModels({ nodes: [node('old-empty')], edges: [] }, { nodes: [node('new-empty')], edges: [] }, []);
  assert.equal(empty.summary.counts.boxes.added, 0);
  assert.equal(empty.summary.counts.boxes.removed, 0);

  after.nodes[0] = node('after', 0, [site.file, 'new.ts']);
  after.edges[0] = edge('after', 'target', [site, { file: 'new.ts', line: 2 }]);
  const evidenced = diffModels(before, after, [{ path: 'new.ts', status: 'A' }]);
  assert.deepEqual(evidenced.flows.map(flow => flow.status), ['added']);
  assert.equal(evidenced.summary.regrouped.flows, 1);
  assert.equal(claimStrength(findBox(evidenced, 'after')).text, 'Changed: 1 file (1 code) · regrouped');
});

test('a rename uses its source for removed flow evidence and its destination for added flow evidence', () => {
  const before = [{ file: 'old.ts', line: 1 }];
  const after = [{ file: 'new.ts', line: 1 }];
  const base = { nodes: [node('source', 0, ['old.ts']), node('target')], edges: [edge('source', 'target', before)] };
  const head = { nodes: [node('source', 0, ['new.ts']), node('target')], edges: [edge('target', 'source', after)] };
  const diff = diffModels(base, head, [{ path: 'new.ts', status: 'R', from: 'old.ts' }]);
  assert.deepEqual(diff.flows.map(({ status, evidence }) => [status, evidence]), [
    ['added', { base: [], head: after }], ['removed', { base: before, head: [] }]
  ]);
  assert.deepEqual(diff.summary.regrouped, { boxes: 0, flows: 0 });
});

test('tests and docs do not make dependants affected, including when their boxes move', () => {
  const nodes = [node('src', 0, ['tests/test_api.py', 'docs/guide.md']), node('consumer')];
  const dependency = target => edge('consumer', target, [{ file: 'consumer.ts', line: 1 }]);
  const model = { nodes, edges: [dependency('src')] };
  for (const files of [['tests/test_api.py'], ['docs/guide.md'], nodes[0].code]) {
    const diff = diffModels(model, model, files.map(path => ({ path, status: 'M' })));
    assert.equal(findBox(diff, 'consumer').status, 'unchanged');
  }
  const head = { nodes: [node('dst', 0, ['tests/test_new_api.py', 'docs/new-guide.md']), node('consumer')], edges: [dependency('dst')] };
  const moved = diffModels(model, head, nodes[0].code.map((from, index) => ({ from, path: head.nodes[0].code[index], status: 'R' })));
  assert.equal(findBox(moved, 'dst').status, 'moved');
  assert.equal(findBox(moved, 'consumer').status, 'unchanged');
});

test('unmapped renames group at the renamed folder and leave the map at Level 0', () => {
  const base = { nodes: [node('owned', 0, ['mapped.ts'])], edges: [] };
  const head = { nodes: [], edges: [] };
  const from = 'frontend/packages/ui';
  const to = 'frontend/packages/design-system';
  const files = ['README.md', 'src/assets/logo.svg', 'src/button.tsx'].map(path => ({ from: `${from}/${path}`, path: `${to}/${path}`, status: 'R' }));
  files.push({ path: 'tools/generated/config.json', status: 'A' });
  const diff = diffModels(base, head, files, { lineStats: new Map([[files[0].path, { add: 1, del: 0 }]]) });
  assert.deepEqual(diff.summary.unmapped, files);
  assert.deepEqual(diff.summary.unmappedGroups, [{ from, to, files: 3 }, { path: 'tools/generated', files: 1 }]);
  assert.equal(diff.summary.openAt, null);
  assert.deepEqual(diffModels(base, head, files.slice(1, 3)).summary.unmappedGroups,
    [{ from: `${from}/src`, to: `${to}/src`, files: 2 }]);
  const owned = { path: 'unmapped-destination.ts', from: 'mapped.ts', status: 'R' };
  assert.deepEqual(diffModels(base, head, [...files, owned]).summary.unmapped, files);
  assert.deepEqual(diffModels(base, head, [{ path: 'mapped.ts', status: 'M' }]).summary.unmapped, []);
});

test('file deletion uses base ownership and reports line stats, kinds and behaviour entries', () => {
  const paths = ['src.ts', 'tests/test_api.py', 'docs/guide.txt', '.github/workflows/build.yml', 'docker-compose.prod.yaml', 'package.json'];
  const [deleted, ...retained] = paths;
  const oldBehaviour = { text: 'Old', test: 'tests/test_api.py::old' };
  const newBehaviour = { text: 'New', test: 'tests/test_api.py::new' };
  const base = { nodes: [{ ...node('package', 0, paths, ['source']), behaviours: [oldBehaviour] },
    node('source', 1, [deleted], [], 'file')], edges: [] };
  const head = { nodes: [{ ...node('package', 0, retained), behaviours: [newBehaviour] }], edges: [] };
  const changes = paths.map(path => ({ path, status: path === deleted ? 'D' : 'M' }));
  const diff = diffModels(base, head, changes, { lineStats: new Map([[deleted, { add: 0, del: 5 }]]) });
  const parent = findBox(diff, 'package');
  const source = findBox(diff, 'source');
  assert.deepEqual(parent.kinds, ['code', 'tests', 'docs', 'config']);
  assert.deepEqual(parent.behaviours, { added: [newBehaviour], removed: [oldBehaviour] });
  assert.deepEqual(parent.facts, { added: [], removed: [] });
  assert.deepEqual(source.files, [{ path: deleted, status: 'D', add: 0, del: 5 }]);
  assert.equal(claimStrength(source).text, 'Removed');
  assert.equal(claimStrength(parent).text, 'Changed: 6 files (1 code, 1 test, 1 docs, 3 config)');
  assert.deepEqual(diff.summary.notAnalysed, []);
});

test('file cap keeps the first 500 sorted paths and reports the full count', () => {
  const paths = Array.from({ length: 501 }, (_, index) => `tests/test-${String(index).padStart(3, '0')}.go`);
  const model = { nodes: [node('tests', 0, paths)], edges: [] };
  const files = paths.map(path => ({ path, status: 'M' })).reverse();
  const diff = diffModels(model, model, files);
  assert.deepEqual(findBox(diff, 'tests').files.map(file => file.path), paths.slice(0, 500));
  assert.deepEqual(diff.summary.notAnalysed, paths.slice(0, 500));
  assert.equal(diff.summary.counts.files, 501);
  assert.equal(diff.summary.truncated, true);
  assert.equal(files[0].path, paths[500]);
});

test('unowned file gives the same layer fallback in the summary and public helper', () => {
  const paths = ['app/view.ts'];
  const model = { nodes: [node('app', 0, paths, ['folder']), node('folder', 1, paths, ['view']),
    node('view', 2, paths, [], 'file')], edges: [] };
  const diff = diffModels(model, model, [{ path: paths[0], status: 'M' }, { path: 'README.md', status: 'M' }]);
  assert.equal(diff.summary.openAt, 'app');
  assert.equal(openAt(diff, model, model), 'app');
});

test('a flow in a modified file changes only when its own evidence line changed', () => {
  const app = node('box:app', 0, ['app.py']);
  const a = node('box:a', 0, ['a.py']);
  const b = node('box:b', 0, ['b.py']);
  const base = { nodes: [app, a, b], edges: [edge('box:app', 'box:a', [{ file: 'app.py', line: 16 }])] };
  // The head drops the app -> a edge (a regrouping artefact) and adds app -> b on a new line.
  const head = { nodes: [app, a, b], edges: [edge('box:app', 'box:b', [{ file: 'app.py', line: 56 }])] };
  const files = [{ path: 'app.py', status: 'M' }];
  const changedLines = new Map([['app.py', { before: [], after: [[56, 57]] }]]);
  const diff = diffModels(base, head, files, { changedLines });
  assert.deepEqual(diff.flows.map(flow => [flow.status, flow.to]), [['added', 'box:b']]);
  assert.equal(diff.summary.regrouped.flows, 1);
  // Without line ranges the file-level rule still applies.
  assert.equal(diffModels(base, head, files).flows.length, 2);
});
