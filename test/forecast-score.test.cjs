'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { trueDelta, scoreForecast } = require('../src/forecast-score.cjs');

const node = (id, level, code = []) => ({ id, level, code, children: [] });
const baseModel = { nodes: [node('box:.', 0), node('box:api', 1, ['api/a.js']), node('box:web', 1, ['web/a.js']), node('box:api/deep', 2, ['api/deep/a.js'])], edges: [] };
const headModel = { nodes: [...baseModel.nodes, node('box:payments', 1, ['payments/a.js', 'payments/b.js', 'payments/c.js'])], edges: [] };
const file = path => ({ path, status: 'A' });

test('trueDelta keeps levels 0 and 1 and the added, removed and changed statuses', () => {
  const diff = {
    boxes: [
      { id: 'box:api', level: 1, status: 'changed', files: [file('api/a.js')] },
      { id: 'box:payments', level: 1, status: 'added', files: ['a', 'b', 'c'].map(name => file(`payments/${name}.js`)) },
      { id: 'box:web', level: 1, status: 'removed', files: [file('web/a.js')] },
      { id: 'box:.', level: 0, status: 'changed', files: [file('api/a.js')] },
      { id: 'box:api/deep', level: 2, status: 'changed', files: [file('api/deep/a.js')] },
      { id: 'box:x', level: 1, status: 'moved', files: [] },
      { id: 'box:y', level: 1, status: 'affected', files: [] },
      { id: 'box:z', level: 1, status: 'unchanged', files: [] }
    ],
    flows: [
      { from: 'box:web', to: 'box:api', kind: 'http', status: 'added' },
      { from: 'box:api', to: 'box:web', kind: 'http', status: 'removed' },
      { from: 'box:api', to: 'box:web', kind: 'db', status: 'relabelled' },
      { from: 'box:api/deep', to: 'box:web', kind: 'http', status: 'added' }
    ]
  };
  const truth = trueDelta(diff, baseModel, headModel);
  assert.deepEqual(truth.boxes.map(box => [box.id, box.level, box.status]), [
    ['box:api', 1, 'changed'], ['box:payments', 1, 'added'], ['box:web', 1, 'removed'], ['box:.', 0, 'changed']]);
  assert.deepEqual(truth.boxes[1].files, ['payments/a.js', 'payments/b.js', 'payments/c.js']);
  assert.deepEqual(truth.arrows.map(({ from, to, status }) => ({ from, to, status })), [
    { from: 'box:web', to: 'box:api', status: 'added' }, { from: 'box:api', to: 'box:web', status: 'removed' }]);
});

const truthOf = (boxes, arrows = []) => ({ boxes, arrows });
const trueBoxes = [
  { id: 'box:api', level: 1, status: 'changed', files: ['api/a.js'] },
  { id: 'box:payments', level: 1, status: 'added', files: ['payments/a.js', 'payments/b.js', 'payments/c.js'] }
];

test('exact matches score as precision and recall 1', () => {
  const forecast = { boxes: [{ id: 'box:api', level: 1, status: 'changed' }, { newName: 'payments', level: 1, status: 'added' }], arrows: [] };
  const score = scoreForecast(forecast, truthOf(trueBoxes));
  assert.deepEqual(score.boxes, { tp: 2, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1 });
  assert.deepEqual(score.arrows, { tp: 0, fp: 0, fn: 0, precision: 1, recall: 1, f1: 1 });
  assert.equal(score.byLevel[1].boxes.tp, 2);
  assert.equal(score.byLevel[0].boxes.precision, 1);
});

test('a status mismatch on an existing box is a false positive and a false negative', () => {
  const score = scoreForecast({ boxes: [{ id: 'box:api', level: 1, status: 'removed' }], arrows: [] }, truthOf([trueBoxes[0]]));
  assert.deepEqual([score.boxes.tp, score.boxes.fp, score.boxes.fn, score.boxes.f1], [0, 1, 1, 0]);
});

test('an added box matches by folder overlap of at least half the true files', () => {
  const real = [trueBoxes[1]];
  const hit = scoreForecast({ boxes: [{ newName: 'payments', level: 1, status: 'added' }], arrows: [] }, truthOf(real));
  assert.equal(hit.boxes.tp, 1);
  const two = { id: 'box:p', level: 1, status: 'added', files: ['p/a.js', 'p/b.js', 'q/c.js'] };
  assert.equal(scoreForecast({ boxes: [{ newName: 'p', level: 1, status: 'added' }], arrows: [] }, truthOf([two])).boxes.tp, 1);
  const third = { id: 'box:pq', level: 1, status: 'added', files: ['p/a.js', 'q/b.js', 'r/c.js'] };
  const miss = scoreForecast({ boxes: [{ newName: 'p', level: 1, status: 'added' }], arrows: [] }, truthOf([third]));
  assert.deepEqual([miss.boxes.tp, miss.boxes.fp, miss.boxes.fn], [0, 1, 1]);
});

test('an added box falls back to normalised name equality', () => {
  const real = [{ id: 'box:src/Pay-ments', level: 1, status: 'added', files: ['x/a.js'] }];
  const score = scoreForecast({ boxes: [{ newName: 'payments', level: 1, status: 'added' }], arrows: [] }, truthOf(real));
  assert.equal(score.boxes.tp, 1);
});

test('two forecast boxes overlapping one true box give one true positive and one false positive', () => {
  const forecast = { boxes: [{ newName: 'payments', level: 1, status: 'added' }, { newName: 'payments/', level: 1, status: 'added' }], arrows: [] };
  const score = scoreForecast(forecast, truthOf([trueBoxes[1]]));
  assert.deepEqual([score.boxes.tp, score.boxes.fp, score.boxes.fn], [1, 1, 0]);
  assert.equal(score.boxes.precision, 0.5);
});

test('an arrow to a matched new box scores as a true positive', () => {
  const forecast = { boxes: [{ newName: 'payments', level: 1, status: 'added' }],
    arrows: [{ from: 'box:api', to: 'payments', kind: 'call', status: 'added' }, { from: 'box:web', to: 'box:api', kind: 'call', status: 'added' }] };
  const truth = truthOf([trueBoxes[1]], [{ from: 'box:api', to: 'box:payments', status: 'added', level: 1 }]);
  const score = scoreForecast(forecast, truth);
  assert.deepEqual([score.arrows.tp, score.arrows.fp, score.arrows.fn], [1, 1, 0]);
  assert.equal(score.arrows.precision, 0.5);
  assert.equal(score.arrows.recall, 1);
});

test('empty against empty is perfect, one empty side scores zero', () => {
  const empty = scoreForecast({ boxes: [], arrows: [] }, truthOf([]));
  assert.deepEqual([empty.boxes.precision, empty.boxes.recall, empty.boxes.f1], [1, 1, 1]);
  const missed = scoreForecast({ boxes: [], arrows: [] }, truthOf([trueBoxes[0]]));
  assert.deepEqual([missed.boxes.precision, missed.boxes.recall, missed.boxes.f1], [0, 0, 0]);
  const alarm = scoreForecast({ boxes: [{ id: 'box:api', level: 1, status: 'changed' }], arrows: [] }, truthOf([]));
  assert.deepEqual([alarm.boxes.precision, alarm.boxes.recall, alarm.boxes.f1], [0, 0, 0]);
  assert.equal(alarm.byLevel[1].boxes.fp, 1);
});

test('an added box prefers a same-level true box over a cross-level one at equal overlap', () => {
  const files = ['pay/a.js', 'pay/b.js'];
  const real = [{ id: 'box:pay0', level: 0, status: 'added', files }, { id: 'box:pay1', level: 1, status: 'added', files }];
  const score = scoreForecast({ boxes: [{ newName: 'pay', level: 1, status: 'added' }], arrows: [] }, truthOf(real));
  assert.deepEqual([score.byLevel[1].boxes.tp, score.byLevel[0].boxes.tp, score.byLevel[0].boxes.fn], [1, 0, 1]);
  const cross = scoreForecast({ boxes: [{ newName: 'pay', level: 0, status: 'added' }], arrows: [] }, truthOf([real[1]]));
  assert.equal(cross.boxes.tp, 1, 'cross-level matches stay allowed');
});
