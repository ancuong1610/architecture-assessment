'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const cytoscape = require('cytoscape');
const ELK = require('elkjs');
const UnifiedModel = require('../src/unified-model.cjs');
const { createUnifiedTab } = require('../src/unified-tab.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');
const { measureCard, measuredCardSize, edgeLabels, agentFocusTarget, documentCounts, evidencePayload, boxTitles } =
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
    this.dataset = {};
    this.style = { setProperty() {} };
    this.className = '';
    this.classList = {
      contains: name => this.className.split(' ').includes(name),
      add: name => this.classList.toggle(name, true),
      remove: name => this.classList.toggle(name, false),
      toggle: (name, force) => {
        const classes = new Set(this.className.split(' ').filter(Boolean));
        if (force ?? !classes.has(name)) classes.add(name);
        else classes.delete(name);
        this.className = [...classes].join(' ');
      }
    };
    this.callbacks = new Map();
  }
  get childNodes() { return this.children; }
  get isConnected() { return !!this.parentElement; }
  get lastElementChild() { return this.children.at(-1); }
  get clientWidth() { return 780; }
  get clientHeight() { return 510; }
  getContext() { return { measureText: text => ({ width: measure(text, 'title') }) }; }
  getBoundingClientRect() { return { width: 200, height: 0 }; }
  focus() { this.focused = true; }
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
  removeAttribute(name) { if (name === 'data-layout') delete this.dataset.layout; }
  addEventListener(event, callback) { this.callbacks.set(event, callback); }
  dispatch(event, data = {}) { this.callbacks.get(event)?.({ stopPropagation() {}, ...data }); }
  contains(node) { return this.matches(element => element === node).length > 0; }
  closest(selector) {
    const tags = selector.split(', ');
    for (let node = this; node; node = node.parentElement) if (tags.includes(node.tag)) return node;
  }
  querySelectorAll(selector) {
    if (selector === 'button:not(:disabled)') return this.matches(el => el.tag === 'button' && !el.disabled);
    assert.ok(selector.startsWith('.'), selector);
    return this.matches(el => el.classList.contains(selector.slice(1))).slice(this.classList.contains(selector.slice(1)) ? 1 : 0);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  matches(predicate) {
    return [this, ...this.children.flatMap(child => child instanceof InspectorElement ? child.matches(predicate) : [])]
      .filter(predicate);
  }
  find(tag) {
    return this.matches(element => element.tag === tag);
  }
  get text() { return [this.textContent, ...this.children.map(child => child.text ?? child)].join(' '); }
}

function webview({ t, tourSeen = true, rememberTour, map = false, layoutError, mountError } = {}) {
  const filename = require.resolve('../media/unified-view.js');
  const container = new InspectorElement('main');
  const window = new InspectorElement('window');
  const document = new InspectorElement('document');
  document.createElement = tag => new InspectorElement(tag);
  const messages = [];
  const selections = [];
  const layouts = [];
  const errors = [];
  let cy;
  let layoutRun;
  const palette = { added: '#25754c', modified: '#865b12', deleted: '#a13e47', accent: '#005b9f' };
  const context = {
    document,
    window,
    console: { error: (...args) => errors.push(args) },
    Element: InspectorElement,
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    UnifiedModel: t ? UnifiedModel : { visibleGraph: () => ({ nodes: [], edges: [] }) },
    getComputedStyle: () => ({
      fontFamily: 'sans-serif',
      getPropertyValue: name => name === '--mono' ? 'monospace' : palette[name.slice(10)] ?? '#333333'
    }),
    requestAnimationFrame: callback => setImmediate(callback),
    ELK: class extends ELK {
      layout(graph) {
        layouts.push(graph.layoutOptions['elk.algorithm']);
        layoutRun = layoutError ? Promise.reject(layoutError) : super.layout(structuredClone(graph));
        return layoutRun;
      }
    },
    cytoscape({ container: canvas, ...options }) {
      if (mountError) throw mountError;
      cy = cytoscape({ ...structuredClone(options), headless: true, styleEnabled: true });
      const add = cy.add.bind(cy);
      cy.add = elements => add(structuredClone(elements));
      const layout = cy.layout.bind(cy);
      cy.layout = ({ positions, ...options }) => layout({ ...options, positions: node => structuredClone(positions(node)) });
      // Cytoscape tests the constructor of plain objects, which differ across VM realms.
      const zoom = cy.zoom.bind(cy), panBy = cy.panBy.bind(cy);
      cy.zoom = options => zoom(structuredClone(options));
      cy.panBy = offset => panBy(structuredClone(offset));
      cy.renderer().getEdgeMidpoint = edge => {
        const from = edge.source().position(), to = edge.target().position();
        return { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
      };
      cy.width = () => canvas.clientWidth;
      cy.height = () => canvas.clientHeight;
      t.after(() => cy.destroy());
      return cy;
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  let view;
  if (map) {
    const filename = require.resolve('../media/map.js');
    document.querySelector = selector => selector === '#app' ? container : null;
    Object.assign(context, { acquireVsCodeApi: () => ({ getState: () => ({}), setState() {},
      postMessage: message => messages.push(structuredClone(message)) }),
      createArchitectureView: () => ({ setSnapshot() {}, render() {} }),
      createGitView: () => ({}) });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  } else {
    view = context.createUnifiedView({ send: type => messages.push(type), redraw: () => view.render(container),
      tourSeen, rememberTour, onSelection: ids => selections.push(Array.from(ids)) });
  }
  async function settled(error) {
    await Promise.resolve();
    let run;
    do {
      run = layoutRun;
      await run?.catch(() => {});
      await new Promise(resolve => setImmediate(resolve));
    } while (run !== layoutRun);
    const state = container.querySelector('.unified-state');
    assert.equal(state.hidden, !error, state.textContent);
    if (error) assert.match(state.textContent, error);
  }
  return { view, container, window, document, messages, selections, layouts, errors, settled, get cy() { return cy; } };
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

const box = (id, children = [], parent = null) => ({
  id, title: id, parent, children, canExpand: children.length > 0, files: [], kind: 'component', source: 'codeboarding'
});
const flow = (from, to, status, kind = 'http') => ({
  id: from + to, kind, label: from + ' to ' + to, isStatic: true,
  projections: [{ from, to, rows: [{ file: 'src/api.js', line: 1 }],
    ...(status && { change: { status, reasons: [] } }) }]
});
const modelFor = (nodes, relations = [], flows = []) => ({ nodes, relations, flows, comparison: undefined });
const receiveModel = (view, model) => view.receive({ type: 'unified', model, comparisonId: model.comparison && 1 });
const byText = (container, text) => container.find('button').find(button => button.textContent === text);
const currentCard = (container, id) => container.querySelector('.unified-overlay')
  .querySelectorAll('.unified-card').find(card => card.dataset.node === id);

test('duplicate titles use the original parent only when distinct listed boxes share a title', () => {
  const customer = box('Customer app');
  const staff = box('Staff app');
  const a = { ...box('routes-a', [], customer.id), title: 'Routes' };
  const b = { ...box('routes-b', [], staff.id), title: 'Routes' };
  const nodes = new Map([customer, staff, a, b].map(node => [node.id, node]));
  assert.deepEqual([...boxTitles([a, a, customer], nodes)], [[a.id, 'Routes'], [customer.id, 'Customer app']]);
  assert.deepEqual([...boxTitles([{ ...a, parent: null }, b], nodes)],
    [[a.id, 'Routes · Customer app'], [b.id, 'Routes · Staff app']]);
  assert.equal(nodes.get(a.id).title, 'Routes');
});

test('duplicate titles identify the parent in overview, cards, the inspector breadcrumb and relations', async t => {
  const { view, container, settled } = webview({ t });
  const nodes = [box('Customer app', ['routes-a']), box('Staff app', ['routes-b']), box('Peer'),
    { ...box('routes-a', [], 'Customer app'), title: 'Routes' }, { ...box('routes-b', [], 'Staff app'), title: 'Routes' }];
  receiveModel(view, modelFor(nodes, [], [flow('Peer', 'routes-a'), flow('routes-b', 'Peer')]));
  await settled();
  const panel = container.querySelector('.unified-panel');
  const labels = ['Routes · Customer app', 'Routes · Staff app'];
  for (const label of labels) assert.ok(byText(panel, label));
  currentCard(container, 'Customer app').querySelector('.unified-expand').dispatch('click');
  await settled();
  assert.equal(currentCard(container, 'routes-a').querySelector('.unified-box-title').textContent, 'Routes');
  currentCard(container, 'Staff app').querySelector('.unified-expand').dispatch('click');
  await settled();
  for (const [index, id] of ['routes-a', 'routes-b'].entries()) {
    assert.equal(currentCard(container, id).querySelector('.unified-box-title').textContent, labels[index]);
  }
  currentCard(container, 'routes-a').querySelector('.unified-box-title').dispatch('click');
  assert.ok(byText(panel.querySelector('.unified-panel-breadcrumb'), labels[0]));
  currentCard(container, 'Peer').querySelector('.unified-box-title').dispatch('click');
  const relations = panel.querySelectorAll('.unified-panel-relation-summary').map(summary => summary.textContent);
  for (const label of labels) assert.ok(relations.some(title => title.includes(label)), relations.join('\n'));
});

test('collapsing a selected descendant publishes its frame once and preserves visible picks and edge numbering', async t => {
  const { view, container, selections, settled } = webview({ t });
  receiveModel(view, modelFor([box('Frame', ['Child']), box('Child', [], 'Frame'), box('Other')], [],
    [flow('Child', 'Other')]));
  await settled();
  currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await settled();
  for (const name of ['Frame', 'Other', 'Child']) {
    currentCard(container, name).querySelector('.unified-box-title').dispatch('click', { ctrlKey: true });
  }
  assert.deepEqual(selections.at(-1), ['Frame', 'Other', 'Child']);
  const before = selections.length;
  currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await settled();
  assert.equal(selections.length, before + 1);
  assert.deepEqual(selections.at(-1), ['Other', 'Frame']);
  assert.equal(currentCard(container, 'Child'), undefined);
  assert.match(container.find('aside')[0].text, /1\. Other/);
  assert.equal(container.querySelector('.unified-edge-number').textContent, 1);
});

test('layout ignores selection, edge mode and relation order and updates on endpoint changes', async t => {
  const { view, container, layouts, settled } = webview({ t });
  const nodes = [box('A'), box('B'), box('C')];
  const relations = [flow('A', 'B', undefined, 'calls'), flow('B', 'C', undefined, 'calls')];
  receiveModel(view, modelFor(nodes, relations));
  await settled();
  assert.deepEqual(layouts, ['layered']);
  const menu = container.find('select')[0];
  menu.value = 'all';
  menu.dispatch('change');
  currentCard(container, 'A').querySelector('.unified-box-title').dispatch('click');
  receiveModel(view, modelFor(nodes, [...relations].reverse()));
  await settled();
  assert.deepEqual(layouts, ['layered']);
  receiveModel(view, modelFor(nodes, [relations[0], flow('A', 'C', undefined, 'calls')]));
  await settled();
  assert.deepEqual(layouts, ['layered', 'layered']);
});

test('Changes hover dims unrelated statuses, preserves the active stroke colour and clears on exit and blur', async t => {
  const web = webview({ t });
  const { view, container, window } = web;
  receiveModel(view, { ...modelFor([box('A'), box('B'), box('C')], [],
    [flow('A', 'B', 'added'), flow('B', 'C', 'deleted')]), comparison: { base: 'old', head: 'new' } });
  await web.settled();
  const [added, deleted] = web.cy.edges();
  const addedColor = added.style('line-color');
  const baseWidth = added.numericStyle('width');
  const canvas = container.querySelector('.unified-canvas');
  for (const [target, event] of [[canvas, 'mouseleave'], [window, 'blur']]) {
    added.emit('mouseover');
    assert.ok(deleted.hasClass('unified-dim'));
    assert.equal(added.style('line-color'), addedColor);
    assert.ok(added.numericStyle('width') > baseWidth);
    assert.match(container.querySelector('.unified-edge-label').textContent, /A to B/);
    target.dispatch(event);
    assert.equal(deleted.hasClass('unified-dim'), false);
    assert.equal(added.hasClass('unified-hovered'), false);
    assert.equal(container.querySelector('.unified-edge-label'), undefined);
  }
});

test('call site pagination reaches site 51 and preserves its source side', () => {
  const sites = Array.from({ length: 60 }, (_, i) => ({ file: 'src/api.js', line: i + 1, revisionSide: 'base' }));
  const edge = { id: 'calls', kind: 'calls', label: 'Calls', from: 'cb:api', to: 'cb:domain', sites, siteCount: sites.length };
  const opened = [];
  const panel = inspector({ graph: { edges: [edge] }, edgeSelection: edge.id, openCode: (...args) => opened.push(args) });
  assert.match(panel.text, /Showing 1–50 of 60 call sites/);
  assert.equal(byText(panel, 'Call site · src/api.js:51'), undefined);
  byText(panel, 'Next').dispatch('click');
  assert.match(panel.text, /Showing 51–60 of 60 call sites/);
  assert.equal(byText(panel, 'Next').disabled, true);
  byText(panel, 'Call site · src/api.js:51').dispatch('click');
  assert.deepEqual(opened, [['src/api.js', 51, 'base']]);
  byText(panel, 'Previous').dispatch('click');
  assert.equal(byText(panel, 'Previous').disabled, true);
  assert.ok(byText(panel, 'Call site · src/api.js:1'));
});

test('expanded frames stay dashed for every comparison status', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const statuses = ['added', 'modified', 'deleted', 'regrouped', 'unchanged', 'runtime-unavailable', 'content-unknown'];
  const nodes = statuses.flatMap(status => [
    { ...box(status, [status + '-child']), change: { status, reasons: [] } }, box(status + '-child', [], status)
  ]);
  receiveModel(view, { ...modelFor(nodes), comparison: { base: 'old', head: 'new' } });
  await web.settled();
  for (const status of statuses) currentCard(container, status).querySelector('.unified-expand').dispatch('click');
  await web.settled();
  for (const status of statuses) {
    const frame = web.cy.getElementById(status);
    assert.ok(frame.hasClass('change-' + status));
    assert.equal(frame.style('border-style'), 'dashed');
  }
});

test('the edge mode select supports hold H and Escape and the tour handles a leaf without relations', async t => {
  const { view, container, window, selections, settled } = webview({ t });
  receiveModel(view, modelFor([box('Leaf')]));
  await settled();
  const target = container.find('select')[0];
  target.focus();
  const press = key => window.dispatch('keydown', { key, target });
  const help = container.querySelector('.unified-help');
  press('h');
  assert.equal(help.hidden, false);
  assert.match(help.text, /click \+/);
  window.dispatch('keyup', { key: 'h', target });
  assert.equal(help.hidden, true);
  currentCard(container, 'Leaf').querySelector('.unified-box-title').dispatch('click');
  press('Escape');
  assert.deepEqual(selections.at(-1), []);
  byText(container, 'Take a tour').dispatch('click');
  const tour = container.querySelector('.unified-tour');
  byText(tour, 'Next').dispatch('click');
  assert.match(tour.text, /no visible relations/);
  byText(tour, 'Next').dispatch('click');
  assert.match(tour.text, /Select a box to see its description/);
  byText(tour, 'Next').dispatch('click');
  byText(tour, 'Next').dispatch('click');
  assert.match(tour.text, /no expandable boxes/);
  press('Escape');
  assert.equal(tour.hidden, true);
});

test('an unseen panel waits for the host flag and visibility before starting the automatic tour', async t => {
  let saved = 0;
  const first = webview({ t, tourSeen: null, rememberTour: () => saved++ });
  const model = modelFor([box('Leaf')]);
  receiveModel(first.view, model);
  assert.equal(first.container.querySelector('.unified-tour').hidden, true);
  first.document.visibilityState = 'hidden';
  first.view.receive({ type: 'unified', model, tourSeen: false });
  assert.equal(first.container.querySelector('.unified-tour').hidden, true);
  first.document.visibilityState = 'visible';
  first.document.dispatch('visibilitychange');
  assert.equal(first.container.querySelector('.unified-tour').hidden, false);
  assert.equal(saved, 1);
  await first.settled();
});

test('a fresh map sends ready and suppresses the tour when its first model carries the stored flag', async t => {
  const { window, container, messages, settled } = webview({ t, map: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'unified-view-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.codeboarding'));
  fs.writeFileSync(path.join(root, '.codeboarding', 'analysis.json'), JSON.stringify(analysis));
  const stored = new Map([['architectureAssessment.unifiedTourSeen', true]]);
  const tab = createUnifiedTab({ root, globalState: stored, post: data => window.dispatch('message', { data }), vscode: {
    Uri: { file: fsPath => ({ fsPath }) }, RelativePattern: class {}, workspace: {
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} })
    }
  } });
  t.after(() => tab.dispose());
  assert.deepEqual(messages, [{ type: 'ready' }]);
  await tab.receive({ type: 'unified-ready' });
  await settled();
  const tour = container.querySelector('.unified-tour');
  assert.equal(tour.hidden, true);
  window.dispatch('message', { data: { type: 'snapshot', snapshot: { nodes: [], edges: [] } } });
  assert.equal(tour.hidden, true);
  assert.deepEqual(messages, [{ type: 'ready' }]);
  byText(container, 'Take a tour').dispatch('click');
  assert.equal(tour.hidden, false);
  byText(tour, '×').dispatch('click');
  assert.equal(tour.hidden, true);
});

test('the tour updates its current expansion step without replacing its controls', async t => {
  const web = webview({ t, tourSeen: false });
  const { view, container } = web;
  receiveModel(view, modelFor([box('Frame', ['Child']), box('Child', [], 'Frame')]));
  await web.settled();
  const tour = container.querySelector('.unified-tour');
  assert.equal(tour.hidden, false);
  for (let i = 0; i < 4; i++) byText(tour, 'Next').dispatch('click');
  const done = byText(tour, 'Done');
  assert.match(tour.text, /click \+/);
  currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  assert.match(tour.text, /Use the frame controls to collapse/);
  assert.equal(byText(tour, 'Done'), done);
  assert.equal(container.querySelector('.unified-view').classList.contains('unified-tour-expand'), false);
});

test('expand and collapse preserve zoom and anchor the frame header after ELK reflow', async t => {
  const web = webview({ t });
  const { view, container } = web;
  receiveModel(view, modelFor([box('Frame', ['Child']), box('Other'), box('Child', [], 'Frame')], [],
    [flow('Child', 'Other')]));
  await web.settled();
  web.cy.viewport({ zoom: 0.52, pan: { x: 190, y: 106 } });
  const anchor = () => {
    const { x1, y1 } = web.cy.getElementById('Frame').renderedBoundingBox({ includeLabels: false, includeOverlays: false });
    return [x1, y1];
  };
  const start = anchor();
  for (const present of [true, false]) {
    currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
    await web.settled();
    assert.equal(Boolean(currentCard(container, 'Child')), present);
    assert.equal(web.cy.zoom(), 0.52);
    anchor().forEach((coordinate, i) => assert.ok(Math.abs(coordinate - start[i]) < 0.01));
  }
});

test('expanding fits only the frame when it exceeds the canvas, and collapse preserves that viewport', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const children = ['First', 'Second', 'Third'];
  receiveModel(view, modelFor([box('Frame', children), box('Other'), ...children.map(id => box(id, [], 'Frame'))], [],
    [flow('First', 'Second'), flow('Second', 'Third'), flow('Third', 'Other')]));
  await web.settled();
  const { cy } = web;
  const bounds = () => cy.getElementById('Frame').renderedBoundingBox({ includeLabels: false, includeOverlays: false });
  const toggle = () => currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  cy.viewport({ zoom: 2, pan: { x: 550, y: 350 } });
  toggle();
  await web.settled();
  const { x1, y1, x2, y2, w, h } = bounds();
  const fittedZoom = cy.zoom();
  assert.ok(fittedZoom < 2 && fittedZoom > 11 / 14, `zoom ${fittedZoom}, frame ${JSON.stringify(bounds())}`);
  assert.ok(Math.min(780 - w, 510 - h) < 0.01, 'one frame dimension should fill the canvas');
  assert.ok(x1 >= -0.01 && y1 >= -0.01 && x2 <= 780.01 && y2 <= 510.01, JSON.stringify(bounds()));
  toggle();
  await web.settled();
  assert.equal(cy.zoom(), fittedZoom);
  assert.ok(Math.abs(bounds().x1 - x1) < 0.01 && Math.abs(bounds().y1 - y1) < 0.01);

  cy.viewport({ zoom: 1, pan: { x: 680, y: 460 } });
  toggle();
  await web.settled();
  assert.equal(cy.zoom(), 1);
  assert.ok(bounds().x2 <= 780.01 && bounds().y2 <= 510.01);
});

test('Fit caps title shrinkage and centres the selected box, and scope navigation fits again', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const nodes = Array.from({ length: 12 }, (_, i) => box('Box ' + i));
  nodes.push(box('Scope', ['Child']), box('Child', [], 'Scope'));
  receiveModel(view, modelFor(nodes, [], nodes.slice(0, 12).map((node, i) => flow(node.id, nodes[i + 1].id))));
  await web.settled();
  assert.equal(web.cy.zoom(), 11 / 14);
  const frame = () => currentCard(container, 'Scope');
  frame().querySelector('.unified-box-title').dispatch('click');
  web.cy.zoom(0.5);
  byText(container, 'Fit').dispatch('click');
  assert.equal(web.cy.zoom(), 11 / 14);
  const { x, y } = web.cy.getElementById('Scope').renderedPosition();
  assert.ok(Math.abs(x - 390) < 0.01 && Math.abs(y - 255) < 0.01);
  frame().querySelector('.unified-expand').dispatch('click');
  await web.settled();
  web.cy.zoom(0.5);
  frame().querySelector('.unified-card-tools').find('button')[2].dispatch('click');
  await web.settled();
  assert.ok(web.cy.zoom() > 11 / 14);
  container.querySelector('.unified-breadcrumb').find('button')[0].dispatch('click');
  await web.settled();
  assert.equal(web.cy.zoom(), 11 / 14);
});

test('expansion and Fit keep the header of a tall frame visible at readable zoom', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const children = Array.from({ length: 21 }, (_, i) => box('Child ' + i, [], 'Frame'));
  receiveModel(view, modelFor([box('Frame', children.map(node => node.id)), ...children], [],
    children.slice(1).map((node, i) => flow(children[i].id, node.id))));
  await web.settled();
  currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  const expanded = web.cy.getElementById('Frame').renderedBoundingBox({ includeLabels: false, includeOverlays: false });
  assert.ok(expanded.h > 510 && expanded.w <= 780);
  assert.ok(Math.abs(expanded.x1) < 0.01 && Math.abs(expanded.y1) < 0.01, JSON.stringify(expanded));
  assert.equal(web.cy.zoom(), 11 / 14);
  currentCard(container, 'Frame').querySelector('.unified-box-title').dispatch('click');
  byText(container, 'Fit').dispatch('click');
  const { y1, h } = web.cy.getElementById('Frame').renderedBoundingBox();
  assert.ok(h > 510);
  assert.ok(y1 >= 0 && y1 + 54 * web.cy.zoom() < 510);
  assert.equal(web.cy.zoom(), 11 / 14);
});

test('a failed ELK layout retains the arrangement error', async t => {
  const web = webview({ t, layoutError: new Error('ELK rejected the graph') });
  receiveModel(web.view, modelFor([box('Frame')]));
  await web.settled(/^Could not arrange this graph\./);
  assert.deepEqual(web.layouts, ['layered']);
  assert.equal(web.cy, undefined);
  assert.deepEqual(web.errors, []);
});

test('a mount failure after successful ELK layout reports a draw error and logs the exception', async t => {
  const error = new Error('Cytoscape failed to initialize');
  const web = webview({ t, mountError: error });
  receiveModel(web.view, modelFor([box('Frame')]));
  await web.settled(/^Could not draw the map\. Refresh the map\.$/);
  assert.deepEqual(web.layouts, ['layered']);
  assert.deepEqual(web.errors, [['Could not draw the map.', error]]);
});

test('independent top-level boxes wrap across rows deterministically using ELK', async t => {
  const web = webview({ t });
  const nodes = Array.from({ length: 8 }, (_, index) => box('Box ' + index));
  const position = () => web.cy.nodes().map(node => node.position());
  receiveModel(web.view, modelFor(nodes));
  await web.settled();
  assert.deepEqual(web.layouts, ['layered', 'rectpacking']);
  const initial = position();
  assert.ok(new Set(initial.map(p => p.y)).size > 1);
  assert.ok(new Set(initial.map(p => p.x)).size > 1);
  receiveModel(web.view, modelFor(nodes, [], [flow(nodes[0].id, nodes[1].id)]));
  await web.settled();
  assert.deepEqual(web.layouts, ['layered', 'rectpacking', 'layered']);
  receiveModel(web.view, modelFor(nodes));
  await web.settled();
  assert.deepEqual(position(), initial);
});

test('the inspector links ranked fallback files and shows a base name with the existing status', () => {
  const node = { id: 'cb:api', title: 'API', files: ['src/api.js'], mostCalledFiles: ['src/api.js'], revisionSide: 'head',
    change: { status: 'unchanged', renames: [{ base: 'Previous API', head: 'API' },
      { base: 'Handlers', head: 'Request handlers' }], reasons: [] } };
  const opened = [];
  const panel = inspector({ selected: node.id, nodes: new Map([[node.id, node]]),
    model: { nodes: [node], comparison: { base: 'main', head: 'feature' } }, openCode: (...args) => opened.push(args) });
  assert.match(panel.text, /Unchanged.*Named Previous API in main/);
  assert.match(panel.text, /Analysis component Request handlers was named Handlers in main/);
  assert.match(panel.text, /Most-called files.*Derived from the call graph/);
  byText(panel, 'src/api.js').dispatch('click');
  assert.deepEqual(opened, [['src/api.js', 1, 'head']]);
});
