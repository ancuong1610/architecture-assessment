'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');
const { GIT_OPTIONS, localGit } = require('../src/architecture-history.cjs');
const { assertKnownRef, branchOverview, compareRefs, listBranches, resolveTarget } = require('../src/branch-overview.cjs');
const { modelAt } = require('../src/model-at.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');

const ref = branch => 'refs/heads/' + branch;
const main = ref('main');
const route = ref(EXPECTED.a.branch);
const customer = EXPECTED.b.openAt.path;
const client = `${customer}/app/client.ts`;

async function commitFile(root, file, content, subject, env = {}) {
  await fs.writeFile(path.join(root, file), content);
  await localGit(root, ['add', '--', file]);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', subject], { env: { ...GIT_OPTIONS.env, ...env } });
  return (await localGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
}

test('branch overview reports four feature branches and heuristic overlap on the target model', async t => {
  const { root, commits } = await createCompareRepo(t);
  const model = await modelAt(root, commits.main);
  const started = performance.now();
  const overview = await branchOverview(root, { model });
  t.diagnostic(`branchOverview (4 branches): ${(performance.now() - started).toFixed(1)} ms`);
  assert.deepEqual(overview.target, { ref: main, commit: commits.main });
  assert.equal(overview.branches.length, 4);
  const branches = new Map(overview.branches.map(branch => [branch.label, branch]));
  const expected = {
    [EXPECTED.a.branch]: [EXPECTED.a.addedRoute.file, client],
    [EXPECTED.b.branch]: [`${customer}/app/root.tsx`],
    [EXPECTED.c.branch]: ['backend/tests/test_api.py', `${customer}/app/dashboard.test.tsx`],
    [EXPECTED.d.branch]: [`${EXPECTED.d.from}/llm.py`, `${EXPECTED.d.to}/llm.py`]
  };
  for (const [name, files] of Object.entries(expected)) {
    const branch = branches.get(name);
    assert.ok(branch, name);
    assert.deepEqual(branch.aheadBehind, { ahead: 1, behind: 0 });
    assert.deepEqual(branch.files, files);
    assert.deepEqual(branch.authors, ['Git Compare Fixture']);
    assert.ok(Number.isFinite(Date.parse(branch.lastCommit)));
    assert.equal(branch.mine, true);
    assert.equal(branch.stale, false);
    assert.equal(branch.conflict.state, overview.gitSupportsMergeTree ? 'clean' : 'unknown');
  }
  const boxes = ['box:' + customer + '/app'];
  const routeRow = branches.get(EXPECTED.a.branch);
  assert.deepEqual(routeRow.boxes, ['box:backend/src/cct', ...boxes]);
  assert.ok(overview.branches.every(branch => branch.outsideMap === 0));
  assert.deepEqual(branches.get(EXPECTED.d.branch).boxes, ['box:backend/src/cct']);
  assert.deepEqual(routeRow.overlaps, [
    { branch: ref(EXPECTED.d.branch), boxes: ['box:backend/src/cct'] },
    { branch: ref(EXPECTED.b.branch), boxes },
    { branch: ref(EXPECTED.c.branch), boxes }
  ]);
  assert.deepEqual(branches.get(EXPECTED.b.branch).overlaps, [
    { branch: route, boxes }, { branch: ref(EXPECTED.c.branch), boxes }
  ]);
  assert.equal(routeRow.heuristic, true);
});

test('tracked locals deduplicate remotes and origin HEAD resolves to its remote target', async t => {
  const { root, commits } = await createCompareRepo(t);
  const remote = 'refs/remotes/origin/';
  await localGit(root, ['config', 'remote.origin.url', '.']);
  await localGit(root, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
  await localGit(root, ['update-ref', remote + 'trunk', commits.main]);
  await localGit(root, ['update-ref', remote + EXPECTED.a.branch, commits.a]);
  await localGit(root, ['symbolic-ref', remote + 'HEAD/alias', remote + 'trunk']);
  assert.deepEqual(await resolveTarget(root), { ref: main, commit: commits.main });
  await localGit(root, ['symbolic-ref', '--delete', remote + 'HEAD/alias']);
  await localGit(root, ['symbolic-ref', remote + 'HEAD', remote + 'trunk']);
  await localGit(root, ['branch', '--set-upstream-to=origin/' + EXPECTED.a.branch, EXPECTED.a.branch]);
  const branches = await listBranches(root);
  const tracked = branches.find(branch => branch.ref === route);
  assert.equal(tracked.remote, remote + EXPECTED.a.branch);
  assert.ok(!branches.some(branch => [tracked.remote, remote + 'HEAD'].includes(branch.ref)));
  await assertKnownRef(root, tracked.remote);
  assert.deepEqual(await resolveTarget(root), { ref: remote + 'trunk', commit: commits.main });
});

test('overview reports a real conflict, divergence and stale authors', async t => {
  const { root } = await createCompareRepo(t);
  const old = '2001-01-01T12:00:00+00:00';
  const file = `${customer}/app/conflict\nfile.ts`;
  await commitFile(root, file, 'export const side = "common";\n', 'Introduce shared file');
  await localGit(root, ['switch', '-c', 'feat/conflict']);
  await commitFile(root, file, 'export const side = "feature";\n', 'Change shared file on feature', {
    GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old, GIT_AUTHOR_NAME: 'André Author', GIT_AUTHOR_EMAIL: 'other@example.invalid'
  });
  await localGit(root, ['switch', 'main']);
  const target = await commitFile(root, file, 'export const side = "main";\n', 'Change shared file on main');
  await localGit(root, ['config', 'i18n.logOutputEncoding', 'ISO-8859-1']);
  const model = await modelAt(root, target);
  const overview = await branchOverview(root, { target: main, model });
  const branch = overview.branches.find(row => row.ref === ref('feat/conflict'));
  assert.deepEqual(branch.conflict, overview.gitSupportsMergeTree ? { state: 'conflict', files: [file] } : { state: 'unknown' });
  assert.deepEqual(branch.aheadBehind, { ahead: 1, behind: 1 });
  assert.deepEqual(branch.files, [file]);
  assert.deepEqual(branch.authors, ['André Author']);
  assert.equal(Date.parse(branch.lastCommit), Date.parse(old));
  assert.equal(branch.stale, true);
  assert.equal(branch.mine, false);
  assert.equal((await localGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim(), target);
  assert.equal(await fs.readFile(path.join(root, file), 'utf8'), 'export const side = "main";\n');

  await localGit(root, ['config', 'filter.fixture.smudge', 'false']);
  await localGit(root, ['config', 'merge.renormalize', 'true']);
  const withFilters = await branchOverview(root, { target: main, model });
  assert.deepEqual(withFilters.branches.find(row => row.ref === branch.ref).conflict, { state: 'unknown' });
});

test('refs must be known full names and missing targets report an explicit error', async t => {
  const { root, commits } = await createCompareRepo(t);
  for (const hostile of ['--upload-pack=x', 'a;b', '../x', 'HEAD', commits.a, 'refs/heads/missing']) {
    await assert.rejects(assertKnownRef(root, hostile), /Select a branch/);
    await assert.rejects(compareRefs(root, { target: main, branch: hostile }), /Select a branch/);
  }
  await assert.rejects(branchOverview(root, { target: '--upload-pack=x' }), /Select a branch/);
  await assert.rejects(compareRefs(root, { branch: route, other: '../x' }), /Select a branch/);
  await localGit(root, ['branch', '-m', 'master']);
  assert.deepEqual(await resolveTarget(root), { ref: ref('master'), commit: commits.main });
  await localGit(root, ['branch', '-m', 'trunk']);
  await assert.rejects(resolveTarget(root), { message: 'No target branch found: set one explicitly.' });
});

test('compareRefs builds a semantic diff and box history from the selected commits', async t => {
  const { root, commits } = await createCompareRepo(t);
  const mainOnly = `${customer}/app/main-only.ts`;
  const tip = await commitFile(root, mainOnly, 'export const onMain = true;\n', 'Add file on main');
  const threeDot = await compareRefs(root, { target: main, branch: route });
  const twoDot = await compareRefs(root, { target: main, branch: route, mode: 'two-dot' });
  assert.equal(threeDot.base, commits.main);
  assert.equal(twoDot.base, tip);
  assert.equal(threeDot.head, commits.a);
  assert.equal(twoDot.head, commits.a);
  assert.equal(threeDot.mode, 'three-dot');
  assert.equal(twoDot.mode, 'two-dot');
  for (const { from, to, kind } of EXPECTED.a.addedFlows) {
    assert.ok(threeDot.diff.flows.some(flow => flow.status === 'added' && flow.kind === kind &&
      flow.from === 'box:@runtime/' + from && flow.to === 'box:@runtime/' + to));
  }
  const clientBox = threeDot.diff.boxes.find(box => box.id === 'box:' + client);
  assert.deepEqual(clientBox.files, [{ path: client, status: 'M', add: 1, del: 0 }]);
  assert.deepEqual(threeDot.commitsByBox[clientBox.id], [{
    sha: commits.a, subject: 'Add booking route, customer call and Neo4j query'
  }]);
  assert.ok(threeDot.diff.boxes.every(box => !box.files.some(file => file.path === mainOnly)));
  assert.ok(twoDot.diff.boxes.some(box => box.files.some(file => file.path === mainOnly && file.status === 'D')));

  const paired = await compareRefs(root, { branch: route, other: ref(EXPECTED.d.branch), mode: 'two-dot' });
  assert.equal(paired.base, commits.main);
  assert.equal(paired.head, commits.d);
  assert.equal(paired.mode, 'three-dot');
  const moved = paired.diff.boxes.find(box => box.status === 'moved');
  assert.deepEqual(moved.files, [{ path: `${EXPECTED.d.to}/llm.py`, from: `${EXPECTED.d.from}/llm.py`, status: 'R', add: 0, del: 0 }]);
  assert.deepEqual(paired.commitsByBox[moved.id], [{ sha: commits.d, subject: 'Move backend integrations folder' }]);
});

test('tip-to-tip comparison diffs the two branch tips directly, so swapping the sides reverses the change', async t => {
  const { root, commits } = await createCompareRepo(t);
  const forward = await compareRefs(root, { branch: main, other: route, mode: 'tips' });
  const backward = await compareRefs(root, { branch: route, other: main, mode: 'tips' });
  assert.deepEqual([forward.mode, forward.base, forward.head, forward.fork], ['tips', commits.main, commits.a, commits.main]);
  assert.deepEqual([backward.mode, backward.base, backward.head, backward.fork], ['tips', commits.a, commits.main, commits.a]);
  const flow = ({ from, to, kind }) => flows => flows.find(item => item.from === 'box:@runtime/' + from && item.to === 'box:@runtime/' + to && item.kind === kind);
  for (const added of EXPECTED.a.addedFlows) {
    assert.equal(flow(added)(forward.diff.flows).status, 'added');
    assert.equal(flow(added)(backward.diff.flows).status, 'removed');
  }
  // A branch that is behind its fork point shows main's newer files as removed, which the merge base would hide.
  const tip = await commitFile(root, `${customer}/app/main-only.ts`, 'export const onMain = true;\n', 'Add file on main');
  const direct = await compareRefs(root, { branch: main, other: route, mode: 'tips' });
  assert.equal(direct.base, tip);
  assert.ok(direct.diff.boxes.some(box => box.files.some(file => file.path.endsWith('main-only.ts') && file.status === 'D')));
  await assert.rejects(compareRefs(root, { target: main, branch: route, mode: 'tips' }), /two branches/);
});

test('box commit attribution includes files beyond its display cap', async t => {
  const { root } = await createCompareRepo(t);
  const branch = ref('feat/many-files');
  await localGit(root, ['switch', '-c', 'feat/many-files']);
  const directory = path.join(root, customer, 'app');
  await Promise.all(Array.from({ length: 500 }, (_, index) =>
    fs.writeFile(path.join(directory, `a-${index}.ts`), 'export {};\n')));
  await localGit(root, ['add', '--', customer]);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'Add initial files']);
  const overflow = customer + '/app/z.ts';
  const last = await commitFile(root, overflow, 'export {};\n', 'Add overflow file');
  const { diff, commitsByBox } = await compareRefs(root, { branch });
  const id = 'box:@runtime/' + customer;
  const box = diff.boxes.find(box => box.id === id);
  assert.equal(box.files.length, 500);
  assert.ok(!box.files.some(file => file.path === overflow));
  assert.ok(commitsByBox[id].some(commit => commit.sha === last));
});

test('box history includes a merge conflict resolution and preserves a newline in the changed path', async t => {
  const { root } = await createCompareRepo(t);
  const file = `${customer}/app/\nmerge.ts`;
  await commitFile(root, file, 'export const side = "base";\n', 'Introduce merge test file');
  await localGit(root, ['switch', '-c', 'feat/merged']);
  const first = await commitFile(root, file, 'export const side = "first";\n', 'Change from first branch');
  await localGit(root, ['switch', '-c', 'feat/second', 'main']);
  const second = await commitFile(root, file, 'export const side = "second";\n', 'Change from second branch');
  await localGit(root, ['switch', 'feat/merged']);
  await assert.rejects(localGit(root, ['merge', '--no-commit', 'feat/second']), { code: 1 });
  const merged = await commitFile(root, file, 'export const side = "both";\n', 'Resolve the merge');
  const { commitsByBox } = await compareRefs(root, { target: main, branch: ref('feat/merged') });
  const commits = commitsByBox['box:' + file];
  assert.deepEqual(commits[0], { sha: merged, subject: 'Resolve the merge' });
  assert.deepEqual(new Set(commits.slice(1).map(commit => commit.sha)), new Set([first, second]));
});


test('overview lifts new test owners and counts each outside-map rename once', async t => {
  const { root, commits } = await createCompareRepo(t);
  await localGit(root, ['switch', '-c', 'test/new']);
  const testPath = 'backend/tests/test_new.py';
  await commitFile(root, testPath, 'def test_new(): assert True\n', 'Add backend test');
  await localGit(root, ['switch', 'main']);
  await fs.mkdir(path.join(root, 'frontend/packages/ui'), { recursive: true });
  await commitFile(root, 'frontend/packages/ui/button.ts', 'export const button = true;\n', 'Add shared library');
  await localGit(root, ['switch', '-c', 'chore/shared']);
  await localGit(root, ['mv', 'frontend/packages/ui', 'frontend/packages/design-system']);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'Rename shared library']);
  const targetModel = await modelAt(root, commits.main);
  const model = { ...targetModel, nodes: [...targetModel.nodes, {
    id: 'box:workspace-ui', level: 1, code: ['frontend/packages/design-system/button.ts'], children: []
  }] };
  const overview = await branchOverview(root, { model });
  const tests = overview.branches.find(branch => branch.label === 'test/new');
  assert.deepEqual(tests.boxes, ['box:backend/tests']);
  assert.equal(tests.outsideMap, 0);
  const shared = overview.branches.find(branch => branch.label === 'chore/shared');
  assert.equal(shared.outsideMap, 3);
  assert.equal(shared.files.length, 6);
  assert.deepEqual(shared.boxes, []);
});

test('overview leaves the object store unchanged for clean and conflicting divergent merges', async t => {
  const { root } = await createCompareRepo(t);
  const shared = `${customer}/app/shared.ts`;
  await commitFile(root, shared, 'export const side = "base";\n', 'Introduce shared file');
  await localGit(root, ['switch', '--detach']);
  const conflict = await commitFile(root, shared, 'export const side = "conflict";\n', 'Edit shared file on feature');
  await localGit(root, ['switch', 'main']);
  await localGit(root, ['switch', '-c', 'feat/clean-merge']);
  await commitFile(root, `${customer}/app/feature.ts`, 'export const feature = true;\n', 'Add feature file');
  await localGit(root, ['switch', 'main']);
  await commitFile(root, shared, 'export const side = "main";\n', 'Edit shared file on main');

  // Introduce the conflicting ref only after checking the clean merge.
  const before = await localGit(root, ['count-objects', '-v']);
  const cleanOverview = await branchOverview(root);
  if (!cleanOverview.gitSupportsMergeTree) return t.skip('Git lacks merge-tree --write-tree');
  const cleanBranch = cleanOverview.branches.find(row => row.label === 'feat/clean-merge');
  assert.deepEqual(cleanBranch.aheadBehind, { ahead: 1, behind: 1 });
  assert.deepEqual(cleanBranch.conflict, { state: 'clean' });
  assert.equal(await localGit(root, ['count-objects', '-v']), before);

  await localGit(root, ['branch', 'feat/conflicting-merge', conflict]);
  const conflictOverview = await branchOverview(root);
  const conflictBranch = conflictOverview.branches.find(row => row.label === 'feat/conflicting-merge');
  assert.deepEqual(conflictBranch.aheadBehind, { ahead: 1, behind: 1 });
  assert.deepEqual(conflictBranch.conflict, { state: 'conflict', files: [shared] });
  assert.equal(await localGit(root, ['count-objects', '-v']), before);
});

test('a unified-map resolver replaces package boxes, counts evidence files and uses one identity for overlap', async t => {
  const { root, commits } = await createCompareRepo(t);
  const model = await modelAt(root, commits.main);
  const seen = [];
  const boxResolver = file => {
    seen.push(file);
    if (/(?:^|\/)tests?\//.test(file) || /\.test\./.test(file)) return { kind: 'tests' };
    if (file.startsWith('backend/')) return { kind: 'box', id: 'cb:api', title: 'Backend service › Api', parentId: 'box:@runtime/backend' };
    return { kind: 'outside' };
  };
  const overview = await branchOverview(root, { model, boxResolver });
  const rows = new Map(overview.branches.map(branch => [branch.label, branch]));
  const route = rows.get(EXPECTED.a.branch);
  assert.deepEqual(route.boxes, ['cb:api']);
  assert.equal(route.outsideMap, 1);
  assert.deepEqual(route.evidenceFiles, { tests: 0, docs: 0 });
  assert.equal(rows.get(EXPECTED.c.branch).evidenceFiles.tests, 2);
  assert.deepEqual(overview.mapTitles, { 'cb:api': 'Backend service › Api' });
  assert.deepEqual(route.overlaps.map(entry => entry.boxes), [['cb:api']]);
  assert.ok(seen.length > 0);
});

test('branches are sorted by name: natural and case-insensitive, with the current and default branch first', async t => {
  const { sortBranches } = require('../src/branch-overview.cjs');
  const rows = ['feat/b10', 'Feat/a', 'feat/b2', 'main', 'zeta', 'dev'].map(label => ({ ref: ref(label), label }));
  const names = list => list.map(branch => branch.label);
  assert.deepEqual(names(sortBranches(rows, { defaultRef: ref('main') })), ['main', 'dev', 'Feat/a', 'feat/b2', 'feat/b10', 'zeta']);
  assert.deepEqual(names(sortBranches(rows.map(row => ({ ...row, current: row.label === 'zeta' })), { defaultRef: ref('main') })),
    ['main', 'zeta', 'dev', 'Feat/a', 'feat/b2', 'feat/b10']);
  assert.deepEqual(names(rows), ['feat/b10', 'Feat/a', 'feat/b2', 'main', 'zeta', 'dev'], 'the input is not reordered');

  const { root } = await createCompareRepo(t);
  await localGit(root, ['branch', 'Alpha']);
  await localGit(root, ['branch', 'feat/route2']);
  await localGit(root, ['branch', 'feat/route10']);
  assert.deepEqual(names(await listBranches(root)), ['main', 'Alpha', 'chore/move', 'feat/customer-ui', 'feat/route',
    'feat/route2', 'feat/route10', 'test/only']);
});
