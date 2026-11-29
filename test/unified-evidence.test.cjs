'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { git } = require('../src/snapshot.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { composeUnified } = require('../src/unified-model.cjs');
const { composeComparison } = require('../src/unified-compare.cjs');
const { prepareUnifiedSide, attachTestFiles, attachUnanalysedFiles, ignoreMatcher, unifiedOverview, callSiteClassifier, refreshRuntimeEvidence } = require('../src/unified-evidence.cjs');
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
    ['repository.get(id)', 'get', 'EntityRepositoryPort', 'service.py', 'reference'],
    ['repository.get(id)', 'get', 'EntityRepositoryPort.get', 'service.py', 'call'],
    ['AdvisorWorkflow(...).route(question)', 'route', 'AdvisorWorkflow.route', 'advisor.py', 'call'],
    ['response = isinstance(item, FlexibleEntity)', 'FlexibleEntity', 'FlexibleEntity', 'entities.py', 'reference'],
    ['@router.get("/", responses={404: {"model": ErrorResponse}})', 'ErrorResponse', 'ErrorResponse', 'entities.py', 'reference'],
    ['const row = <StatusBanner', 'StatusBanner', 'StatusBanner', 'view.tsx', 'render'],
    ['return <StatusBanner.Warning />;', 'StatusBanner', 'StatusBanner', 'view.tsx', 'render'],
    ['return <Components.StatusBanner />;', 'StatusBanner', 'Components.StatusBanner', 'view.tsx', 'render'],
    ['new StatusBanner()', 'StatusBanner', 'StatusBanner', 'view.tsx', 'call'],
    ['useAllPages<Result<Item>>(query)', 'useAllPages', 'useAllPages', 'route.ts', 'call'],
    ['useAllPages<Result<Item>>(query)', 'Item', 'Item', 'route.tsx', 'reference'],
    ['useState(generateDraftOrderId)', 'generateDraftOrderId', 'generateDraftOrderId', 'order.tsx', 'reference'],
    ['const text = "StatusBanner()"; // StatusBanner()', 'StatusBanner', 'StatusBanner', 'view.tsx', 'unknown'],
    ['', 'StatusBanner', 'StatusBanner', 'view.tsx', 'unknown']
  ];
  for (const [text, token, name, file, expected] of rows) {
    assert.equal(callSiteClassifier(file, text)({ line: 1, column: text.indexOf(token) + 1 }, name), expected, text);
  }
});

test('a cited reference cannot borrow a same-named call from elsewhere on its line', async t => {
  const root = await repository(t);
  for (const [file, text] of [
    ['choices.ts', 'const choices = [Library.parse, unrelated.parse()]'],
    ['choices.py', 'choices = [Library.parse, unrelated.parse()]']
  ]) {
    await write(root, file, text);
    const sites = [text.indexOf('parse') + 1, text.lastIndexOf('parse') + 1, 900]
      .map(column => ({ file, line: 1, column }));
    const analysis = { files: new Map([[file, {}]]), edges: [
      { from: { file }, to: { qualifiedName: 'Library.parse' }, sites }
    ] };
    const { siteKinds } = await prepareUnifiedSide({ root, analysis });
    assert.deepEqual(sites.map(site => siteKinds.get(site)), ['reference', 'call', 'unknown']);
  }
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
  const baseCommit = await commit(' route()', 'call');
  const headCommit = await commit('[route]', 'reference');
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
    { file: 'backend/tests/test_order.py', line: 2, method: 'import', targetFile: service, primary: true },
    { file: 'backend/tests/unit/orders/test_mirror.py', line: 1, method: 'mirrored', primary: true }
  ]);
  assert.deepEqual(proof.nodes[2].testFiles.map(item => item.method), ['colocated', 'colocated']);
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

test('ranks all deepest owners, suppresses shared hubs, and keeps named and discovered tests separate from support', async t => {
  const root = await repository(t);
  const inventory = 'app/inventory/service.py', domain = 'app/domain.py', kernel = 'app/contracts.py';
  const page = 'web/routes/page.tsx', support = 'web/test-utils.tsx', utility = 'web/lib/utility.ts';
  const ruby = 'worker/run.rb', rubyTest = 'worker/run.spec.rb';
  const inventoryTest = 'tests/test_inventory_service.py';
  const kernelTest = 'tests/test_contracts.py';
  const routeTest = 'web/routes/page.spec.tsx';
  const discoveredPy = 'tests/behaviour.py', discoveredTs = 'tests/scenario.ts';
  const imports = 'from app.contracts import Base\nfrom app.domain import One, Two, Three\n';
  const contents = {
    [inventory]: '', [domain]: '', [kernel]: '', [page]: '', [utility]: '', [support]: '', [ruby]: '', [rubyTest]: '',
    [inventoryTest]: imports + 'from app.inventory import service\n',
    [kernelTest]: 'from app.contracts import Base\n',
    [routeTest]: 'import { render } from "../test-utils";\nimport { format } from "../lib/utility";\n',
    [discoveredPy]: 'import app.domain\nasync def test_async(): pass\n',
    [discoveredTs]: 'import { format } from "../web/lib/utility";\nit("works", () => format());\n',
    'tests/README.md': '# Tests', 'tests/__init__.py': imports, 'tests/conftest.py': imports,
    'test_helpers.py': 'def test_fixture(): pass', 'tests/fixtures/test_examples.py': imports,
    'tests/support/test_support.py': imports, 'web/test-utils.spec.ts': 'describe("helper", () => {});',
    'tests/config.ts': 'const setting = "test()";', 'tests/work.py': '"""\ndef test_example(): pass\n"""',
    'tests/test_aux_one.py': 'from app.domain import One\n', 'tests/test_aux_two.py': 'from app.domain import Two\n',
    'tests/test_aux_three.py': 'from app.domain import Three\n',
    'tests/test_missing.py': 'def test_missing(): pass\n'
  };
  await Promise.all(Object.entries(contents).map(([file, content]) => write(root, file, content)));
  const side = await prepareUnifiedSide({ root, analysis: parseAnalysis(fixture) });
  const nodes = [
    { id: 'app', source: 'runtime', files: [inventory, domain, kernel] },
    { id: 'inventory', parent: 'app', title: 'Inventory', files: [inventory] },
    { id: 'domain', parent: 'app', files: [domain] },
    { id: 'kernel', parent: 'app', files: [kernel] },
    { id: 'web', source: 'runtime', files: [page, utility, support] },
    { id: 'route', parent: 'web', files: [page] },
    { id: 'helpers', parent: 'web', files: [support] },
    { id: 'utility', parent: 'web', files: [utility] }, { id: 'worker', files: [ruby, rubyTest] }
  ];
  const unified = { nodes };
  await attachTestFiles(unified, side.proof);
  const tests = id => nodes.find(node => node.id === id).testFiles ?? [];
  assert.deepEqual(tests('inventory'), [{ file: inventoryTest, line: 3, method: 'name', targetFile: inventory, primary: true }]);
  assert.deepEqual(tests('kernel').map(item => [item.file, item.primary]), [[kernelTest, true]]);
  assert.deepEqual(tests('route'), [{ file: routeTest, line: 1, method: 'colocated', targetFile: page, primary: true }]);
  assert.deepEqual(tests('utility').map(item => item.file), [discoveredTs]);
  assert.ok(tests('domain').some(item => item.file === discoveredPy));
  assert.deepEqual(tests('worker'), [{ file: rubyTest, line: 1, method: 'colocated', targetFile: ruby, primary: true }]);
  assert.equal(tests('helpers').length + tests('app').length + tests('web').length, 0);
  assert.equal(unified.testFiles.attachedCount, 9);
  assert.deepEqual(unified.testFiles.unattached.map(item => item.file), ['tests/test_missing.py']);
});

test('uses the most distinct imported symbols after naming and assigns every remaining imported owner', async t => {
  const root = await repository(t);
  const file = 'test_lifecycle.py';
  await write(root, file, 'from app.first import A as One, A as Two\nfrom app.second import B, C\n');
  const side = await prepareUnifiedSide({ root, analysis: parseAnalysis(fixture) });
  const nodes = [
    { id: 'first', files: ['app/first.py'] }, { id: 'second', files: ['app/second.py'] }
  ];
  const unified = { nodes };
  await attachTestFiles(unified, side.proof);
  assert.deepEqual(nodes.map(node => node.testFiles.map(({ method, primary }) => [method, primary])),
    [[['import', undefined]], [['import', true]]]);
  assert.equal(unified.testFiles.attachedCount, 1);
});

test('skips type-only import clauses and bindings and ranks distinct direct calls alongside imports', async t => {
  const root = await repository(t);
  const file = 'web/use-case.test.ts';
  const core = 'web/core.ts', ops = 'web/ops.ts', helper = 'web/utility.ts';
  await write(root, file, [
    'import type { PureType } from "./core";',
    'import { type AnotherType } from "./core";',
    'import { type ExtraType, check } from "./utility";',
    'run();', 'finish();', 'check();'
  ].join('\n'));
  const data = structuredClone(fixture);
  data.files[file] = { methods: { exercise: [1, 6, 'FUNCTION', '', 'exercise'] } };
  data.files[core] = { methods: {} };
  data.files[ops] = { methods: { run: [1, 1, 'FUNCTION', '', 'runOps'], finish: [2, 2, 'FUNCTION', '', 'finishOps'] } };
  data.files[helper] = { methods: { check: [1, 1, 'FUNCTION', '', 'check'] } };
  data.edges.push(['exercise', 'runOps', [[4, 1]]], ['exercise', 'finishOps', [[5, 1]]], ['exercise', 'check', [[6, 1]]]);
  const analysis = parseAnalysis(data);
  const side = await prepareUnifiedSide({ root, analysis });
  const nodes = [{ id: 'a-core', files: [core] }, { id: 'z-ops', files: [ops] }, { id: 'b-helper', files: [helper] }];
  const unified = { nodes, intentAnalysis: analysis };
  await attachTestFiles(unified, side.proof);
  assert.equal(nodes[0].testFiles, undefined);
  assert.deepEqual(nodes[1].testFiles, [{ file, line: 4, method: 'import', targetFile: ops, primary: true }]);
  assert.deepEqual(nodes[2].testFiles, [{ file, line: 3, method: 'import', targetFile: helper }]);
});

test('discovers Go, Java, and Kotlin tests and ignores non-source spec and test names', async t => {
  const root = await repository(t);
  const named = ['go/checkout_test.go', 'java/src/test/java/Checkout.java', 'java/CheckoutTest.java',
    'java/OtherTests.java', 'kotlin/CheckoutTest.kt', 'kotlin/src/test/kotlin/Checks.kt',
    'ruby/other.spec.rb', 'dotnet/some.test.cs'];
  for (const file of [...named, 'example.spec.md', 'notes.test.txt', 'java/Latest.java', 'java/src/test/java/README.md']) {
    await write(root, file, 'Fixture');
  }
  const side = await prepareUnifiedSide({ root, analysis: parseAnalysis(fixture) });
  const unified = { nodes: [] };
  await attachTestFiles(unified, side.proof);
  assert.deepEqual(unified.testFiles.unattached.map(test => test.file), named.sort());
});

test('counts inventoried tests in the runtime denominator and keeps imports at exactly 25 percent', async t => {
  const root = await repository(t);
  const service = 'app/service.py', contract = 'app/contract.py';
  const tests = ['test_a.py', 'test_b.py', 'test_c.py', 'test_d.py'];
  await Promise.all(tests.map((file, i) => write(root, file,
    i === 0 ? 'from app.service import main\nfrom app.contract import Model\n' : 'def test_example(): pass\n')));
  const side = await prepareUnifiedSide({ root, analysis: parseAnalysis(fixture) });
  const nodes = [{ id: 'root', source: 'runtime', files: tests },
    { id: 'service', parent: 'root', files: [service] }, { id: 'contract', parent: 'root', files: [contract] }];
  await attachTestFiles({ nodes }, side.proof);
  assert.deepEqual(nodes.slice(1).map(node => node.testFiles.map(record => record.file)), [['test_a.py'], ['test_a.py']]);
});

test('uses a direct analysed call as test evidence and leaves oversized source lines unknown', async t => {
  const root = await repository(t);
  const fixtureCopy = structuredClone(fixture);
  const file = 'web/handlers.test.js';
  fixtureCopy.files[file] = fixtureCopy.files['web/handlers.js'];
  delete fixtureCopy.files['web/handlers.js'];
  const analysis = parseAnalysis(fixtureCopy);
  const line = '\n'.repeat(6) + ' route();\n';
  await write(root, file, line);
  await write(root, 'api/routes.js', 'export function route() {}');
  const side = await prepareUnifiedSide({ root, analysis });
  const unified = composeUnified(side);
  await attachTestFiles(unified, side.proof);
  const api = unified.nodes.find(node => node.id === 'cb:2.2');
  assert.deepEqual(api.testFiles, [{ file, line: 7, method: 'import', targetFile: 'api/routes.js', primary: true }]);

  await write(root, file, line + ' '.repeat(2 * 1024 * 1024));
  const bounded = composeUnified(await prepareUnifiedSide({ root, analysis }));
  assert.equal(bounded.relations.find(relation => relation.analysisLabel === 'dispatches').kindCounts.unknown, 1);
});

test('names tracked source files the engine did not analyse on the box that holds their folder', async t => {
  const root = await repository(t);
  await git(root, ['init', '-q']);
  const tracked = ['app/root.tsx', 'app/api.ts', 'app/routes.ts', 'app/old/legacy.ts', 'app/__init__.py',
    'app/root.test.ts', 'app/notes.md', 'app/sub/vite.config.ts', 'lib/util.js'];
  for (const file of tracked) await write(root, file, '// source\n');
  await write(root, 'untracked.ts', '// not tracked\n');
  await write(root, '.codeboardingignore', 'app/old/\n');
  await git(root, ['add', ...tracked]);
  const node = (id, files, extra) => ({ id, files, parent: null, source: 'codeboarding', ...extra });
  const unified = { nodes: [
    node('box:@runtime/app', ['app/root.tsx', 'lib/util.js'], { source: 'runtime' }),
    node('cb:shell', ['app/root.tsx'], { parent: 'box:@runtime/app' }),
    node('cb:ghost', ['app/root.tsx'], { parent: 'box:@runtime/app', revisionSide: 'base' })
  ] };
  const analysis = { files: new Map([['app/root.tsx', {}], ['lib/util.js', {}]]),
    coverage: { not_analyzed_by_reason: { other: 3, codeboardingignore: 1 } } };
  await attachUnanalysedFiles(unified, { root, analysis });
  const found = new Map(unified.nodes.map(item => [item.id, item.unanalysedFiles]));
  assert.deepEqual(found.get('cb:shell'), ['app/api.ts', 'app/routes.ts']);
  assert.deepEqual(found.get('box:@runtime/app'), ['app/sub/vite.config.ts']);
  assert.equal(found.get('cb:ghost'), undefined);
  const counts = Object.fromEntries(unified.coverageNote.reasons.map(({ id, count }) => [id, count]));
  assert.deepEqual(counts, { 'no-functions': 3, ignored: 1, 'engine-other': 3, 'engine-codeboardingignore': 1 });
  assert.match(unified.coverageNote.text, /^3 tracked source files without functions or classes/);
  assert.match(unified.coverageNote.explanation, /route tables, shared client objects/);
});

test('the ignore matcher follows the common gitignore forms', () => {
  const ignored = ignoreMatcher('# comment\nbuild/\n*.gen.ts\n/root-only.js\ndocs/**/draft.ts\n!keep.gen.ts\n');
  assert.deepEqual(['build/a.ts', 'x/build/b.ts', 'a.gen.ts', 'root-only.js', 'sub/root-only.js', 'docs/a/b/draft.ts',
    'keep.gen.ts', 'src/app.ts'].map(ignored), [true, true, true, true, false, true, false, false]);
});

test('runtime refresh adds inferred adapter and endpoint evidence to db and LLM flows', async () => {
  const files = {
    'api/infra/neo4j/repo.py': 'class Repo:\n    def get(self):\n        return self.session.execute_read(q)\n',
    'api/infra/neo4j/types.py': 'class T:\n    pass\n',
    'api/core/llm.py': 'URL = "http://ollama:11434"\n',
    'api/tests/test_llm.py': 'URL = "http://ollama:11434"\n',
    'api/other.py': 'URL = "http://example.org"\n',
    'docker-compose.yml': 'services:\n  models:\n    image: ollama/ollama\n'
  };
  const node = (id, kind, extra = {}) => ({ id, kind, title: id.split('/').pop(), code: [], ...extra });
  const model = { meta: { runtimeDetected: true, flowEvidenceVersion: 1 },
    nodes: [node('box:@runtime/api', 'service', { code: Object.keys(files).filter(file => file.startsWith('api/')) }),
      node('box:@runtime/neo4j', 'store'), node('box:@runtime/ollama', 'external', { runtimeEvidence: ['docker-compose.yml'] })],
    edges: [{ from: 'box:@runtime/api', to: 'box:@runtime/neo4j', kind: 'db', evidence: [{ file: 'docker-compose.yml', line: 1 }] },
      { from: 'box:@runtime/api', to: 'box:@runtime/ollama', kind: 'llm', evidence: [{ file: 'docker-compose.yml', line: 3 }] }] };
  const before = JSON.stringify(model);
  const refreshed = await refreshRuntimeEvidence('/unused', model, async file => files[file], undefined);
  assert.equal(JSON.stringify(model), before);
  assert.deepEqual(refreshed.edges[0].evidence, [
    { file: 'docker-compose.yml', line: 1 },
    { file: 'api/infra/neo4j/repo.py', line: 3, kind: 'adapter', rule: 'store folder + session operation' }]);
  assert.deepEqual(refreshed.edges[1].evidence, [
    { file: 'docker-compose.yml', line: 3 },
    { file: 'api/core/llm.py', line: 1, kind: 'endpoint', rule: 'URL to ollama in code' }]);
  const again = await refreshRuntimeEvidence('/unused', refreshed, async file => files[file], undefined);
  assert.equal(again, refreshed);
});
