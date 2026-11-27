'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { measureCard, measuredCardSize, edgeLabels, agentFocusTarget, documentCounts, evidencePayload } =
  require('../media/unified-view.js');

const measure = (text, part) => text.length * ({ title: 8, kind: 6, counts: 7 }[part]);
const card = (overrides = {}) => ({
  title: 'Customer app', kind: 'app', source: 'runtime', canExpand: true,
  expanded: false, files: Array(60), children: Array(4), ...overrides
});

class InspectorElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.classList = { add() {} };
    this.callbacks = new Map();
  }
  get isConnected() { return !!this.parentElement; }
  get lastElementChild() { return this.children.at(-1); }
  getContext() { return {}; }
  append(...children) {
    for (const child of children) {
      if (child instanceof InspectorElement) {
        child.remove();
        child.parentElement = this;
      }
      this.children.push(child);
    }
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = undefined;
  }
  replaceChildren(...children) {
    for (const child of this.children) if (child instanceof InspectorElement) child.parentElement = undefined;
    this.children = [];
    this.append(...children);
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener(event, callback) { this.callbacks.set(event, callback); }
  find(tag) {
    return [this, ...this.children.flatMap(child => child instanceof InspectorElement ? child.find(tag) : [])]
      .filter(element => element.tag === tag);
  }
  get text() { return [this.textContent, ...this.children.map(child => child.text ?? child)].join(' '); }
}

function webview() {
  const filename = require.resolve('../media/unified-view.js');
  const container = new InspectorElement('main');
  const messages = [];
  const context = {
    document: { createElement: tag => new InspectorElement(tag) },
    window: { addEventListener() {} },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    UnifiedModel: { visibleGraph: () => ({ nodes: [], edges: [] }) }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const view = context.createUnifiedView({ send: type => messages.push(type), redraw: () => view.render(container), tourSeen: true });
  return { view, container, messages };
}

test('the local map offers a runtime build in the overview and canvas legend', () => {
  const { view, container, messages } = webview();
  const model = { nodes: [], flows: [] };
  view.receive({ type: 'unified', model });
  const buildButtons = () => container.find('button').filter(button => button.textContent === 'Build architecture map');
  assert.equal(buildButtons().length, 2);
  assert.match(container.find('aside')[0].text, /The running-system layer has not been built for this workspace/);
  for (const button of buildButtons()) button.callbacks.get('click')();
  assert.deepEqual(messages, ['build-system', 'build-system']);
  view.render(container, { building: true });
  const busy = container.find('button').filter(button => button.textContent === 'Building architecture map…');
  assert.equal(busy.length, 2);
  assert.ok(busy.every(button => button.disabled));
  view.receive({ type: 'unified', model, modelFingerprint: 'built' });
  assert.match(container.text, /The running-system layer has no detected runtime boxes/);
  view.receive({ type: 'unified', model, imported: true });
  assert.equal(buildButtons().length, 0);
  assert.doesNotMatch(container.text, /The running-system layer/);
  view.receive({ type: 'unified', model: { nodes: [{ id: 'app', source: 'runtime' }] } });
  assert.equal(buildButtons().length, 0);
});

test('comparison progress survives a same-ID document refresh and safe mode is Git-only', () => {
  const { view, container } = webview();
  const model = { nodes: [], flows: [], comparison: { base: 'base.json', head: 'head.json' } };
  const controls = () => container.find('button').filter(button => ['Compare with…', 'Swap'].includes(button.textContent));
  const compare = { type: 'unified', model, comparisonId: 1, comparisonKind: 'file' };
  view.receive(compare);
  assert.doesNotMatch(container.text, /Branch analyses use safe mode/);
  view.receive({ type: 'unified-compare-status', state: 'running', message: 'Analyzing the committed trees…' });
  assert.equal(controls().length, 2);
  assert.ok(controls().every(button => button.disabled));
  view.receive({ ...compare, intentNote: 'Document checks refreshed.' });
  assert.ok(controls().every(button => button.disabled));
  assert.match(container.text, /Analyzing the committed trees/);
  view.receive({ ...compare, comparisonId: 2, comparisonKind: 'git' });
  assert.match(container.text, /Branch analyses use safe mode/);
  view.receive({ type: 'unified-compare-status', state: 'idle' });
  assert.ok(controls().every(button => !button.disabled));
  assert.doesNotMatch(container.text, /Analyzing the committed trees/);
});

function inspector(overrides) {
  const filename = require.resolve('../media/unified-view.js');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, document: { createElement: tag => new InspectorElement(tag) }
  }, { filename });
  const panel = new InspectorElement('aside');
  const node = { id: 'cb:api', title: 'API', files: ['src/api.js'] };
  module.exports.renderUnifiedInspector(panel, {
    model: { nodes: [node] }, nodes: new Map([[node.id, node]]), graph: { edges: [] }, ...overrides
  });
  return panel;
}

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

test('labels an inferred relation and opens its recorded call sites from the inspector', () => {
  const edge = { id: 'inferred', kind: 'inferred', from: 'cb:api', to: 'cb:domain', label: 'Depends on domain',
    sites: [{ file: 'src/api.js', line: 12, from: { qualifiedName: 'api.main' },
      to: { qualifiedName: 'domain.read', file: 'src/domain.js', line: 6 } }], siteCount: 1 };
  const opened = [];
  const panel = inspector({ graph: { edges: [edge] }, edgeSelection: edge.id,
    openCode: (...location) => opened.push(location) });
  assert.match(panel.text, /Inferred relation/);
  assert.doesNotMatch(panel.text, /no call sites recorded/);
  assert.match(panel.text, /Caller · api\.main/);
  assert.match(panel.text, /Callee · domain\.read/);
  panel.find('button').find(button => button.textContent === 'Call site · src/api.js:12').callbacks.get('click')();
  assert.deepEqual(opened, [['src/api.js', 12, undefined]]);
  assert.equal(edgeLabels(edge, true).full, 'Inferred relation · Depends on domain');
});

test('shows only a provenance note when document claims are withheld', () => {
  const intentNote = 'Document claims are unavailable because this analysis could not be verified against the workspace.';
  for (const selected of [undefined, 'cb:api']) {
    const panel = inspector({ intentNote, selected });
    assert.ok(panel.find('p').some(note => note.textContent === intentNote));
    assert.doesNotMatch(panel.text, /What the documents say|Extract Intent Claims from Docs/);
  }
});

test('renders one quote and location with separate predicate verdicts in the document inspector', () => {
  const doc = 'docs/requirements/backend.md';
  const intent = { byBox: { 'cb:api': [{ claimId: 'folder', doc, lines: [12, 12], docKind: 'requirement',
    quote: 'The backend exposes a data endpoint.', attribution: ['folder', 'file'], status: 'holds',
    verdicts: [
      { predicate: { op: 'exists', args: ['api/'] }, status: 'holds', reason: null },
      { predicate: { op: 'exists', args: ['api/routes.js'] }, status: 'contradicted', reason: 'File check differs' }
    ] }] } };
  const opened = [];
  const panel = inspector({ intent, selected: 'cb:api', openDocument: id => opened.push(id) });
  assert.equal(panel.find('blockquote').length, 1);
  assert.match(panel.text, /Linked by folder, file/);
  assert.match(panel.text, /exists\(api\/\).*holds/);
  assert.match(panel.text, /exists\(api\/routes\.js\).*contradicted.*File check differs/);
  const locations = panel.find('button').filter(button => button.textContent === doc + ':12');
  assert.equal(locations.length, 1);
  locations[0].callbacks.get('click')();
  assert.deepEqual(opened, ['folder']);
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
