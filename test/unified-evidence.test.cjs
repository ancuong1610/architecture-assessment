'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { git } = require('../src/snapshot.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { composeUnified, classifyCallSite } = require('../src/unified-model.cjs');
const { composeComparison } = require('../src/unified-compare.cjs');
const { prepareUnifiedSide, attachTestFiles, unifiedOverview } = require('../src/unified-evidence.cjs');
const { analysis: fixture } = require('./fixtures/unified-map.cjs');

async function repository(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unified-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, file, content) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

test('call site kinds distinguish invocations, JSX, references and unavailable lines', () => {
  const rows = [
    ['repository.get(id)', 'EntityRepositoryPort', 'service.py', 'reference'],
    ['repository.get(id)', 'EntityRepositoryPort.get', 'service.py', 'call'],
    ['AdvisorWorkflow(...).route(question)', 'AdvisorWorkflow.route', 'advisor.py', 'call'],
    ['response = isinstance(item, FlexibleEntity)', 'FlexibleEntity', 'entities.py', 'reference'],
    ['@router.get("/", responses={404: {"model": ErrorResponse}})', 'ErrorResponse', 'entities.py', 'reference'],
    ['const row = <StatusBanner', 'StatusBanner', 'view.tsx', 'render'],
    ['return <StatusBanner.Warning />;', 'StatusBanner', 'view.tsx', 'render'],
    ['return <Components.StatusBanner />;', 'Components.StatusBanner', 'view.tsx', 'render'],
    ['new StatusBanner()', 'StatusBanner', 'view.tsx', 'call'],
    ['useAllPages<Result<Item>>(query)', 'useAllPages', 'route.ts', 'call'],
    ['useAllPages<Result<Item>>(query)', 'Item', 'route.tsx', 'reference'],
    ['useState(generateDraftOrderId)', 'generateDraftOrderId', 'order.tsx', 'reference'],
    ['const text = "StatusBanner()"; // StatusBanner()', 'StatusBanner', 'view.tsx', 'reference'],
    [undefined, 'StatusBanner', 'view.tsx', 'unknown']
  ];
  for (const [line, name, file, expected] of rows) assert.equal(classifyCallSite(line, name, file), expected, line);
});

test('comparison classifies each cited line from its own revision even while the worktree has changed', async t => {
  const root = await repository(t);
  await git(root, ['init', '-q']);
  const file = 'web/handlers.js';
  const commit = async (line, label) => {
    await write(root, file, '\n'.repeat(6) + line + '\n');
    await git(root, ['add', '--', file]);
    await git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
      'commit', '-qm', label]);
    return (await git(root, ['rev-parse', 'HEAD'])).trim();
  };
  const baseCommit = await commit('route()', 'call');
  const headCommit = await commit('register(route)', 'reference');
  await write(root, file, '\n'.repeat(6) + '<route.Component />');
  const analysis = parseAnalysis(fixture);
  const before = await prepareUnifiedSide({ root, commit: baseCommit, label: 'Base', analysis });
  const after = await prepareUnifiedSide({ root, commit: headCommit, label: 'Head', analysis });
  const comparison = composeComparison(before, after);
  const relation = comparison.relations.find(item => item.analysisLabel === 'dispatches');
  assert.equal(relation.label, 'references');
  assert.equal(relation.baseLabel, 'calls');
  assert.deepEqual(relation.kindCounts, { call: 0, render: 0, reference: 1, unknown: 0 });
  assert.deepEqual(relation.baseKindCounts, { call: 1, render: 0, reference: 0, unknown: 0 });
  assert.equal(relation.projections[0].baseRows[0].kind, 'call');
  assert.equal(relation.projections[0].rows[0].kind, 'reference');
  assert.equal(composeUnified(after).relations.find(item => item.analysisLabel === 'runs tool').kindCounts.unknown, 1);
});

test('attaches unanalysed tests by import, colocation, and mirrored path, citing the matching line', async t => {
  const root = await repository(t);
  const sources = ['backend/cct/orders/service.py', 'backend/cct/orders/model.py', 'web/view.tsx'];
  const [service, model, view] = sources;
  const input = {
    [service]: '', [model]: '', [view]: '',
    'backend/tests/test_order.py': '\nfrom cct.orders.service import create\n',
    'backend/tests/unit/orders/test_mirror.py': 'def test_order(): pass',
    'web/view.test.tsx': `import { thing } from '../backend/example';`,
    'web/view.spec.tsx': 'import { render } from "./view.js";',
    'backend/test_missing.py': 'from dependency import stuff',
    'coverage/coverage-summary.json': 'invalid JSON is acceptable',
    'backend/junit-ci.xml': 'invalid XML is acceptable',
    'docs/README.md': 'Docs fallback paragraph.\n\nSecond paragraph.',
    'README.md': '# Title\n\nPrimary README description.\n\nSecond paragraph.'
  };
  await Promise.all(Object.entries(input).map(([file, content]) => write(root, file, content)));
  const empty = { ...fixture };
  delete empty.description;
  const analysis = parseAnalysis(empty);
  const side = await prepareUnifiedSide({ root, analysis });
  const unified = composeUnified(side);
  assert.equal(unified.description, 'Primary README description.');
  assert.equal(unified.fromDocs, true);
  assert.deepEqual(unified.descriptionSource, { file: 'README.md', line: 3 });
  await fs.unlink(path.join(root, 'README.md'));
  const fallback = composeUnified(await prepareUnifiedSide({ root, analysis }));
  assert.deepEqual([fallback.description, fallback.descriptionSource],
    ['Docs fallback paragraph.', { file: 'docs/README.md', line: 1 }]);
  const proof = { nodes: [
    { id: 'root', files: sources }, { id: 'orders', parent: 'root', files: [service, model] },
    { id: 'view', parent: 'root', files: [view] }
  ] };
  await attachTestFiles(proof, side.proof);
  assert.equal(proof.nodes[0].testFiles, undefined);
  assert.deepEqual(proof.nodes[1].testFiles, [
    { file: 'backend/tests/test_order.py', line: 2, method: 'import', targetFile: service },
    { file: 'backend/tests/unit/orders/test_mirror.py', line: 1, method: 'mirrored' }
  ]);
  assert.deepEqual(proof.nodes[2].testFiles.map(item => item.method), ['import', 'colocated']);
  assert.deepEqual(proof.testFiles, {
    attachedCount: 4, unattachedCount: 1,
    unattached: [{ file: 'backend/test_missing.py', line: 1, reason: 'No imported, colocated, or mirrored code owner' }],
    unattachedReasons: { 'No imported, colocated, or mirrored code owner': 1 },
    reportCount: 2, reports: [{ file: 'backend/junit-ci.xml', line: 1 }, { file: 'coverage/coverage-summary.json', line: 1 }]
  });
  const modules = Array.from({ length: 25 }, (_, index) => ({ doc: 'catalog.md', line: index + 1 }));
  const overview = unifiedOverview(proof, { unlinkedCount: 32, unlinked: modules.slice(0, 20) }, { withoutCode: modules });
  assert.deepEqual(Object.values(overview).map(({ count, items }) => [count, items.length]), [[32, 20], [1, 1], [25, 20]]);
});

test('uses a direct analysed call as test evidence and leaves oversized source lines unknown', async t => {
  const root = await repository(t);
  const fixtureCopy = structuredClone(fixture);
  const file = 'web/handlers.test.js';
  fixtureCopy.files[file] = fixtureCopy.files['web/handlers.js'];
  delete fixtureCopy.files['web/handlers.js'];
  const analysis = parseAnalysis(fixtureCopy);
  const line = '\n'.repeat(6) + 'route();\n';
  await write(root, file, line);
  await write(root, 'api/routes.js', 'export function route() {}');
  const side = await prepareUnifiedSide({ root, analysis });
  const unified = composeUnified(side);
  await attachTestFiles(unified, side.proof);
  const api = unified.nodes.find(node => node.id === 'cb:2.2');
  assert.deepEqual(api.testFiles, [{ file, line: 7, method: 'call', targetFile: 'api/routes.js' }]);

  await write(root, file, line + ' '.repeat(2 * 1024 * 1024));
  const bounded = composeUnified(await prepareUnifiedSide({ root, analysis }));
  assert.equal(bounded.relations.find(relation => relation.analysisLabel === 'dispatches').kindCounts.unknown, 1);
});
