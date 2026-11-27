'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { measureCard, edgeLabels } = require('../media/unified-view.js');

const measure = (text, part) => text.length * ({ title: 8, kind: 6, counts: 7 }[part]);
const card = (overrides = {}) => ({
  title: 'Customer app', kind: 'app', source: 'runtime', canExpand: true,
  expanded: false, files: Array(60), children: Array(4), ...overrides
});

test('reserves room for counts and the control column and pluralizes both counters', () => {
  const collapsed = measureCard(card(), measure);
  const expanded = measureCard(card({ expanded: true }), measure);
  assert.equal(collapsed.counts, '4 components · 60 files');
  assert.ok(collapsed.width >= measure(collapsed.counts, 'counts') + 13 + 10 + 8 + 27);
  assert.equal(expanded.width - collapsed.width, 90);
  assert.equal(measureCard(card({ children: ['child'], files: ['main.js'] }), measure).counts, '1 component · 1 file');
  assert.equal(measureCard(card({ children: [], files: ['main.js'] }), measure).counts, '1 file');
  assert.equal(measureCard(card({ kind: 'actor', canExpand: false }), measure).counts, '');
});

test('measures the runtime kind chip on the title row', () => {
  const node = card({ title: 'A'.repeat(22), kind: 'service', children: [], files: [] });
  const sized = measureCard(node, measure);
  assert.equal(sized.kind, 'service');
  assert.ok(sized.width >= measure(node.title, 'title') + measure('SERVICE', 'kind') + 4 + 6 + 10 + 13 + 10 + 8 + 27);
});

test('wraps a long title into two complete lines and grows boxes and headers by one line', () => {
  const title = 'Resource Domain Model and Ports for Backend Integration and Data Workflows';
  for (const expanded of [false, true]) {
    const short = measureCard(card({ expanded }), measure);
    const long = measureCard(card({ title, expanded }), measure);
    assert.equal(long.lines.length, 2);
    assert.equal(long.lines.join(' '), title);
    assert.equal(long.height - short.height, 18);
  }
  const wideTitle = 'A'.repeat(100);
  const wide = measureCard(card({ title: wideTitle }), measure);
  assert.deepEqual(wide.lines, [wideTitle]);
  assert.ok(wide.width > measure(wideTitle, 'title'));
});

test('chooses short labels from runtime kinds and shows full labels on hover', () => {
  const cases = { http: 'HTTP', db: 'DB', llm: 'LLM', runs: 'uses', queue: 'queue', storage: 'storage', custom: 'custom' };
  for (const [kind, short] of Object.entries(cases)) {
    const edge = { kind, label: 'First label / Second label' };
    assert.deepEqual(edgeLabels(edge, false), { short, full: '' });
    assert.deepEqual(edgeLabels(edge, true), { short, full: edge.label });
  }
  const calls = { kind: 'calls', label: 'calls REST endpoint' };
  assert.deepEqual(edgeLabels(calls, false), { short: '', full: '' });
  assert.deepEqual(edgeLabels(calls, true), { short: '', full: calls.label });
});
