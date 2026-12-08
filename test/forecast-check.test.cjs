'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkForecast } = require('../src/forecast-check.cjs');

const model = { nodes: [
  { id: 'box:api', level: 1, children: [], code: ['api/a.js'] },
  { id: 'box:web', level: 1, children: [], code: ['web/a.js'] },
  { id: 'box:api/deep', level: 2, children: [], code: ['api/deep/a.js'] },
  { id: 'box:root', level: 0, children: ['box:api', 'box:web'], code: [] }
], edges: [] };
const input = {
  base: 'b', head: 'h',
  docs: [{ path: 'docs/a.md', status: 'M', added: [{ line: 4, text: 'billing service' }] }],
  tests: [{ path: 'tests/a.test.js', status: 'A', added: [{ line: 1, text: "import x from '../api'" }], imports: ['../api'] }]
};
const evidence = [{ file: 'tests/a.test.js', line: 1 }];
const check = raw => checkForecast(raw, { model, input });
const reasons = result => result.dropped.map(item => item.reason);

test('a valid forecast is kept whole', () => {
  const result = check({
    boxes: [
      { id: 'box:api', status: 'changed', evidence, reason: 'test imports it' },
      { newName: 'billing', level: 1, status: 'added', evidence: [{ file: 'docs/a.md', line: 4 }], reason: 'docs name it' }
    ],
    arrows: [{ from: 'box:web', to: 'billing', kind: 'call', status: 'added', evidence, reason: 'x' }]
  });
  assert.deepEqual(result.dropped, []);
  assert.equal(result.boxes.length, 3); // the two boxes and the root of box:api
  assert.deepEqual(result.boxes[0], { id: 'box:api', level: 1, status: 'changed', evidence, reason: 'test imports it' });
  assert.deepEqual(result.boxes[1].newName, 'billing');
  assert.equal(result.boxes[1].level, 1);
  assert.equal(result.arrows.length, 1);
});

test('each drop reason has its own case', () => {
  const cases = [
    ['schema', { boxes: [{ id: 5, status: 'changed', evidence }] }],
    ['schema', { boxes: [{ id: 'box:api', status: 'exploded', evidence }] }],
    ['unknown box', { boxes: [{ id: 'box:nope', status: 'changed', evidence }] }],
    ['status needs existing box', { boxes: [{ newName: 'billing', level: 1, status: 'removed', evidence }] }],
    ['status needs existing box', { boxes: [{ newName: 'billing', level: 1, status: 'changed', evidence }] }],
    ['no evidence', { boxes: [{ id: 'box:api', status: 'changed', evidence: [] }] }],
    ['no evidence', { boxes: [{ id: 'box:api', status: 'changed' }] }],
    ['evidence not in docs or tests', { boxes: [{ id: 'box:api', status: 'changed', evidence: [{ file: 'src/a.js', line: 1 }] }] }],
    ['evidence not in docs or tests', { boxes: [{ id: 'box:api', status: 'changed', evidence: [{ file: 'tests/a.test.js', line: 99 }] }] }],
    ['level', { boxes: [{ id: 'box:api/deep', status: 'changed', evidence }] }],
    ['level', { boxes: [{ newName: 'deep', level: 2, status: 'added', evidence }] }],
    ['unknown arrow end', { arrows: [{ from: 'box:api', to: 'box:ghost', kind: 'call', status: 'added', evidence }] }],
    ['no evidence', { arrows: [{ from: 'box:api', to: 'box:web', kind: 'call', status: 'added', evidence: [] }] }],
    ['evidence not in docs or tests', { arrows: [{ from: 'box:api', to: 'box:web', kind: 'call', status: 'added', evidence: [{ file: 'x.js', line: 1 }] }] }],
    ['schema', { arrows: [{ from: 'box:api', kind: 'call', status: 'added', evidence }] }]
  ];
  for (const [reason, raw] of cases) {
    const result = check(raw);
    assert.deepEqual(reasons(result), [reason], JSON.stringify(raw));
    assert.deepEqual([result.boxes, result.arrows], [[], []]);
  }
});

test('garbage input is dropped as schema, not thrown', () => {
  assert.deepEqual(check(null), { boxes: [], arrows: [], dropped: [{ element: null, reason: 'schema' }] });
  assert.deepEqual(reasons(check({ boxes: 'x', arrows: [1] })), ['schema', 'schema']);
});

test('an arrow to a dropped added box has an unknown end', () => {
  const result = check({
    boxes: [{ newName: 'billing', level: 1, status: 'added', evidence: [] }],
    arrows: [{ from: 'box:web', to: 'billing', kind: 'call', status: 'added', evidence }]
  });
  assert.deepEqual(reasons(result), ['no evidence', 'unknown arrow end']);
});

test('only valid evidence entries are kept on an element', () => {
  const result = check({ boxes: [{ id: 'box:api', status: 'changed', evidence: [...evidence, { file: 'src/a.js', line: 1 }] }] });
  assert.deepEqual(result.boxes[0].evidence, evidence);
});

test('a kept changed, added or removed level-1 box adds its level-0 ancestor as changed, once', () => {
  const result = check({ boxes: [
    { id: 'box:api', status: 'changed', evidence, reason: 'first' },
    { id: 'box:web', status: 'removed', evidence: [{ file: 'docs/a.md', line: 4 }], reason: 'second' }
  ] });
  const roots = result.boxes.filter(box => box.id === 'box:root');
  assert.deepEqual(roots, [{ id: 'box:root', level: 0, status: 'changed', evidence, reason: 'contains a changed box' }]);
  assert.equal(result.boxes.length, 3);
});

test('an ancestor the forecast already names is not duplicated, and a dropped child adds none', () => {
  const named = check({ boxes: [{ id: 'box:root', status: 'changed', evidence, reason: 'mine' }, { id: 'box:api', status: 'changed', evidence, reason: 'x' }] });
  assert.deepEqual(named.boxes.map(box => [box.id, box.reason]), [['box:root', 'mine'], ['box:api', 'x']]);
  const none = check({ boxes: [{ id: 'box:api', status: 'changed', evidence: [] }] });
  assert.deepEqual(none.boxes, []);
});

test('nullable optional fields from a strict schema are read as absent', () => {
  const result = check({ boxes: [{ id: null, newName: 'Billing', level: null, status: 'added', evidence, reason: 'r' }], arrows: [] });
  assert.deepEqual(result.boxes.map(box => [box.newName, box.level]), [['Billing', 1]]);
  assert.deepEqual(reasons(result), []);
});

test('kept evidence is capped per element and dropped elements are stored small, so the artifact stays under its limit', () => {
  const many = Array.from({ length: 300 }, (_, index) => ({ line: index + 1, text: 'x' }));
  const big = { ...input, tests: [{ ...input.tests[0], added: many }] };
  const sites = many.map(({ line }) => ({ file: 'tests/a.test.js', line }));
  const result = checkForecast({ boxes: [{ id: 'box:api', status: 'changed', evidence: sites, reason: 'r' },
    { id: 'box:nope', status: 'changed', evidence: sites, reason: 'y'.repeat(5000) }], arrows: [] }, { model, input: big });
  assert.equal(result.boxes.find(box => box.id === 'box:api').evidence.length, 20);
  assert.equal(result.dropped.length, 1);
  assert.ok(JSON.stringify(result.dropped).length < 2000, 'a dropped element keeps a few sites and a short reason');
});
