'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildInsights } = require('../src/insights.cjs');

const feature = (key, title, symbol, file, extra = {}) => ({ key, title, symbol, files: [file], ...extra });

test('buildInsights reports a documented feature with no test call', () => {
  const [insight] = buildInsights({
    features: [feature('connect', 'Connect to the hub', 'DemoHub.connect', 'src/hub.py')],
    docs: [{ file: 'docs/features.md', text: 'Use `DemoHub.connect` to connect.' }],
    tests: []
  });
  assert.equal(insight.kind, 'documented-untested');
  assert.equal(insight.title, 'Documented, not tested: Connect to the hub');
  assert.deepEqual(insight.files, ['src/hub.py']);
  assert.equal(insight.next, 'Ask your agent to add a test for Connect to the hub.');
  assert.match(insight.agentPrompt, /src\/hub\.py/);
  assert.match(insight.agentPrompt, /documented/i);
});

test('buildInsights reports a tested feature missing from docs', () => {
  const [insight] = buildInsights({
    features: [feature('save', 'Save order', 'Orders.save', 'src/orders.js')],
    docs: [{ file: 'README.md', text: 'A small order service.' }],
    tests: new Map([['tests/orders.test.js', 'order.save();']])
  });
  assert.equal(insight.kind, 'tested-undocumented');
  assert.equal(insight.next, 'Document Save order.');
  assert.match(insight.agentPrompt, /src\/orders\.js/);
  assert.match(insight.agentPrompt, /test/i);
});

test('buildInsights reports a public feature with neither docs nor tests', () => {
  const [insight] = buildInsights({
    features: [feature('export', 'Export orders', 'exportOrders', 'src/export.js')],
    docs: [], tests: []
  });
  assert.equal(insight.kind, 'neither');
  assert.equal(insight.title, 'Neither documented nor tested: Export orders');
  assert.equal(insight.next, 'Document Export orders and ask your agent to add a test.');
});

test('buildInsights does not report a feature with both docs and tests', () => {
  const result = buildInsights({
    features: [feature('save', 'Save order', 'Orders.save', 'src/orders.js')],
    docs: [{ file: 'README.md', text: 'Save order is available through Orders.save.' }],
    tests: { 'tests/orders.test.js': 'order.save();' }
  });
  assert.deepEqual(result, []);
});

test('buildInsights reports documented symbols and files that no longer exist', () => {
  const result = buildInsights({
    features: [feature('connect', 'Connect', 'DemoHub.connect', 'src/hub.py')],
    docs: [{ file: 'docs/old.md', text: '`Removed.call` and `src/removed.js` are described here. `DemoHub.connect` remains.' }],
    tests: []
  });
  const gaps = result.filter(item => item.kind === 'docs-overpromise');
  assert.deepEqual(gaps.map(item => item.title), ['Docs over-promise: Removed.call', 'Docs over-promise: src/removed.js']);
  assert.deepEqual(gaps[0].files, ['docs/old.md']);
  assert.equal(gaps[0].next, 'Update docs/old.md or restore Removed.call.');
  assert.match(gaps[0].agentPrompt, /docs\/old\.md/);
});

test('buildInsights narrows to a file scope and returns at most twenty ranked lines', () => {
  const features = Array.from({ length: 25 }, (_, index) =>
    feature('feature-' + index, 'Feature ' + index, 'feature' + index, 'src/' + index + '.js', { rank: index }));
  const scoped = buildInsights({ features, docs: [], tests: [], scope: 'src/24.js' });
  assert.deepEqual(scoped.map(item => item.title), ['Neither documented nor tested: Feature 24']);
  const all = buildInsights({ features, docs: [], tests: [] });
  assert.equal(all.length, 20);
  assert.equal(all[0].title, 'Neither documented nor tested: Feature 24');
});

test('insights module exposes a browser global', () => {
  const context = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'insights.cjs'), 'utf8'), context);
  assert.equal(typeof context.Insights.buildInsights, 'function');
});

test('buildInsights never reports names from external libraries as over-promise', () => {
  const text = [
    'Use `bleak.BleakClient` and `bleak.BleakScanner` to talk to devices.',
    '```python', 'import bleak', 'from bleak import BleakClient', '```',
    'Then `DemoHub.connect` runs.'
  ].join('\n');
  const result = buildInsights({
    features: [feature('connect', 'Connect', 'DemoHub.connect', 'src/hub.py')],
    docs: [{ file: 'docs/ble.md', text }],
    tests: { 't.py': 'hub.connect()' },
    analysis: { files: { 'src/hub.py': { imports: { internal: [], external: ['bleak'], external_stdlib: ['asyncio'] } } } }
  });
  assert.deepEqual(result.filter(item => item.kind === 'docs-overpromise'), []);
});

test('buildInsights skips import lines inside fenced code blocks', () => {
  const text = '```python\nfrom samplelib.hub import Missing_thing\n```\n';
  const result = buildInsights({ features: [], docs: [{ file: 'a.md', text: text + '`foo.Bar_baz`' }], tests: [] });
  assert.deepEqual(result.map(item => item.title), ['Docs over-promise: foo.Bar_baz']);
});

test('buildInsights does not flag a documented name that appears in source code as a parameter or attribute', () => {
  const { buildInsights } = require('../src/insights.cjs');
  const docs = [{ file: 'docs/modules.md', text: 'Pass `client_factory` to swap the transport. Also see `gone_helper`.' }];
  const analysis = { files: { 'src/transport.py': { methods: { 'src.transport': [1, 3, 'MODULE', '', 'm1'] } } } };
  const sourceTexts = new Map([['src/transport.py', 'def make(client_factory=None):\n    return client_factory\n']]);
  const titles = buildInsights({ docs, analysis, sourceTexts }).map(i => i.title);
  assert.ok(!titles.some(t => t.includes('client_factory')), titles.join(' | '));
  assert.ok(titles.some(t => t.includes('gone_helper')), titles.join(' | '));
});

test('buildInsights skips language literals, existing files and duplicate over-promise lines', () => {
  const { buildInsights } = require('../src/insights.cjs');
  const docs = [{ file: 'docs/usage.md', text: 'Run `example/demo.py`; values may be `NaN` or `None`. Run `example/demo.py` again. See `old_api`.' }];
  const titles = buildInsights({ docs, analysis: { files: {} }, fileExists: file => file === 'example/demo.py' }).map(i => i.title);
  assert.deepEqual(titles, ['Docs over-promise: old_api']);
});

test('buildInsights ignores plain words, config file names and names the docs say do not exist', () => {
  const { buildInsights } = require('../src/insights.cjs');
  const docs = [{ file: 'docs/a.md', text: 'Status is `Done` or `Epic`. Install `requirements.txt` and `settings.toml`. There is deliberately no generic `graph_queries` package. Call `OrderService` and `load_orders`.' }];
  const titles = buildInsights({ docs, analysis: { files: {} } }).map(i => i.title.replace('Docs over-promise: ', '')).sort();
  assert.deepEqual(titles, ['OrderService', 'load_orders']);
});

test('buildInsights treats a negation on the previous line as covering the name', () => {
  const { buildInsights } = require('../src/insights.cjs');
  const docs = [{ file: 'docs/a.md', text: 'There is deliberately not\na generic `graph_queries` package.' }];
  assert.deepEqual(buildInsights({ docs, analysis: { files: {} } }).map(i => i.title), []);
});
