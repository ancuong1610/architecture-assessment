const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { boardingData, boardingDiff } = require('../src/boarding-data.cjs');
const { compareExports, readExportComparison } = require('../src/export-comparison.cjs');
const { snapshot } = require('../src/snapshot.cjs');

test('renderer receives code links on different scopes, including workspace package edges', () => {
  const file = 'apps/client/route.ts';
  const data = boardingData({
    project: 'fixture',
    nodes: [
      { id: 'client', label: 'Client', kind: 'component', file: 'apps/client/package.json', line: 2 },
      { id: 'child', label: 'Routes', kind: 'component', parent: 'client' },
      { id: 'route', label: 'GET Reports', kind: 'function', file, line: 9, parent: 'child' },
      { id: 'api', label: 'API', kind: 'component', file: 'packages/api/package.json', line: 2 },
      { id: 'handler', label: 'reports', kind: 'function', file: 'packages/api/http.py', line: 12, parent: 'api' },
    ],
    edges: [
      { source: 'route', target: 'api', kind: 'import', file, line: 1 },
      { source: 'route', target: 'handler', kind: 'http', method: 'GET', route: '/reports', confidence: 'inferred', file, line: 11 },
    ],
  });
  assert.ok(data.components[0].components[0].component_id.startsWith(data.components[0].component_id + '.'));
  const [edge] = data.components_relations;
  assert.equal(edge.is_static, false);
  assert.equal(edge.all_edges.length, 2);
  assert.equal(data.methods_index[edge.all_edges[0].target].file_path, 'packages/api/package.json');
  assert.equal(edge.key_edges[0].call_sites[0].line, 11);
  assert.equal(data.methods_index[edge.key_edges[0].target].start_line, 12);
});

test('renders historical component deletions and edge additions from actual Git snapshots', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assessment-board-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  for (const folder of ['web', 'old', 'api']) fs.mkdirSync(path.join(root, folder));
  fs.writeFileSync(path.join(root, 'old/run.ts'), 'export function run() {}');
  fs.writeFileSync(path.join(root, 'api/run.ts'), 'export function run() {}');
  fs.writeFileSync(path.join(root, 'web/app.ts'), "import { run } from '../old/run'; run()");
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const base = git('rev-parse', 'HEAD');
  fs.rmSync(path.join(root, 'old'), { recursive: true, force: true });
  fs.writeFileSync(path.join(root, 'web/app.ts'), "import { run } from '../api/run'; run()");
  const graph = await snapshot(root, { base, compareArchitecture: true });
  assert.ok(graph.baseline, graph.warnings.join('\n'));
  const current = boardingData(graph);
  const diff = boardingDiff(current, base, boardingData(graph.baseline), graph.changes.files);
  const components = new Map(diff.components.map(component => [component.name, component]));
  assert.equal(components.get('old').diff_status, 'deleted');
  assert.equal(components.get('web').diff_status, 'modified');
  assert.ok(diff.components_relations.some(edge => edge.dst_name === 'old' && edge.diff_status === 'deleted'));
  assert.ok(diff.components_relations.some(edge => edge.dst_name === 'api' && edge.diff_status === 'added'));
  assert.match(current.description, /2 of 2 changed paths/);
});

test('renderer opens Git diffs only for changed paths and opens other source links normally', async () => {
  const { renderBridge } = require('../src/boarding-view.cjs');
  const events = [];
  const panel = { webview: { postMessage: async () => {} } };
  const bridge = renderBridge(panel, {}, {
    openSource: (...args) => events.push(['source', ...args]),
    openDiff: (...args) => events.push(['diff', ...args])
  });
  bridge.update('snapshot', { project: 'Fixture', nodes: [], edges: [],
    changes: { base: 'HEAD', files: [{ file: 'changed.ts', status: 'M' }] } });
  await bridge.receive({ type: 'open-file', filePath: 'changed.ts', line: 4, openGitDiff: true });
  await bridge.receive({ type: 'open-file', filePath: 'other.ts', line: 8, openGitDiff: true });
  await bridge.receive({ type: 'open-file', filePath: 'changed.ts', line: 12 });
  assert.deepEqual(events, [
    ['diff', 'changed.ts', 4], ['source', 'other.ts', 8], ['source', 'changed.ts', 12]
  ]);
});

function exportsFixture() {
  const component = (component_id, name, extra = {}) => ({ component_id, name, ...extra });
  const relation = (src_id, dst_id) => ({ src_id, dst_id });
  const client = component('client', 'Client', { assigned_files: ['src/private.ts'] });
  const api = component('api', 'API');
  const baseline = {
    components: [client, component('old', 'Old'), api],
    components_relations: [relation('client', 'api'), relation('old', 'client')]
  };
  const current = {
    metadata: { format_version: 'v1' },
    components: [{ ...client, components: [api] }, component('new', 'New')],
    components_relations: [relation('api', 'client'), relation('client', 'new'), relation('client', 'new')]
  };
  return { baseline, current };
}

test('export comparison tracks opaque component IDs and added and removed directed pairs across levels', () => {
  const { baseline, current } = exportsFixture();
  const result = compareExports(baseline, current);
  assert.equal(result.status, 'Components: 1 added, 1 modified, 1 removed. Directed relations: 2 added, 0 modified, 2 removed.');
  assert.deepEqual(Object.fromEntries(result.diff.components.map(node => [node.name, node.diff_status])),
    { Client: 'unchanged', API: 'modified', New: 'added', Old: 'deleted' });
  assert.deepEqual(result.diff.components_relations.map(edge => [edge.src_name, edge.dst_name, edge.diff_status]), [
    ['API', 'Client', 'added'], ['Client', 'New', 'added'], ['Client', 'API', 'deleted'], ['Old', 'Client', 'deleted']
  ]);
  assert.ok(result.diff.components.every(node => /^[a-f0-9]{64}$/.test(node.component_id)));
  assert.equal(result.current.components[0].component_id, compareExports(baseline, baseline).current.components[0].component_id);
  assert.doesNotMatch(JSON.stringify(result), /src\/private\.ts/);
});

test('identical and empty exports show explicit comparison results', () => {
  const { current } = exportsFixture();
  const identical = compareExports(current, current);
  assert.ok([...identical.diff.components, ...identical.diff.components_relations]
    .every(item => item.diff_status === 'unchanged'));
  assert.match(identical.status, /No component or directed relation changes/);
  assert.equal(compareExports({ components: [] }, { components: [] }).status, 'Both exports contain no components.');
});

test('export comparison detects metadata changes at stable component IDs and endpoints', () => {
  const baseline = {
    components: [{ component_id: 'frontend', name: 'Frontend' }, { component_id: 'api', name: 'API' }],
    components_relations: [{ src_id: 'frontend', dst_id: 'api', relation: 'reads catalogue' }]
  };
  const current = {
    components: [{ component_id: 'frontend', name: 'Customer frontend' }, { component_id: 'api', name: 'API' }],
    components_relations: [{ src_id: 'frontend', dst_id: 'api', relation: 'queries search index' }]
  };
  const result = compareExports(baseline, current);
  assert.equal(result.diff.components.find(component => component.name === 'Customer frontend').diff_status, 'modified');
  assert.equal(result.diff.components_relations[0].diff_status, 'modified');
  assert.match(result.status, /Components: 0 added, 1 modified, 0 removed\. Directed relations: 0 added, 1 modified, 0 removed/);
  assert.deepEqual(result.details, {
    components: [{ status: 'modified', label: 'Customer frontend' }],
    relations: [{ status: 'modified', label: 'Customer frontend → API' }],
    componentCount: 1,
    relationCount: 1
  });
});

test('export files are read by role and parse errors can be recovered on reload', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assessment-export-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const baselineFile = path.join(directory, 'before.json');
  const currentFile = path.join(directory, 'after.json');
  const { baseline, current } = exportsFixture();
  fs.writeFileSync(baselineFile, JSON.stringify(baseline));
  fs.writeFileSync(currentFile, '{}');
  await assert.rejects(readExportComparison(baselineFile, currentFile), /^Error: Current export: Expected CodeBoarding/);
  fs.writeFileSync(currentFile, JSON.stringify(current));
  assert.deepEqual(await readExportComparison(baselineFile, currentFile), compareExports(baseline, current));
});

test('detached renderer loads and replays the diff without invoking workspace or Git handlers', async () => {
  const { renderBridge } = require('../src/boarding-view.cjs');
  const { baseline, current } = exportsFixture();
  const comparison = compareExports(baseline, current);
  const events = [];
  const panel = { webview: { postMessage: async event => events.push(event) } };
  const bridge = renderBridge(panel, {}, {
    exportComparison: true,
    refresh: () => bridge.update('export-comparison', comparison),
    openSource: assert.fail,
    openDiff: assert.fail,
    history: assert.fail,
    compare: assert.fail
  });
  await bridge.receive({ type: 'load-analysis' });
  await bridge.receive({ type: 'open-file', filePath: 'secret.ts', openGitDiff: true });
  await bridge.receive({ type: 'get-commit-history' });
  await bridge.receive({ type: 'get-commit-diff', baseCommit: 'a'.repeat(40) });
  assert.deepEqual(events.map(event => event.type), [
    'analysis-state-changed', 'commit-diff-result', 'analysis-loaded', 'commit-diff-result',
    'export-comparison-status', 'commit-history-result'
  ]);
  assert.equal(events[2].hasWorkspace, false);
  assert.equal(events[2].hasGit, false);
  assert.equal(events[3].diffResult, comparison.diff);
  assert.equal(events[4].details, comparison.details);
  events.length = 0;
  await bridge.receive({ type: 'load-analysis' });
  assert.deepEqual(events.map(event => event.type), [
    'commit-diff-result', 'analysis-loaded', 'commit-diff-result', 'export-comparison-status'
  ]);
});
