'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { baselineForecast } = require('../src/forecast-baseline.cjs');
const { checkForecast } = require('../src/forecast-check.cjs');

const model = {
  nodes: [
    { id: 'box:.', level: 0, title: 'repo', children: ['box:api', 'box:web'], code: ['api/a.js', 'api/lib/b.js', 'web/a.js', 'web/b.js'] },
    { id: 'box:api', level: 1, title: 'api', children: [], code: ['api/a.js', 'api/lib/b.js'] },
    { id: 'box:web', level: 1, title: 'web', children: [], code: ['web/a.js', 'web/b.js'] }
  ],
  edges: []
};
const testFile = (path, imports, extra = {}) => ({ path, status: 'A', added: imports.map((text, index) => ({ line: index + 1, text })), imports, ...extra });
const input = (tests, docs = []) => ({ base: 'b', head: 'h', docs, tests });
const byKey = items => new Map(items.map(item => [item.id ?? item.newName, item]));

test('a test importing a box marks the box and its root as changed', () => {
  const raw = baselineForecast(input([testFile('tests/a.test.js', ["import a from '../api/a'"], { imports: ['../api/a'] })]), model);
  const boxes = byKey(raw.boxes);
  assert.deepEqual([...boxes.keys()].sort(), ['box:.', 'box:api']);
  assert.equal(boxes.get('box:api').status, 'changed');
  assert.equal(boxes.get('box:api').level, 1);
  assert.equal(boxes.get('box:.').level, 0);
  assert.deepEqual(boxes.get('box:api').evidence, [{ file: 'tests/a.test.js', line: 1 }]);
  assert.deepEqual(raw.arrows, []);
});

test('a test importing two boxes with no base edge forecasts an arrow from the first to the second', () => {
  const raw = baselineForecast(input([testFile('tests/x.test.js', ["import w from '../web/a'", "import a from '../api/a'"],
    { imports: ['../web/a', '../api/a'] })]), model);
  assert.deepEqual(raw.arrows.map(({ from, to, kind, status }) => ({ from, to, kind, status })),
    [{ from: 'box:web', to: 'box:api', kind: 'call', status: 'added' }]);
  assert.deepEqual(raw.arrows[0].evidence, [{ file: 'tests/x.test.js', line: 2 }]);
  const withEdge = baselineForecast(input([testFile('tests/x.test.js', ["import w from '../web/a'", "import a from '../api/a'"],
    { imports: ['../web/a', '../api/a'] })]), { ...model, edges: [{ from: 'box:web', to: 'box:api', kind: 'call' }] });
  assert.deepEqual(withEdge.arrows, []);
});

test('the own box of an existing test file is the arrow source', () => {
  const raw = baselineForecast(input([testFile('web/b.js', ["import a from '../api/a'"], { imports: ['../api/a'], status: 'M' })]), model);
  assert.deepEqual(raw.arrows.map(({ from, to }) => [from, to]), [['box:web', 'box:api']]);
});

test('imports under a folder no box owns give one added box per top folder', () => {
  const raw = baselineForecast(input([testFile('tests/p.test.js',
    ["import a from '../payments/charge'", "import b from '../payments/refund'", "import c from '../payments/sub/x'"],
    { imports: ['../payments/charge', '../payments/refund', '../payments/sub/x'] })]), model);
  const added = raw.boxes.filter(box => box.status === 'added');
  assert.equal(added.length, 1);
  assert.equal(added[0].newName, 'payments');
  assert.equal(added[0].level, 1);
  assert.equal(added[0].evidence.length, 3);
});

test('a new file inside an owned folder marks the owner as changed, not added', () => {
  const raw = baselineForecast(input([testFile('tests/n.test.js', ["import n from '../api/lib/new'"], { imports: ['../api/lib/new'] })]), model);
  assert.deepEqual(raw.boxes.filter(box => box.status === 'added'), []);
  assert.ok(raw.boxes.some(box => box.id === 'box:api'));
});

test('python imports and package imports', () => {
  const raw = baselineForecast(input([testFile('tests/test_x.py', ['from api.a import f', 'import numpy'], { imports: ['api.a', 'numpy'] })]), model);
  assert.deepEqual(raw.boxes.map(box => box.id).sort(), ['box:.', 'box:api']);
});

test('doc lines mentioning a box path change it and an unknown path adds a box', () => {
  const doc = { path: 'docs/a.md', status: 'M', added: [
    { line: 3, text: 'The `web/` client calls the API.' }, { line: 4, text: 'the `billing/` service' }, { line: 5, text: 'see http://example.com/a/b' }
  ] };
  const raw = baselineForecast(input([], [doc]), model);
  const boxes = byKey(raw.boxes);
  assert.equal(boxes.get('box:web').status, 'changed');
  assert.deepEqual(boxes.get('box:web').evidence, [{ file: 'docs/a.md', line: 3 }]);
  assert.equal(boxes.get('billing').status, 'added');
  assert.deepEqual(boxes.get('billing').evidence, [{ file: 'docs/a.md', line: 4 }]);
  assert.equal(raw.boxes.length, 3); // root, web, billing; the URL is ignored
});

test('output is deterministic and passes the checker', () => {
  const tests = [testFile('tests/a.test.js', ["import w from '../web/a'", "import p from '../payments/x'"], { imports: ['../web/a', '../payments/x'] })];
  const docs = [{ path: 'docs/a.md', status: 'M', added: [{ line: 1, text: 'the `billing/` service' }] }];
  const first = baselineForecast(input(tests, docs), model);
  assert.deepEqual(baselineForecast(input(tests, docs), model), first);
  const checked = checkForecast(first, { model, input: input(tests, docs) });
  assert.deepEqual(checked.dropped, []);
  assert.equal(checked.boxes.length, first.boxes.length);
});

test('an empty input gives an empty forecast', () => {
  assert.deepEqual(baselineForecast(input([]), model), { boxes: [], arrows: [] });
});
