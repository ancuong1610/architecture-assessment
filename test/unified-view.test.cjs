'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { measureCard, measuredCardSize, edgeLabels, agentFocusTarget, documentCounts, evidencePayload } =
  require('../media/unified-view.js');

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
  assert.deepEqual(edgeLabels({ kind: 'inferred' }, true),
    { short: 'Inferred', full: 'Inferred relation (no call sites recorded)' });
  assert.deepEqual(edgeLabels({ kind: 'inferred', label: 'Depends on domain' }, true),
    { short: 'Inferred', full: 'Inferred relation (no call sites recorded) · Depends on domain' });
});

test('bound focus requires both current ordinary-map fingerprints and accepts a null runtime fingerprint', () => {
  const nodes = new Map([['cb:root', { id: 'cb:root', parent: null }]]);
  const binding = { analysisFingerprint: 'analysis', modelFingerprint: null };
  const message = { type: 'agent-focus', focus: { nodes: ['cb:root'], ...binding } };
  assert.deepEqual(agentFocusTarget(message, nodes, binding), { id: 'cb:root', ancestors: [] });
  assert.equal(agentFocusTarget(message, nodes, undefined), undefined);
  assert.equal(agentFocusTarget(message, nodes, { ...binding, analysisFingerprint: 'previous' }), undefined);
  assert.equal(agentFocusTarget(message, nodes, { ...binding, modelFingerprint: 'runtime' }), undefined);
  assert.equal(agentFocusTarget({ ...message, focus: { nodes: ['cb:root'], analysisFingerprint: 'analysis' } },
    nodes, binding), undefined);
  assert.equal(agentFocusTarget({ ...message, focus: { nodes: ['cb:root'], analysisFingerprint: 'analysis' } },
    nodes, { analysisFingerprint: 'analysis' }), undefined);
});

test('uses final rendered badge dimensions and keeps the minimum header height', () => {
  const format = measureCard(card({ expanded: true, documentCounts: { total: 999, contradicted: 50 } }), measure);
  assert.deepEqual(measuredCardSize(format, { width: format.width + 20.4, height: 40 }),
    { ...format, width: format.width + 21 });
  assert.deepEqual(measuredCardSize(format, { width: 150, height: 64.3 }),
    { ...format, width: 200, height: 65 });
});

test('evidence messages retain the explicit revision side and carry only the current comparison id', () => {
  assert.deepEqual(evidencePayload('src/change.js', 42, 'base', 7),
    { file: 'src/change.js', line: 42, side: 'base', comparisonId: 7 });
  assert.deepEqual(evidencePayload('src/change.js', 42, undefined, 7),
    { file: 'src/change.js', line: 42, side: 'head', comparisonId: 7 });
  assert.deepEqual(evidencePayload('src/change.js', 42),
    { file: 'src/change.js', line: 42, side: 'head' });
});

test('counts anchorless claims as documents without adding a contradiction badge', () => {
  const byBox = { 'cb:root': [{ status: 'contradicted', unanchored: true }, { status: 'contradicted' }] };
  assert.deepEqual(documentCounts({ byBox }), { 'cb:root': { total: 2, contradicted: 1 } });
});

test('agent-focus routes a known unified target with its ancestors and leaves legacy or highlight messages alone', () => {
  const nodes = new Map([
    ['cb:root', { id: 'cb:root', parent: null }],
    ['cb:part', { id: 'cb:part', parent: 'cb:root' }],
    ['cb:leaf', { id: 'cb:leaf', parent: 'cb:part' }]
  ]);
  const focus = { action: 'focus', nodes: ['cb:leaf'] };
  assert.deepEqual(agentFocusTarget({ type: 'agent-focus', focus }, nodes),
    { id: 'cb:leaf', ancestors: ['cb:root', 'cb:part'] });
  assert.equal(agentFocusTarget({ type: 'agent-focus', focus: { ...focus, nodes: ['file:main.js'] } }, nodes), undefined);
  assert.equal(agentFocusTarget({ type: 'agent-focus', focus: { ...focus, action: 'highlight' } }, nodes), undefined);
  assert.equal(agentFocusTarget({ type: 'unified', focus }, nodes), undefined);
});

test('groups document claims in inspector order and budgets space for both card badges', () => {
  const { groupDocumentClaims } = require('../media/unified-view.js');
  const entries = ['other', 'agent-rules', 'decision', 'requirement', 'plan/spec', 'decision'].map(docKind => ({ docKind }));
  const groups = groupDocumentClaims(entries);
  assert.deepEqual(groups.map(group => group.label), ['Why', 'Requires', 'Rules', 'Plans', 'Described']);
  assert.deepEqual(groups[0].entries, [entries[2], entries[5]]);
  assert.deepEqual(groupDocumentClaims([]), []);
  const withDocs = measureCard(card({ documentCounts: { total: 15, contradicted: 3 } }), measure);
  assert.deepEqual(withDocs.badges.map(([label]) => label), ['docs 15', '3 contradicted']);
  assert.ok(withDocs.width > measureCard(card(), measure).width);
  assert.deepEqual(measureCard(card({ documentCounts: { total: 1, contradicted: 0 } }), measure).badges.map(([label]) => label), ['docs 1']);
});
