const assert = require('node:assert/strict');
const test = require('node:test');
const { buildReview, reviewMarkdown } = require('../src/slice-review.cjs');

function graph() {
  return { project: 'demo', nodes: [
    { id: 'a', kind: 'component', label: 'A' },
    { id: 'nested', kind: 'component', label: 'Nested', parent: 'a' },
    { id: 'af', kind: 'file', file: 'a/x.ts', parent: 'nested' },
    { id: 'b', kind: 'component', label: 'B' },
    { id: 'bf', kind: 'file', file: 'b/y.ts', parent: 'b' }
  ], edges: [{ source: 'af', target: 'bf', file: 'a/x.ts', line: 2 }] };
}

test('deleted file ownership uses baseline; dependency direction and pair deduplication are preserved', () => {
  const baseline = graph();
  const current = graph();
  current.nodes = current.nodes.filter(node => node.id !== 'af');
  current.edges = [{ source: 'bf', target: 'a', file: 'b/y.ts', line: 3 }, { source: 'b', target: 'nested', file: 'b/y.ts', line: 5 }];
  Object.assign(current, { revision: 'head', baseline, changes: { base: 'main', commit: 'sha', files: [
    { file: 'a/x.ts', status: 'D' }, { file: 'b/y.ts', status: 'M' }, { file: 'a/x.ts', status: 'D' }
  ] } });
  const result = buildReview(current);
  assert.deepEqual(result.counts, { files: 2, mapped: 2, unmapped: 0 });
  assert.deepEqual(result.components[0], { id: 'a', label: 'A', status: 'modified', files: [{ file: 'a/x.ts', status: 'D' }] });
  assert.deepEqual(result.dependencyChanges.map(({ source, target, status }) => ({ source, target, status })), [
    { source: 'a', target: 'b', status: 'removed' }, { source: 'b', target: 'a', status: 'added' }
  ]);
  assert.deepEqual(result.dependencyChanges[0].evidence, { file: 'a/x.ts', line: 2 });
  assert.match(reviewMarkdown(result), /Review pending/);
});

test('no baseline means no inferred topology; root-level sources and deleted unknowns stay unmapped', () => {
  const current = graph();
  current.nodes.push({ id: 'root', kind: 'file', file: 'index.ts' });
  current.changes = { files: [{ file: 'index.ts', status: 'M' }, { file: 'a/x.ts', status: 'D' }] };
  const result = buildReview(current);
  assert.equal(result.topologyCompared, false);
  assert.deepEqual(result.dependencyChanges, []);
  assert.deepEqual(result.counts, { files: 2, mapped: 0, unmapped: 2 });
  assert.match(reviewMarkdown(result), /Topology comparison unavailable/);
});

test('requirements link exact source and evidence paths, favor file ownership and never claim passed', () => {
  const current = graph();
  current.nodes.unshift({ id: 'symbol', kind: 'function', file: 'a/x.ts', parent: 'b' });
  current.changes = { files: [{ file: 'a/x.ts', status: 'M' }, { file: 'a/x.ts.old', status: 'M' }, { file: 'spec.md', status: 'M' }] };
  current.requirements = [{ id: 'R1', title: 'One', status: 'passed', source: { file: 'spec.md', line: 8 }, evidence: [{ file: 'a/x.ts', role: 'test' }] }];
  const result = buildReview(current);
  assert.equal(result.components[0].id, 'a');
  assert.equal(result.requirements[0].status, 'Review pending');
  assert.deepEqual(result.requirements[0].linkedChanges, [{ file: 'a/x.ts', status: 'M', role: 'test' }, { file: 'spec.md', status: 'M', role: 'requirement', line: 8 }]);
});

test('Markdown escapes metacharacters, HTML, mentions and line injection', () => {
  const current = graph();
  current.project = '[click](https://x) <script> @everyone\n# injected';
  current.changes = { files: [{ file: 'a/x.ts', status: 'M' }] };
  current.nodes[0].label = '*A* | `x`';
  current.baseline = graph();
  const markdown = reviewMarkdown(buildReview(current));
  assert.ok(markdown.includes('\\[click\\]\\(https://x\\) &lt;script&gt; &#64;everyone \\# injected'));
  assert.ok(markdown.includes('\\*A\\* \\| \\`x\\`'));
  assert.match(markdown, /No changed top-level dependency pairs/);
  assert.ok(!markdown.includes('\n# injected'));
});

test('review is deterministic across node, edge and change ordering and does not mutate input', () => {
  const current = graph();
  current.baseline = { nodes: [], edges: [] };
  current.changes = { files: [{ file: 'b/y.ts', status: 'M' }, { file: 'a/x.ts', status: 'A' }] };
  const before = JSON.stringify(current);
  const first = buildReview(current);
  assert.equal(JSON.stringify(current), before);
  current.nodes.reverse();
  current.edges.reverse();
  current.changes.files.reverse();
  assert.deepEqual(buildReview(current), first);
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { snapshot } = require('../src/snapshot.cjs');

function repository(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-review-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), value);
  };
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  };
  return { root, write, commit, git };
}

test('historical topology compares exact Git blobs regardless of export attributes', async t => {
  const { root, write, commit } = repository(t);
  write('.gitattributes', 'workspace/b export-ignore\nworkspace/a/main.js export-subst\n');
  write('workspace/a/main.js', "const library = require('../b/library');\nconst stamp = '$Format:%H$';\n");
  write('workspace/b/library.js', 'exports.foo = () => 1;\n');
  commit();
  const graph = await snapshot(path.join(root, 'workspace'), { includeReview: true, compareArchitecture: true });
  assert.equal(graph.baseline.sourceHash, graph.sourceHash);
  assert.equal(graph.review.topologyCompared, true);
  assert.equal(graph.review.counts.files, 0);
  assert.deepEqual(graph.review.coverage, { mapped: 2, inventory: 2 });
  assert.match(reviewMarkdown(graph.review), /2 of 2 Git inventory paths appear in the working-tree map/);
  assert.deepEqual(graph.review.dependencyChanges, []);
});

test('a source parse failure withholds dependency deltas while preserving changed paths', async t => {
  const { root, write, commit } = repository(t);
  write('a/main.py', 'from b import lib\n');
  write('b/lib.py', 'def search():\n    return 1\n');
  commit();
  write('a/main.py', 'from b import lib\npartially_written = (\n');
  const { review } = await snapshot(root, { includeReview: true });
  assert.equal(review.counts.files, 1);
  assert.equal(review.topologyCompared, false);
  assert.deepEqual(review.dependencyChanges, []);
  assert.match(reviewMarkdown(review), /source analysis was incomplete/);
  assert.doesNotMatch(reviewMarkdown(review), /Dependency results cover the analyzed source/);
});

test('review distinguishes unavailable requirement mapping from absent mapping', async t => {
  const { root, write, commit } = repository(t);
  write('a/main.ts', 'export const version = 1;\n');
  commit();
  assert.equal((await snapshot(root, { includeReview: true })).review.requirementsStatus, 'absent');
  write('.architecture-assessment/requirements.json', '{malformed');
  const { review } = await snapshot(root, { includeReview: true });
  assert.equal(review.requirementsStatus, 'unavailable');
  assert.match(reviewMarkdown(review), /could not be read/);
});

test('a sparse working tree withholds dependency deltas and keeps Git path coverage', async t => {
  const { root, write, commit, git } = repository(t);
  write('a/main.js', "const library = require('../b/library');\n");
  write('b/library.js', 'exports.foo = () => 1;\n');
  commit();
  git('sparse-checkout', 'set', 'a');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(root, 'b/library.js')), false);
  const { review } = await snapshot(root, { includeReview: true });
  assert.equal(review.counts.files, 0);
  assert.equal(review.topologyCompared, false);
  assert.deepEqual(review.dependencyChanges, []);
  assert.match(reviewMarkdown(review), /tracked files are excluded from the working tree/);
});
