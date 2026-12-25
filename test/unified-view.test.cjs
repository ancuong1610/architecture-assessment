'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const cytoscape = require('cytoscape');
const ELK = require('elkjs');
const UnifiedModel = require('../src/unified-model.cjs');
const StructuralModel = require('../src/structural-model.cjs');
const FileAnatomy = require('../src/file-anatomy.cjs');
const { createUnifiedTab } = require('../src/unified-tab.cjs');
const { MODEL_PATH } = require('../src/system-model.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');
const { measureCard, measuredCardSize, cardMarks, edgeLabels, agentFocusTarget, documentCounts, evidencePayload, boxTitles,
  mapGraph, canvasLabel, labelFits, elkRoutes, routeEdges, graphStyle, badgePoint, renderedRoute } =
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
    this.attributes = new Map();
  }
  get childNodes() { return this.children; }
  get textContent() {
    if (!this.children.length) return this.ownText;
    return [this.ownText, ...this.children.map(child => child instanceof InspectorElement ? child.textContent : child)].join('');
  }
  set textContent(value) { this.ownText = value; this.replaceChildren(); }
  get isConnected() { return !!this.parentElement; }
  get nextSibling() {
    if (!this.parentElement) return null;
    const at = this.parentElement.children.indexOf(this);
    return at >= 0 && at + 1 < this.parentElement.children.length ? this.parentElement.children[at + 1] : null;
  }
  get lastElementChild() { return this.children.at(-1); }
  get clientWidth() { return 780; }
  get clientHeight() { return 510; }
  getContext() { return { measureText: text => ({ width: measure(text, 'title') }) }; }
  getBoundingClientRect() { return { width: 200, height: 0 }; }
  focus() { this.focused = true; }
  insertBefore(child, before) {
    if (before !== null && before !== undefined && !this.children.includes(before)) {
      const error = new Error("Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.");
      error.name = 'NotFoundError';
      throw error;
    }
    child.remove?.();
    child.parentElement = this;
    const at = before == null ? -1 : this.children.indexOf(before);
    this.children.splice(at < 0 ? this.children.length : at, 0, child);
  }
  prepend(...children) {
    const rest = this.children.splice(0);
    this.append(...children);
    this.children.push(...rest);
  }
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
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'data-layout') delete this.dataset.layout;
  }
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
  get text() { return [this.ownText, ...this.children.map(child => child.text ?? child)].join(' ').replace(/ {2,}/g, ' '); }
}

function webview({ t, tourSeen = true, rememberTour, map = false, layoutError, mountError, renderError, legendOpen, rememberLegend, healthOn, rememberHealth, width } = {}) {
  const filename = require.resolve('../media/unified-view.js');
  const container = new InspectorElement('main');
  const window = new InspectorElement('window');
  if (width) {
    window.innerWidth = width;
    window.matchMedia = () => ({ matches: width < 760, addEventListener() {} });
  }
  const document = new InspectorElement('document');
  document.createElement = tag => new InspectorElement(tag);
  document.createElementNS = (namespace, tag) => new InspectorElement(tag);
  const messages = [];
  const sent = [];
  const selections = [];
  const layouts = [];
  const errors = [];
  // Timers are manual so the 400 ms view-state debounce can be checked without waiting.
  const timers = new Map();
  let timerId = 0;
  const intervals = new Map();
  let cy;
  let layoutRun;
  const palette = { added: '#25754c', modified: '#865b12', deleted: '#a13e47', accent: '#005b9f' };
  const context = {
    document,
    window,
    console: { error: (...args) => errors.push(args) },
    setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout: id => timers.delete(id),
    setInterval: callback => { intervals.set(++timerId, callback); return timerId; },
    clearInterval: id => intervals.delete(id),
    Element: InspectorElement,
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    UnifiedModel: renderError ? { visibleGraph: () => { throw renderError; } } : (t ? UnifiedModel : { visibleGraph: () => ({ nodes: [], edges: [] }) }),
    StructuralModel,
    FileAnatomy,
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
  const markdown = require.resolve('../media/markdown.js');
  vm.runInContext(fs.readFileSync(markdown, 'utf8'), context, { filename: markdown });
  const layout = require.resolve('../media/map-layout.js');
  vm.runInContext(fs.readFileSync(layout, 'utf8'), context, { filename: layout });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  let view;
  if (map) {
    const filename = require.resolve('../media/map.js');
    document.querySelector = selector => selector === '#app' ? container : null;
    Object.assign(context, { acquireVsCodeApi: () => ({ getState: () => ({}), setState() {},
      postMessage: message => messages.push(structuredClone(message)) }),
      createArchitectureView: () => ({ setSnapshot() {}, render(app) {
        const legacy = document.createElement('button');
        legacy.textContent = 'Build architecture map';
        app.append(legacy);
      } }),
      createGitView: () => ({}) });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  } else {
    view = context.createUnifiedView({ send: (type, data) => { messages.push(type); sent.push({ type, data }); }, redraw: () => view.render(container),
      tourSeen, rememberTour, legendOpen, rememberLegend, healthOn, rememberHealth, onSelection: ids => selections.push(Array.from(ids)) });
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
  const flushTimers = () => { for (const [id, { callback }] of [...timers]) { timers.delete(id); callback(); } };
  return { view, container, window, document, messages, sent, selections, layouts, errors, settled, timers, flushTimers,
    intervals, get cy() { return cy; } };
}

test('the local map offers a runtime build in the overview and canvas legend', () => {
  const { view, container, messages } = webview();
  const model = { nodes: [], flows: [] };
  view.receive({ type: 'unified', model });
  const buildButtons = () => container.find('button').filter(button => ['Add the running system (apps, services, databases)', 'Add the running system view (apps, services, databases)'].includes(button.textContent));
  assert.equal(buildButtons().length, 2);
  assert.match(container.find('aside')[0].text, /The running-system layer is unavailable for this workspace/);
  assert.equal(container.find('div').filter(el => /unified-runtime-notice/.test(el.className ?? '') && !container.find('aside')[0].find('div').includes(el)).length, 0, 'no banner above the map');
  for (const button of buildButtons()) button.callbacks.get('click')();
  assert.deepEqual(messages, ['build-system', 'build-system']);
  view.render(container, { building: true });
  const busy = container.find('button').filter(button => /^Adding the running system/.test(button.textContent));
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
  const controls = () => container.find('button').filter(button => ['Compare with another branch…', 'Swap sides'].includes(button.textContent));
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
    module, document: {
      createElement: tag => new InspectorElement(tag),
      createElementNS: (_ns, tag) => new InspectorElement(tag)
    }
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
    const edge = { kind, label: 'First label / Second label', evidenceCount: 3 };
    assert.deepEqual(edgeLabels(edge, false), { short, full: '' });
    assert.deepEqual(edgeLabels(edge, true), { short, full: `${short} · 3 sites · ${edge.label}` });
  }
  const calls = { kind: 'calls', label: 'calls REST endpoint', siteCount: 1 };
  assert.deepEqual(edgeLabels(calls, false), { short: '', full: '' });
  assert.deepEqual(edgeLabels(calls, true), { short: '', full: 'calls · 1 site · calls REST endpoint' });
  assert.equal(edgeLabels({ kind: 'calls', label: 'calls / renders', siteCount: 3,
    sites: [{ kind: 'call' }, { kind: 'render' }, { kind: 'render' }] }, true).full,
  'calls · 3 sites · 1 call site, 2 renders');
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
  assert.equal(edgeLabels(edge, true).full, 'Inferred relation · 1 site · Depends on domain');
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

test('renders module evidence with source links, head provenance and split claim counts', () => {
  const catalog = { id: 'MOD-API', name: 'API', responsibility: 'Handles requests', doc: 'docs/map.md', line: 9 };
  const readme = { text: 'Package overview.', doc: 'api/README.md', line: 3 };
  const step = { title: 'Look up data', titleLine: 2, label: 'read()', from: 'MOD-API', to: 'MOD-DB',
    status: 'module call recorded', doc: 'docs/uc.puml', line: 8, site: { file: 'src/api.js', line: 27 } };
  const httpStep = { ...step, from: 'MOD-UI', to: 'MOD-API', status: 'module HTTP recorded', line: 9,
    site: { file: 'frontend/app.ts', line: 4, handler: { file: 'backend/routes.py', line: 10, handlerLine: 14 } },
    helperCall: { file: 'backend/routes.py', line: 16 }, moduleCall: { file: 'backend/routes.py', line: 24 } };
  const call = { from: 'MOD-API', to: 'MOD-OTHER', site: { file: 'src/api.js', line: 30 } };
  const docStructure = { byBox: { 'cb:api': { catalog, readme, steps: [step, httpStep], undescribedCalls: [call] } },
    matchedCount: 1, withoutCode: [{ id: 'MOD-ABSENT', name: 'Planned', reference: 'planned', doc: 'docs/map.md', line: 10 }],
    stepCounts: { 'module call recorded': 1 }, undescribedCalls: [call] };
  const opened = [];
  const doc = (...args) => opened.push(args);
  const model = { nodes: [], comparison: { base: 'Before', head: 'After' } };
  const intent = { totals: { holds: 1, 'Path exists': 1 }, unlinkedCount: 0,
    byBox: { 'cb:api': [{ status: 'holds', reason: 'location only; behaviour unchecked' }] } };
  const panel = inspector({ model, selected: 'cb:api', docStructure, intent, openDocStructure: doc, openCode: doc });
  assert.doesNotMatch(panel.text, /From docs: Package overview/);
  assert.match(panel.text, /Described in Intent \(README\)\./);
  for (const text of ['Package overview.', 'Documented as', 'Head documentation · After', 'MOD-API · API · Handles requests',
    'Look up data', 'module call recorded', 'Calls no use case describes', 'Path exists', 'location only; behaviour unchecked']) {
    assert.ok(panel.text.includes(text), text);
  }
  for (const text of ['api/README.md:3', 'docs/map.md:9', 'docs/uc.puml:2', 'docs/uc.puml:8', 'Call site · src/api.js:27',
    'HTTP client · frontend/app.ts:4', 'Handler · backend/routes.py:14',
    'Helper call · backend/routes.py:16', 'Module call · backend/routes.py:24']) {
    panel.find('button').find(button => button.textContent === text).callbacks.get('click')();
  }
  assert.deepEqual(opened, [['api/README.md', 3], ['docs/map.md', 9], ['docs/uc.puml', 2], ['docs/uc.puml', 8],
    ['src/api.js', 27, 'head'], ['frontend/app.ts', 4, 'head'], ['backend/routes.py', 14, 'head'],
    ['backend/routes.py', 16, 'head'], ['backend/routes.py', 24, 'head']]);
  const overview = inspector({ model, docStructure, intent, openDocStructure: doc, openCode: doc });
  for (const text of ['1 matched to boxes', 'Modules without analysed code · 1', 'documented, no matching folder',
    'module call recorded · 1', 'holds 1', 'Path exists 1']) assert.ok(overview.text.includes(text), text);
  assert.ok(measureCard(card({ moduleId: 'MOD-API' }), measure).badges.some(([id]) => id === 'MOD-API'));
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
const relation = (from, to, ...kinds) => ({
  id: 'static-' + from + '-' + to, kind: 'calls', isStatic: true,
  projections: [{ from, to, rows: kinds.map((kind, index) => ({ file: 'src/' + from + '.js', line: index + 1, kind })) }]
});
const modelFor = (nodes, relations = [], flows = []) => ({ nodes, relations, flows, comparison: undefined });
const receiveModel = (view, model) => view.receive({ type: 'unified', model, comparisonId: model.comparison && 1 });
const byText = (container, text) => container.find('button').find(button => button.textContent === text);
const showArrows = (container, which) => byText(container, `Arrows: show ${which}`).dispatch('click');
const arrowsShown = container => ['all', 'focused', 'changes only'].find(which =>
  byText(container, `Arrows: show ${which}`)?.getAttribute('aria-pressed') === 'true');
const byLabel = (container, label) => container.find('button').find(button => button.getAttribute('aria-label') === label);
const currentCard = (container, id) => container.querySelector('.unified-overlay')
  .querySelectorAll('.unified-card').find(card => card.dataset.node === id);

test('merged comparison arrows show mixed with each relation status in the inspector', () => {
  const nodes = [box('A'), box('B')];
  const call = relation('A', 'B', 'call');
  call.projections[0].change = { status: 'added', reasons: [] };
  const http = flow('A', 'B', 'runtime-unavailable');
  const same = { ...relation('A', 'B', 'call'), id: 'same' };
  same.projections[0].change = { status: 'unchanged', reasons: [] };
  const model = { ...modelFor(nodes, [call, same], [http]), comparison: { base: 'old', head: 'new' } };
  const graph = mapGraph(model, {}, UnifiedModel.visibleGraph);
  const [edge] = graph.edges;
  assert.equal(edge.change.status, 'mixed');
  const panel = inspector({ model, nodes: new Map(nodes.map(node => [node.id, node])), graph, edgeSelection: edge.id });
  assert.match(panel.text, /Mixed/);
  assert.match(panel.text, /calls.*Added/);
  assert.match(panel.text, /HTTP.*Runtime unavailable/);
  assert.match(panel.text, /calls.*Unchanged/);
  assert.ok(graphStyle().every(entry => entry.selector !== 'edge.change-mixed' ||
    !Object.hasOwn(entry.style, 'line-color')));
});

test('layout projects stable pairs with no source-site processing', () => {
  const nodes = [box('A'), box('B'), box('C')];
  const members = [relation('C', 'A'), relation('A', 'C'), relation('B', 'A')];
  for (const member of members) Object.defineProperty(member.projections[0], 'rows', {
    get() { assert.fail('Layout read source sites'); }
  });
  const project = (model, options) => {
    assert.equal(options.siteLimit, 0);
    return UnifiedModel.visibleGraph(model, options);
  };
  const layout = relations => mapGraph(modelFor(nodes, relations), { mode: 'all', layout: true }, project).edges;
  const expected = [['B', 'A'], ['A', 'C']].map(([from, to]) =>
    ({ id: JSON.stringify(['pair', ...[from, to].sort()]), from, to }));
  assert.deepEqual(layout(members), expected);
  assert.deepEqual(layout([...members].reverse()), expected);
});

test('inspects Intent, Code and Proof in order and opens HTTP and primary and secondary test evidence', () => {
  const node = { ...box('API'), testFiles: [
    { file: 'tests/smoke.test.ts', line: 3, method: 'import' },
    { file: 'tests/test_api.py', line: 9, method: 'name', primary: true }
  ] };
  const client = box('Client');
  const linked = box('View');
  const nodes = new Map([node, client, linked].map(item => [item.id, item]));
  const http = { id: 'http', kind: 'http', from: client.id, to: node.id, label: 'GET /orders', projections: [
    { from: client.id, to: node.id, rows: [{ file: 'src/client.ts', line: 18, side: 'from',
      handler: { file: 'src/routes.py', line: 25, handlerLine: 26 } },
    { file: 'src/routes.py', line: 25, handlerLine: 26, side: 'to' }, { file: 'src/legacy.py', line: 41, side: 'to' }] }
  ] };
  const edges = [{ id: 'renders', kind: 'calls', number: 1, from: node.id, to: linked.id,
    sites: [{ file: 'src/api.tsx', line: 4, kind: 'render' }], siteCount: 1 }];
  const opened = [];
  const panel = inspector({ model: { ...modelFor([node, client, linked], [], [http]),
    testFiles: { reportCount: 1, reports: [{ file: 'coverage.xml' }] } }, nodes, selected: node.id,
  graph: { edges }, openCode: (...args) => opened.push(args) });
  assert.deepEqual(panel.find('section').map(section => section.children[0].textContent),
    ['Connections', 'Intent · documents', 'Code · source of truth', 'Proof · tests']);
  assert.match(panel.text, /No document describes this box\./);
  assert.ok(byText(panel, 'Extract Intent Claims from Docs'));
  assert.match(panel.text, /Outgoing.*View · renders · 1 site.*Incoming.*Runtime flows.*Incoming.*Client · HTTP · 3 sites · GET \/orders/);
  const details = panel.querySelectorAll('.unified-panel-relation');
  details.forEach(item => item.dispatch('toggle'));
  const proof = panel.find('section').at(-1);
  assert.match(proof.text, /Primary tests.*test_api\.py:9.*name.*Additional tests.*smoke\.test\.ts:3.*import/);
  assert.equal(proof.children[0].title, 'Test files show what is exercised, not that it passes.');
  assert.match(proof.text, /A test report exists at coverage\.xml; results are not read yet\./);
  for (const label of ['Render site · src/api.tsx:4', 'Call site · src/client.ts:18', 'Handler · src/routes.py:26',
    'Route declaration · src/routes.py:25', 'tests/test_api.py:9', 'tests/smoke.test.ts:3']) byText(panel, label).dispatch('click');
  assert.deepEqual(opened, [['src/api.tsx', 4, undefined], ['src/client.ts', 18, undefined], ['src/routes.py', 26, undefined],
    ['src/routes.py', 25, undefined], ['tests/test_api.py', 9, 'head'], ['tests/smoke.test.ts', 3, 'head']]);
  assert.equal(panel.find('button').filter(button => button.textContent === 'Handler · src/routes.py:26').length, 1);
  assert.ok(byText(panel, 'Evidence · src/legacy.py:41'));
  assert.match(inspector({ selected: 'cb:api' }).text, /No test file targets this box\./);
});

test('overview cites its README and previews the first 20 entries in each unattached group', () => {
  const entries = (prefix, extra) => Array.from({ length: 24 }, (_, i) => ({ ...extra, id: `${prefix}${i}`, line: i + 1 }));
  const unattached = entries('test_', { file: 'tests/unowned.test.ts', reason: 'No owner' });
  const modules = entries('MOD-', { doc: 'docs/modules.md', directory: 'src/missing' });
  const claims = entries('claim-', { status: 'holds', quote: 'Unlinked example' });
  const opened = [];
  const panel = inspector({ model: { nodes: [], fromDocs: true, description: 'An example repository.',
    descriptionSource: { file: 'README.md', line: 3 }, testFiles: { attachedCount: 8, unattachedCount: 24, unattached,
      reportCount: 0, unattachedReasons: { 'No owner': 24 } } },
  intent: { totals: { holds: 24 }, unlinkedCount: 24, unlinked: claims, byBox: {} },
  docStructure: { byBox: {}, withoutCode: modules, matchedCount: 0, stepCounts: {} },
  openDocStructure: (...args) => opened.push(args), openCode: (...args) => opened.push(args) });
  const topFolds = panel.children.filter(el => el.tag === 'details').map(el => el.children[0].textContent);
  assert.deepEqual(topFolds.slice(0, 3), ['Running system · 0', 'Documents · 24', 'Proof · 32']);
  assert.match(panel.text, /8 test files attached · 24 not.*24 · No owner.*No test reports were found/);
  const notAttached = panel.querySelectorAll('.unified-panel-fold').find(item => /^Not attached/.test(item.children[0].textContent));
  assert.equal(notAttached.children[0].textContent, 'Not attached · 72');
  const groups = notAttached.find('details').slice(1);
  assert.deepEqual(groups.map(details => details.children[0].textContent),
    ['Unlinked claims · 24', 'Unattached test files · 24', 'Modules without analysed code · 24']);
  for (const group of groups) assert.equal(group.find('li').length, 20);
  byText(panel, 'From docs: README.md:3').dispatch('click');
  byText(panel, 'tests/unowned.test.ts:20').dispatch('click');
  assert.deepEqual(opened, [['README.md', 3], ['tests/unowned.test.ts', 20, 'head']]);
});

test('adds scope and expanded-frame captions, mutes outside code, and draws the I/C/P marks from primary tests only', async t => {
  const { view, container, settled } = webview({ t });
  const outside = { ...box('box:@cb-outside', ['Tool']), title: 'No recorded calls from the running system' };
  const app = { ...box('App', ['Route']), source: 'runtime', kind: 'app', testFiles: [{ primary: true }, {}] };
  const route = { ...box('Route', [], 'App'), testFiles: [{}] };
  view.receive({ type: 'unified', model: modelFor([app, route, outside, box('Tool', [], outside.id)]),
    docStructure: { byBox: { App: { catalog: { id: 'MOD-APP', doc: 'docs.md', line: 2 } } }, stepCounts: {} } });
  await settled();
  const caption = container.querySelector('.unified-caption');
  assert.match(caption.textContent, /^Level 0 · Running system.*HTTP, database and LLM flows with code evidence\.$/);
  assert.match(container.querySelector('.unified-edge-key').text, /Calls.*Renders.*References.*Inferred/);
  const appCard = () => currentCard(container, app.id);
  const outsideCard = currentCard(container, outside.id);
  assert.ok(outsideCard.classList.contains('unified-outside'));
  assert.match(outsideCard.querySelector('.unified-frame-caption').textContent, /Outside the running system · no recorded calls/);
  assert.equal(appCard().querySelector('.unified-module-id').textContent, 'MOD-APP');
  // I/C/P glyphs stay out of cards (they live in the Info panel only).
  assert.equal(appCard().querySelector('.unified-marks'), undefined);
  assert.equal(appCard().querySelector('.unified-mark'), undefined);
  assert.equal(outsideCard.querySelector('.unified-marks'), undefined);
  assert.equal(appCard().querySelector('.unified-test-count'), undefined);
  assert.match(container.querySelector('.unified-mark-key').text, /Intent.*documented.*contradicted.*none.*Code.*analysed.*outside the running system.*Proof.*test file/);
  appCard().querySelector('.unified-expand').dispatch('click');
  await settled();
  assert.match(appCard().querySelector('.unified-frame-caption').textContent,
    /1 code area from static analysis · calls, renders or references/);
  // The caption names what is open in place, so it never describes only level 0 while a frame shows level 1.
  assert.match(container.querySelector('.unified-caption').textContent, /1 box open in place\./);
  assert.doesNotMatch(container.querySelector('.unified-caption').textContent, /level 1 inside/);
  assert.match(container.querySelector('.unified-caption').title, /Open in place: App \(level 1 inside\)\./);
  assert.equal(currentCard(container, route.id).querySelector('.unified-marks'), undefined);
  byText(appCard(), '↗').dispatch('click');
  await settled();
  assert.match(caption.textContent, /Inside App · 1 code area from static analysis; arrows are calls, renders or references between them\./);
});

test('draws calls solid, renders dotted, references thin dashed, and inferred with its own pattern', async t => {
  const web = webview({ t });
  const nodes = ['A', 'B', 'C', 'D', 'E'].map(id => box(id));
  const relations = [['B', 'call'], ['C', 'render'], ['D', 'reference'], ['E', 'inferred']].map(([to, kind]) => ({
    id: to, kind: 'calls', isStatic: kind !== 'inferred', label: kind === 'inferred' ? 'Depends on' : kind + 's',
    projections: [{ from: 'A', to, rows: [{ file: 'src/a.tsx', line: 2, kind }] }]
  }));
  receiveModel(web.view, modelFor(nodes, relations));
  await web.settled();
  const edge = id => web.cy.edges().find(edge => edge.target().id() === id);
  assert.equal(edge('D'), undefined);
  showArrows(web.container, 'all');
  await web.settled();
  assert.deepEqual(['B', 'C', 'D', 'E'].map(id => edge(id).style('line-style')), ['solid', 'dotted', 'dashed', 'dashed']);
  assert.ok(edge('D').numericStyle('width') < edge('B').numericStyle('width'));
  assert.notEqual(edge('D').style('line-dash-pattern'), edge('E').style('line-dash-pattern'));
  edge('D').emit('mousemove');
  assert.equal(web.container.querySelector('.unified-edge-label').textContent, 'A → D · references · 1 site');
});

test('merges every kind and direction, reverses a route when the visible direction changes, and shares its number', async t => {
  const web = webview({ t });
  const model = modelFor([box('A'), box('B')], [relation('A', 'B', 'reference'), relation('B', 'A', 'call', 'render')],
    [flow('B', 'A', undefined, 'db')]);
  receiveModel(web.view, model);
  await web.settled();
  const edge = () => web.cy.edges().first();
  assert.equal(web.cy.edges().length, 1);
  const id = edge().id();
  assert.equal(edge().source().id(), 'B');
  assert.equal(edge().style('source-arrow-shape'), 'none');
  currentCard(web.container, 'A').querySelector('.unified-box-title').dispatch('click');
  assert.equal(web.cy.edges().length, 1);
  assert.equal(edge().id(), id);
  assert.equal(edge().source().id(), 'A');
  assert.equal(edge().style('source-arrow-shape'), 'triangle');
  assert.equal(edge().style('target-arrow-shape'), 'triangle');
  // No edge badges by default; hovering/tapping an edge reveals its badge and label.
  assert.equal(web.container.querySelector('.unified-edge-badge'), undefined);
  assert.equal(web.container.querySelector('.unified-edge-number'), undefined);
  // The stronger direction (three incoming flows against one reference) is listed first.
  const text = '← calls 1, renders 1, DB 1 · → references 1';
  assert.match(web.container.find('aside')[0].text, /Both directions/);
  assert.equal(web.container.querySelector('.unified-edge-label'), undefined);
  const item = web.container.querySelector('.unified-panel-relation-summary');
  assert.equal(item.textContent, '1. B · ' + text);
  item.parentElement.dispatch('toggle');
  for (const snippet of ['Reference · src/A.js:1', 'Call site · src/B.js:1', 'Render site · src/B.js:2', 'Evidence · src/api.js:1']) {
    assert.ok(byText(item.parentElement, snippet), snippet);
  }
  edge().emit('tap');
  assert.equal(web.container.querySelector('.unified-edge-number').textContent, 1);
  const inspector = web.container.find('aside')[0];
  assert.match(inspector.text, /Relation evidence.*From.*A.*To.*B.*Reference.*From.*B.*To.*A/);
});

test('references are local to selected boxes unless enabled, including across levels in Same level', () => {
  const nodes = [box('Parent', ['Child']), box('Child', [], 'Parent'), box('A'), box('B')];
  const model = modelFor(nodes, [relation('Child', 'A', 'reference', 'call'), relation('A', 'B', 'reference'),
    relation('A', 'Parent', 'call', 'reference'), { ...relation('B', 'Parent', 'reference'), isStatic: false }],
  [flow('Parent', 'B')]);
  const graph = options => mapGraph(model, { expanded: ['Parent'], ...options }, UnifiedModel.visibleGraph).edges;
  assert.deepEqual(graph({}).map(edge => edge.directions.map(dir => dir.counts)),
    [[{ calls: 1 }], [{ inferred: 1 }, { http: 1 }]]);
  const selected = graph({ mode: 'same-level', selected: 'Child' });
  const crossing = selected.find(edge => edge.from === 'Child');
  assert.deepEqual(crossing.directions[0].counts, { references: 1 });
  assert.equal(crossing.number, 1);
  assert.ok(!selected.some(edge => edge.from === 'A' && edge.to === 'B'));
  assert.ok(graph({ references: true }).some(edge => edge.from === 'A' && edge.to === 'B'));
  assert.ok(graph({ mode: 'all' }).some(edge => edge.from === 'A' && edge.to === 'B'));
  assert.ok(graph({ mode: 'changes' }).some(edge => edge.runtime));
});

test('budgets each depth by call count, lists weaker neighbours, and keeps every runtime flow', async t => {
  const web = webview({ t });
  const targets = Array.from({ length: 15 }, (_, i) => 'Peer' + String(i).padStart(2, '0'));
  const nodes = [box('Center'), ...targets.map(id => box(id))];
  const relations = targets.map((id, index) => relation('Center', id, ...Array(index + 1).fill('call')));
  // A level draws at most 12 boxes, so the 15 peers sit in two frames opened in place.
  const framed = [box('Center'), box('G1', targets.slice(0, 8)), box('G2', targets.slice(8)),
    ...targets.map((id, index) => box(id, [], index < 8 ? 'G1' : 'G2'))];
  const model = modelFor(framed, relations, [flow('Center', targets[0])]);
  receiveModel(web.view, model);
  await web.settled();
  for (const frame of ['G1', 'G2']) {
    currentCard(web.container, frame).querySelector('.unified-expand').dispatch('click');
    await web.settled();
  }
  // Arrows into the frames cross a level, so show all arrows.
  showArrows(web.container, 'all');
  await web.settled();
  const { cy, container } = web;
  assert.equal(cy.edges().length, 12);
  const lineTo = target => cy.edges().find(line => line.target().id() === target);
  assert.ok(lineTo(targets[0]));
  assert.equal(lineTo(targets[1]), undefined);
  assert.ok(lineTo(targets[14]).numericStyle('width') > lineTo(targets[4]).numericStyle('width'));
  assert.ok(cy.edges().every(line => line.hasClass('unified-hub')));
  lineTo(targets[14]).emit('mousemove');
  assert.ok(!lineTo(targets[14]).hasClass('unified-hub'));
  assert.doesNotMatch(container.querySelector('.unified-caption').textContent, /weaker relations hidden/);
  assert.ok(container.find('button').find(item => /^References/.test(item.getAttribute('aria-label') ?? '')).disabled, 'References is built into Arrows: show all');
  currentCard(container, 'Center').querySelector('.unified-box-title').dispatch('click');
  assert.ok(cy.edges().every(line => !line.hasClass('unified-hub')));
  assert.match(container.find('aside')[0].text, /Weaker relations hidden from the map.*Peer03.*Peer02.*Peer01/);
  const deepNodes = [...nodes, box('Frame', ['X', 'Y']), box('X', [], 'Frame'), box('Y', [], 'Frame')];
  const expanded = mapGraph(modelFor(deepNodes, [...relations, relation('X', 'Y', 'call')],
    targets.map(id => flow('Center', id))), { expanded: ['Frame'] }, UnifiedModel.visibleGraph);
  assert.equal(expanded.edges.filter(edge => edge.level === 0).length, 15);
  assert.equal(expanded.edges.filter(edge => edge.level === 1).length, 1);
});

test('canvas labels stay hidden by default and show only when emphasized on hover', () => {
  const calls = { kind: 'calls', label: 'calls', siteCount: 3 };
  const http = { kind: 'http', evidenceCount: 2 };
  assert.deepEqual(canvasLabel(calls, { levelZero: true }), {});
  assert.deepEqual(canvasLabel({ kind: 'runs' }, { levelZero: true }), {});
  assert.deepEqual(canvasLabel(http), {});
  assert.deepEqual(canvasLabel(http, { levelZero: true }), {});
  assert.deepEqual(canvasLabel(http, { emphasized: true }), { number: undefined, text: 'HTTP · 2 sites' });
  // No badges by default even when numbered; hovering/emphasizing shows number and wording.
  assert.deepEqual(canvasLabel({ ...calls, number: 2 }), {});
  assert.deepEqual(canvasLabel({ ...calls, number: 2 }, { emphasized: true }), { number: 2, text: 'calls · 3 sites' });
  const label = { x1: 20, x2: 45, y1: 40, y2: 54 };
  assert.ok(labelFits(label, [{ x1: 3, x2: 19, y1: 12, y2: 56 }]));
  assert.ok(!labelFits(label, [{ x1: 24, x2: 90, y1: 12, y2: 56 }]));
});

test('translates ELK sections from compound coordinates and draws their exact bends in either direction', () => {
  const source = { x: 110, y: 105 };
  const target = { x: 140, y: 155 };
  const frame = { x: 150, y: 150, width: 100, height: 100 };
  const positions = new Map([['frame', frame]]);
  const sections = [
    { id: 's1', incomingShape: 'a', outgoingSections: ['s2'], startPoint: { x: 10, y: 10 },
      endPoint: { x: 10, y: 30 } },
    { id: 's2', incomingSections: ['s1'], startPoint: { x: 10, y: 30 },
      bendPoints: [{ x: 40, y: 30 }], endPoint: { x: 40, y: 50 } }
  ];
  const route = { from: 'a', points: [{ x: 110, y: 110 }, { x: 110, y: 130 }, { x: 140, y: 130 }, { x: 140, y: 150 }] };
  const routes = elkRoutes({ id: 'root', edges: [
    { id: 'route', sources: ['a'], targets: ['b'], sections, container: 'frame' },
    { id: 'missing', sources: ['a'], targets: ['b'] }
  ] }, positions);
  assert.deepEqual([...routes], [['route', route]]);

  for (const [from, to] of [['a', 'b'], ['b', 'a']]) {
    const cy = cytoscape({ headless: true, styleEnabled: true, style: graphStyle(), layout: { name: 'preset' },
      elements: [
        { data: { id: 'a', width: 10, height: 10, depth: 0 }, position: source },
        { data: { id: 'b', width: 10, height: 10, depth: 0 }, position: target },
        { data: { id: 'route', source: from, target: to, width: 1.25 } }
      ] });
    try {
      routeEdges(cy, routes);
      const edge = cy.edges().first();
      assert.equal(edge.style('curve-style'), 'round-segments');
      assert.equal(String(edge.style('segment-radii')[0]), '8', 'orthogonal bends are rounded');
      const renderer = Object.create(cytoscape('renderer', 'base').prototype);
      Object.assign(renderer, { cy, recalculateEdgeLabelProjections() {}, calculateLabelAngles() {} });
      renderer.registerNodeShapes();
      renderer.registerArrowShapes();
      renderer.findEdgeControlPoints(cy.edges());
      const { segpts, arrowStartX, arrowStartY, arrowEndX, arrowEndY } = edge[0]._private.rscratch;
      const coordinates = [arrowStartX, arrowStartY, ...segpts, arrowEndX, arrowEndY];
      const expected = (from === 'a' ? route.points : route.points.slice().reverse()).flatMap(({ x, y }) => [x, y]);
      coordinates.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < 1e-6));
      routeEdges(cy, new Map());
      assert.equal(edge.style('curve-style'), 'taxi');
    } finally {
      cy.destroy();
    }
  }
});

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

test('duplicate sibling and root titles use the shortest distinguishing folder suffix or box ID', () => {
  const backend = box('Backend');
  const items = [
    { ...box('users', [], backend.id), title: 'Routes', files: ['api/users/routes/a.js', 'api/users/routes/b.js'] },
    { ...box('billing', [], backend.id), title: 'Routes', files: ['api/billing/routes/a.js'] },
    { ...box('public', [], backend.id), title: 'Routes', files: ['api/public/index.js'] },
    { ...box('cb:a'), title: 'Helper', files: ['tools/run.js'] },
    { ...box('cb:b'), title: 'Helper', files: ['tools/read.js'] },
    { ...box('cb:c'), title: 'Worker', files: ['api/jobs/start.js'] },
    { ...box('cb:d'), title: 'Worker', files: ['api/runner/start.js'] }
  ];
  const nodes = new Map([backend, ...items].map(node => [node.id, node]));
  assert.deepEqual([...boxTitles(items, nodes).values()], [
    'Routes · users/routes', 'Routes · billing/routes', 'Routes · public', 'Helper · cb:a', 'Helper · cb:b',
    'Worker · jobs', 'Worker · runner'
  ]);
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
  // Edge badges stay hidden on canvas until hovered.
  assert.equal(container.querySelector('.unified-edge-badge'), undefined);
});

test('layout ignores selection, edge mode and relation order and updates on endpoint changes', async t => {
  const { view, container, layouts, settled } = webview({ t });
  const nodes = [box('A'), box('B'), box('C')];
  const relations = [flow('A', 'B', undefined, 'calls'), flow('B', 'C', undefined, 'calls')];
  receiveModel(view, modelFor(nodes, relations));
  await settled();
  assert.deepEqual(layouts, ['layered']);
  showArrows(container, 'all');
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
    added.emit('mousemove');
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

const hex = value => value.startsWith('#') ? value : '#' + value.match(/\d+/g).slice(0, 3).map(part => Number(part).toString(16).padStart(2, '0')).join('');

test('Meaning map: each box has its own colour and an arrow takes the colour of the box it leaves', async t => {
  const web = webview({ t });
  receiveModel(web.view, modelFor([box('A'), box('B'), box('C')], [], [flow('A', 'B'), flow('B', 'C'), flow('C', 'B')]));
  await web.settled();
  const hueOf = id => currentCard(web.container, id).dataset.hue;
  assert.equal(new Set(['A', 'B', 'C'].map(hueOf)).size, 3);
  const from = id => web.cy.edges().filter(edge => edge.source().id() === id && !edge.hasClass('unified-bidirectional'));
  assert.equal(hex(from('A').first().style('line-color')), hueOf('A'));
  assert.equal(hex(from('A').first().style('target-arrow-color')), hueOf('A'));
  const mutual = web.cy.edges('.unified-bidirectional').first();
  assert.ok(![hueOf('B'), hueOf('C')].includes(hex(mutual.style('line-color'))), 'a mutual arrow belongs to neither box');
});

test('hovering an arrow lights it in its colour and runs dashes towards the arrowhead until the pointer leaves', async t => {
  const web = webview({ t });
  receiveModel(web.view, modelFor([box('A'), box('B')], [], [flow('A', 'B')]));
  await web.settled();
  const edge = web.cy.edges().first();
  const hue = currentCard(web.container, 'A').dataset.hue;
  const restWidth = edge.numericStyle('width');
  edge.emit('mousemove');
  assert.equal(edge.style('line-style'), 'dashed');
  assert.equal(hex(edge.style('line-color')), hue);
  assert.ok(edge.numericStyle('width') > restWidth);
  assert.equal(web.intervals.size, 1);
  const offset = () => edge.numericStyle('line-dash-offset');
  const first = offset();
  web.intervals.values().next().value();
  assert.ok(offset() < first, 'a falling dash offset moves the dashes from the source to the target');
  assert.match(web.container.querySelector('.unified-edge-note').textContent, /not the direction of data/);
  web.cy.emit('mousemove');
  assert.equal(web.intervals.size, 0);
  assert.equal(edge.style('line-style'), 'solid');
  assert.equal(web.container.querySelector('.unified-edge-note'), undefined);
});

test('the Changes comparison keeps its status colours: no box colours, no running dashes', async t => {
  const web = webview({ t });
  receiveModel(web.view, { ...modelFor([box('A'), box('B')], [], [flow('A', 'B', 'added')]), comparison: { base: 'old', head: 'new' } });
  await web.settled();
  assert.equal(currentCard(web.container, 'A').dataset.hue, undefined);
  web.cy.edges().first().emit('mousemove');
  assert.equal(web.intervals.size, 0);
});

test('dark theme: every view defines its dark palette, and high-contrast themes are left alone', () => {
  const read = name => fs.readFileSync(path.join(__dirname, '..', 'media', name), 'utf8');
  for (const [name, view, properties] of [['unified.css', ' .unified-view', ['--unified-bg', '--unified-card', '--ink']],
    ['map.css', '', ['--paper', '--surface', '--ink']], ['git.css', ' .git-view', ['--git-bg', '--git-card', '--git-ink']]]) {
    const selector = `body.vscode-dark:not(.vscode-high-contrast)${view} {`;
    const css = read(name);
    assert.ok(css.includes(selector), `${name} has a dark block`);
    const block = css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
    for (const property of properties) assert.ok(block.includes(property + ':'), `${name} ${property}`);
  }
});

test('pointer movement restores hover on the same edge after leaving or blurring', async t => {
  const web = webview({ t });
  receiveModel(web.view, modelFor([box('A'), box('B')], [], [flow('A', 'B')]));
  await web.settled();
  const edge = web.cy.edges().first();
  const canvas = web.container.querySelector('.unified-canvas');
  edge.emit('mousemove');
  assert.ok(edge.hasClass('unified-hovered'));
  for (const [target, event] of [[canvas, 'mouseleave'], [web.window, 'blur']]) {
    target.dispatch(event);
    assert.equal(edge.hasClass('unified-hovered'), false);
    edge.emit('mousemove');
    assert.equal(edge.hasClass('unified-hovered'), true);
    const label = web.container.querySelector('.unified-edge-label');
    assert.ok(label);
    edge.emit('mousemove');
    assert.equal(web.container.querySelector('.unified-edge-label'), label);
  }
  web.cy.emit('mousemove');
  assert.equal(edge.hasClass('unified-hovered'), false);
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
  const target = byText(container, 'Arrows: show all');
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
  byLabel(container, 'Take a tour').dispatch('click');
  const tour = container.querySelector('.unified-tour');
  byText(tour, 'Next').dispatch('click');
  byText(tour, 'Next').dispatch('click');
  assert.match(tour.text, /no visible arrows/);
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

async function extensionHost(t, { seen = false, analysisOnDisk = true, stubs = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'unified-view-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const analysisFile = path.join(root, '.codeboarding', 'analysis.json');
  function publishAnalysis() {
    fs.mkdirSync(path.dirname(analysisFile), { recursive: true });
    fs.writeFileSync(analysisFile, JSON.stringify(analysis));
  }
  if (analysisOnDisk) publishAnalysis();
  const exportFile = path.join(root, 'export.json');
  fs.writeFileSync(exportFile, JSON.stringify({ ...analysis, description: 'Imported export' }));
  const tourKey = 'architectureAssessment.unifiedTourSeen';
  const stored = new Map([[tourKey, seen]]);
  stored.update = async (key, value) => stored.set(key, value);
  const commands = new Map();
  const panels = [];
  const notices = [];
  const errors = [];
  const disposable = { dispose() {} };
  const host = { panels, notices, errors, analysisFile, root, stored, tourKey, exportFile };
  const vscode = {
    ViewColumn: { Active: 1 },
    ProgressLocation: { Notification: 15 },
    Uri: { file: fsPath => ({ fsPath }), joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
    RelativePattern: class {},
    commands: { registerCommand: (id, run) => commands.set(id, run) },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable,
      onDidSaveTextDocument: () => disposable,
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} })
    },
    window: {
      createWebviewPanel() {
        const panel = {
          sent: [], revealed: 0, reveal() { this.revealed++; },
          webview: {
            asWebviewUri: uri => uri.fsPath,
            onDidReceiveMessage: fn => { panel.receive = fn; },
            postMessage(data) {
              panel.sent.push(data);
              panel.client?.window.dispatch('message', { data });
            }
          },
          onDidDispose: fn => { panel.dispose = fn; }
        };
        panels.push(panel);
        return panel;
      },
      showQuickPick: () => 'Analysis file',
      showOpenDialog: () => [{ fsPath: exportFile, scheme: 'file' }],
      showInformationMessage(message, action) { notices.push([message, action]); return host.informationAction; },
      showWarningMessage: (_message, _options, ...buttons) => buttons[0],
      showErrorMessage: message => errors.push(message),
      withProgress(_options, run) {
        let cancel;
        return run({ report({ message }) { if (message === host.cancelOnProgress) cancel(); } },
          { onCancellationRequested(fn) { cancel = fn; return disposable; } });
      }
    }
  };
  const extension = require.resolve('../src/extension.cjs');
  const load = Module._load;
  Module._load = function (id, ...args) {
    if (id === 'vscode') return vscode;
    const exports = load.call(this, id, ...args);
    if (stubs[id]) return stubs[id](exports);
    if (id !== './engine/index.cjs') return exports;
    return { ...exports, async runNativeEngine(_root, { signal, onProgress }) {
      onProgress('Analyzing source');
      signal.throwIfAborted();
      publishAnalysis();
    } };
  };
  try {
    require(extension).activate({ subscriptions: [], globalState: stored,
      extensionUri: { fsPath: path.resolve(__dirname, '..') }, globalStorageUri: { fsPath: root } });
  } finally {
    Module._load = load;
    delete require.cache[extension];
  }
  t.after(() => panels.forEach(panel => panel.dispose?.()));
  host.open = async client => {
    await commands.get('architectureAssessment.open')();
    const panel = panels.at(-1);
    panel.client = client;
    return panel;
  };
  host.analyze = () => commands.get('architectureAssessment.analyzeCodeBoarding')();
  host.command = id => commands.get(id)();
  return host;
}

test('the missing-analysis state offers one primary action, hides Compare and never names a file', async t => {
  const web = webview({ t, map: true });
  const { window, container, messages } = web;
  window.dispatch('message', { data: { type: 'snapshot', snapshot: { nodes: [], edges: [] } } });
  window.dispatch('message', { data: { type: 'unified-missing', reason: 'This repository has not been analysed yet. Run Analyze Structure.' } });
  assert.match(container.text, /This repository has not been analysed yet\./);
  const primary = container.find('button').filter(button => /primary/.test(button.className));
  assert.deepEqual(primary.map(button => button.textContent), ['Analyze repository']);
  assert.match(container.text, /Runs on this computer without AI\./);
  assert.doesNotMatch(container.text, /sets up the analysis engine/);
  assert.equal(byText(container, 'Compare with another branch…'), undefined);
  assert.equal(byText(container, 'Build architecture map'), undefined, 'no legacy card beside the unified call to action');
  assert.doesNotMatch(container.text, /analysis\.json|Analyze with CodeBoarding engine|Run Analyze Structure/);
  primary[0].dispatch('click');
  assert.deepEqual(messages.at(-1), { type: 'unified-analyze' });
});

const structureSource = container => container.matches(element => element.id === 'structure-source')[0];

test('the level header names where the structure came from', () => {
  const { view, container } = webview();
  view.receive({ type: 'unified', model: { nodes: [], flows: [] }, structureSource: 'Alpha native 0.13.0' });
  assert.equal(structureSource(container).textContent, 'Structure: Alpha native 0.13.0');
  assert.equal(structureSource(container).hidden, false);
  view.receive({ type: 'unified', model: { nodes: [], flows: [] }, structureSource: 'CodeBoarding' });
  assert.equal(structureSource(container).textContent, 'Structure: CodeBoarding');
  view.receive({ type: 'unified', model: { nodes: [], flows: [] } });
  assert.equal(structureSource(container).hidden, true);
});

test('a repository without supported source files says why instead of showing an empty canvas', () => {
  const { view, container } = webview();
  const coverage = { total_files: 5, analyzed: 0, not_analyzed: 5,
    not_analyzed_by_reason: { 'not analysed: Go': 3, 'not analysed: Rust': 2 } };
  view.receive({ type: 'unified', model: { nodes: [], flows: [], coverage }, structureSource: 'Alpha native 0.13.0' });
  assert.equal(container.querySelector('.unified-state').textContent,
    'No supported source files to group (only Go, Rust)');
  assert.equal(container.querySelector('.unified-state').hidden, false);
  view.receive({ type: 'unified', model: { nodes: [], flows: [] } });
  assert.match(container.querySelector('.unified-state').textContent, /The analysis contains no boxes for this scope/);
});

test('Compare appears only once a map exists', () => {
  const { view, container } = webview();
  view.receive({ type: 'unified-missing', reason: 'This repository has not been analysed yet.' });
  view.render(container);
  assert.equal(byText(container, 'Compare with another branch…'), undefined);
  view.receive({ type: 'unified-missing', reason: 'The saved analysis must contain valid JSON. Run Analyze with CodeBoarding engine again.' });
  view.render(container);
  assert.equal(byText(container, 'Compare with another branch…'), undefined);
  assert.doesNotMatch(container.text, /analysis\.json/);
  receiveModel(view, modelFor([box('Leaf')]));
  assert.ok(byText(container, 'Compare with another branch…'));
});

test('the legend is open on the first run and folds away only after the tour', async t => {
  const web = webview({ t, tourSeen: false });
  receiveModel(web.view, modelFor([box('Leaf')]));
  await web.settled();
  const body = web.container.querySelector('.unified-legend-body');
  assert.equal(body.hidden, false);
  const tour = web.container.querySelector('.unified-tour');
  assert.equal(tour.hidden, false);
  assert.equal(body.hidden, false, 'still open while the tour runs');
  byText(tour, '×').dispatch('click');
  assert.equal(body.hidden, true, 'folded once the tour is over');
});

test('a fresh map routes its ready message through the extension and uses the stored tour flag', async t => {
  const web = webview({ t, map: true });
  const { window, container, messages, settled } = web;
  const host = await extensionHost(t, { seen: true });
  const panel = await host.open(web);
  assert.deepEqual(messages, [{ type: 'ready' }]);
  for (const message of [...messages]) await panel.receive(message);
  assert.equal(panel.sent.find(message => message.type === 'unified')?.tourSeen, true);
  await settled();
  const tour = container.querySelector('.unified-tour');
  assert.equal(tour.hidden, true);
  window.dispatch('message', { data: { type: 'snapshot', snapshot: { nodes: [], edges: [] } } });
  assert.equal(tour.hidden, true);
  assert.deepEqual(messages, [{ type: 'ready' }]);
  byLabel(container, 'Take a tour').dispatch('click');
  assert.equal(tour.hidden, false);
  byText(tour, '×').dispatch('click');
  assert.equal(tour.hidden, true);
});

test('Project tree rows open their map box with Architecture ›, on the repository level, not inside the old scope', async t => {
  const web = webview({ t, map: true });
  const { window, container, settled } = web;
  const backend = { ...box('box:@runtime/backend'), title: 'Backend service', source: 'runtime', kind: 'service' };
  const frame = box('Frame', ['Inner']);
  const model = modelFor([backend, frame, box('Inner', [], 'Frame'), box('Loose')]);
  const component = (id, title, extra) => ({ id, kind: 'component', label: title, parent: null,
    overview: { title, summary: 'Summary.', source: { file: 'README.md', line: 1 } }, ...extra });
  const send = data => window.dispatch('message', { data });
  send({ type: 'unified', model, analysisFingerprint: 'a', modelFingerprint: 'm',
    docStructure: { byBox: { 'box:@runtime/backend': { catalog: { id: 'MOD-B', name: 'CCT Backend', doc: 'd.md', line: 1 } } }, stepCounts: {} } });
  await settled();
  send({ type: 'snapshot', snapshot: { project: 'p', fingerprint: 'fp', nodes: [], edges: [] } });
  // Open a scope first: this is what the old Explore wrongly kept.
  currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await settled();
  currentCard(container, 'Frame').querySelector('.unified-card-tools').find('button')[2].dispatch('click');
  await settled();
  assert.match(container.querySelector('.unified-caption').textContent, /Inside Frame/, 'a scope is open before Explore');
  byText(container, 'Project').dispatch('click');
  const row = { path: 'backend', name: 'backend', chain: null, files: 3, sample: [], children: [], test: false, open: true, depth: 0,
    app: true, boxId: 'box:@runtime/backend', boxKind: 'service' };
  send({ type: 'project-tree', fingerprint: 'fp', rows: [row], rootFiles: { names: [], count: 0 }, dotFolders: null,
    sentences: { backend: { text: 'Serves the API', sources: [], from: 'model' } }, status: { state: 'no-engine', undescribed: 0 } });
  assert.doesNotMatch(container.text, /Component responsibilities/);
  byText(container, 'Architecture ›').dispatch('click');
  await settled();
  assert.ok(currentCard(container, 'box:@runtime/backend'), 'the repository level shows the box');
  assert.doesNotMatch(container.querySelector('.unified-caption').textContent, /Inside/);
  assert.equal(container.find('aside')[0].querySelector('.unified-panel-heading').textContent, 'Backend service');
});

test('a hidden map skips the automatic tour after another panel records it', async t => {
  const host = await extensionHost(t);
  const hidden = webview({ t, map: true });
  const visible = webview({ t, map: true });
  hidden.document.visibilityState = 'hidden';
  const background = await host.open(hidden);
  const foreground = await host.open(visible);
  await background.receive(hidden.messages[0]);
  await foreground.receive(visible.messages[0]);
  await foreground.receive(visible.messages.find(message => message.type === 'unified-tour-seen'));
  await hidden.settled();
  await visible.settled();
  assert.equal(host.stored.get(host.tourKey), true);
  const tour = hidden.container.querySelector('.unified-tour');
  assert.equal(tour.hidden, true);
  hidden.document.visibilityState = 'visible';
  hidden.document.dispatch('visibilitychange');
  assert.equal(tour.hidden, true);
  assert.deepEqual(hidden.messages, [{ type: 'ready' }]);
});

test('a corrupt stored model is shown as an unavailable running-system layer', async t => {
  const host = await extensionHost(t, { seen: true });
  const modelFile = path.join(host.root, MODEL_PATH);
  fs.mkdirSync(path.dirname(modelFile));
  fs.writeFileSync(modelFile, 'corrupt model');
  const web = webview({ t, map: true });
  const panel = await host.open(web);
  await panel.receive(web.messages[0]);
  await web.settled();
  assert.equal(web.container.querySelector('.unified-runtime-notice'), undefined, 'no banner above the map');
  assert.ok(!web.container.querySelector('.unified-more-menu').hidden);
  assert.ok(byText(web.container, 'Add the running system view (apps, services, databases)'), 'the action lives in the More menu');
  assert.equal(fs.readFileSync(modelFile, 'utf8'), 'corrupt model');
});

test('analysis completion prefers a local panel and offers Open map when only imports and comparisons remain', async t => {
  const host = await extensionHost(t);
  const local = await host.open();
  await local.receive({ type: 'ready' });
  const imported = await host.open();
  await imported.receive({ type: 'ready' });
  await imported.receive({ type: 'import' });
  assert.equal(imported.sent.findLast(message => message.type === 'unified').imported, true);
  const compared = await host.open();
  await compared.receive({ type: 'ready' });
  await compared.receive({ type: 'unified-compare' });
  assert.equal(compared.sent.findLast(message => message.type === 'unified').comparisonKind, 'file');
  const lastComparison = compared.sent.findLast(message => message.type === 'unified');
  const lastImport = imported.sent.findLast(message => message.type === 'unified');
  compared.active = true;
  await host.analyze();
  assert.equal(local.revealed, 1);
  assert.equal(local.sent.findLast(message => message.type === 'unified').reveal, true);
  assert.equal(compared.revealed, 0);
  assert.equal(compared.sent.findLast(message => message.type === 'unified'), lastComparison);
  assert.equal(imported.sent.findLast(message => message.type === 'unified'), lastImport);
  assert.deepEqual(host.notices, []);
  local.dispose();
  imported.active = true;
  compared.active = false;
  host.informationAction = 'Open map';
  await host.analyze();
  assert.deepEqual(host.notices, [['Structure analysis complete.', 'Open map']]);
  assert.equal(imported.revealed, 0);
  const fresh = host.panels.at(-1);
  assert.notEqual(fresh, compared);
  await fresh.receive({ type: 'ready' });
  assert.equal(fresh.sent.findLast(message => message.type === 'unified').model.description, analysis.description);
  assert.deepEqual(host.errors, []);
});

test('canceling the runtime build after publication still completes analysis', async t => {
  const host = await extensionHost(t, { analysisOnDisk: false });
  host.cancelOnProgress = 'Analyzing source';
  await host.analyze();
  assert.equal(fs.existsSync(host.analysisFile), false);
  assert.deepEqual(host.notices, []);
  host.cancelOnProgress = 'Building the running-system layer';
  await host.analyze();
  assert.equal(JSON.parse(fs.readFileSync(host.analysisFile, 'utf8')).description, analysis.description);
  assert.equal(fs.existsSync(path.join(host.root, MODEL_PATH)), false);
  assert.deepEqual(host.notices, [['Structure analysis complete.', 'Open map']]);
  assert.deepEqual(host.errors, []);
});

test('the tour updates its current expansion step without replacing its controls', async t => {
  const web = webview({ t, tourSeen: false });
  const { view, container } = web;
  receiveModel(view, modelFor([box('Frame', ['Child']), box('Child', [], 'Frame')]));
  await web.settled();
  const tour = container.querySelector('.unified-tour');
  assert.equal(tour.hidden, false);
  for (let i = 0; i < 3; i++) byText(tour, 'Next').dispatch('click');
  const next = byText(tour, 'Next');
  assert.match(tour.text, /Drill down.*Click \+/);
  currentCard(container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  assert.match(tour.text, /Use the frame controls to collapse/);
  assert.equal(byText(tour, 'Next'), next);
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
  // At most 12 boxes per level: long titles make the map too large to read at once.
  const nodes = Array.from({ length: 11 }, (_, i) => ({ ...box('Box ' + i), title: `Box ${i} ` + 'wide '.repeat(30) }));
  nodes.push(box('Scope', ['Child']), box('Child', [], 'Scope'));
  receiveModel(view, modelFor(nodes, [], nodes.slice(0, 11).map((node, i) => flow(node.id, nodes[i + 1].id))));
  await web.settled();
  assert.equal(web.cy.zoom(), 11 / 14);
  const frame = () => currentCard(container, 'Scope');
  frame().querySelector('.unified-box-title').dispatch('click');
  web.cy.zoom(0.5);
  byLabel(container, 'Fit').dispatch('click');
  assert.ok(Math.abs(web.cy.zoom() - 11 / 14 * 0.75) < 1e-9, 'the whole map is too large, so Fit stops at three quarters of the readable zoom');
  assert.equal(container.querySelector('.unified-status-line').hidden, false);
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

test('implicit scope exits fit the repository map again', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const model = modelFor([box('Scope', ['Child']), box('Child', [], 'Scope'), box('Other')], [],
    [flow('Child', 'Other')]);
  receiveModel(view, model);
  await web.settled();
  const inView = id => {
    const { x, y } = web.cy.getElementById(id).renderedPosition();
    assert.ok(x > 0 && x < 780 && y > 0 && y < 510, JSON.stringify({ x, y }));
  };
  const enterScope = async () => {
    if (!currentCard(container, 'Child')) {
      currentCard(container, 'Scope').querySelector('.unified-expand').dispatch('click');
      await web.settled();
    }
    currentCard(container, 'Scope').querySelector('.unified-card-tools').find('button')[2].dispatch('click');
    await web.settled();
    assert.equal(web.cy.getElementById('Other').empty(), true);
  };
  await t.test('selecting a component in the overview', async () => {
    await enterScope();
    web.cy.viewport({ zoom: 3, pan: { x: 1100, y: 200 } });
    // The scope overview no longer lists the repository's components, so an agent focus is the outside selection.
    view.receive({ type: 'agent-focus', focus: { action: 'focus', nodes: ['Other'] } });
    await web.settled();
    inView('Other');
  });
  await t.test('refreshing after the scope disappears', async () => {
    await enterScope();
    web.cy.viewport({ zoom: 3, pan: { x: 1100, y: 200 } });
    receiveModel(view, modelFor([box('Other')]));
    await web.settled();
    inView('Other');
  });
});

test('starting, swapping and stopping a comparison fit the map again', async t => {
  const web = webview({ t });
  const model = modelFor([box('A'), box('B')], [], [flow('A', 'B')]);
  const comparison = { ...model, comparison: { base: 'old', head: 'new' } };
  receiveModel(web.view, model);
  await web.settled();
  for (const [name, next, comparisonId] of [
    ['start', comparison, 1], ['swap', { ...comparison, comparison: { base: 'new', head: 'old' } }, 2],
    ['stop', model, undefined]
  ]) {
    await t.test(name, async () => {
      web.cy.viewport({ zoom: 2, pan: { x: -1600, y: -540 } });
      web.view.receive({ type: 'unified', model: next, comparisonId });
      await web.settled();
      const { x1, x2, y1, y2 } = web.cy.nodes().renderedBoundingBox();
      assert.ok(x1 >= 0 && x2 <= 780 && y1 >= 0 && y2 <= 510, JSON.stringify({ x1, x2, y1, y2 }));
    });
  }
  web.view.receive({ type: 'unified', model: comparison, comparisonId: 3 });
  await web.settled();
  const pan = { x: -120, y: 80 };
  web.cy.viewport({ zoom: 1.2, pan });
  web.view.receive({ type: 'unified', model: comparison, comparisonId: 3, intentNote: 'Checked again.' });
  await web.settled();
  assert.equal(web.cy.zoom(), 1.2);
  assert.deepEqual(web.cy.pan(), pan);
});

test('expansion and Fit keep the header of a tall frame visible at readable zoom', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const children = Array.from({ length: 40 }, (_, i) => box('Child ' + i, [], 'Frame'));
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
  currentCard(container, 'Frame').querySelector('.unified-card-tools').find('button')[1].dispatch('click');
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
  assert.match(panel.find('h4').find(item => item.textContent === 'Most-called files').title, /Derived from the call graph/);
  byText(panel, 'src/api.js').dispatch('click');
  assert.deepEqual(opened, [['src/api.js', 1, 'head']]);
});

test('card marks encode intent, code and proof by shape state and spell them out', () => {
  assert.deepEqual(cardMarks({ files: ['a.py'], testFiles: [{ primary: true }, { primary: true }, {}],
    documentCounts: { total: 3, contradicted: 2 } }),
  { marks: [['intent', 'contradicted'], ['code', 'analysed'], ['proof', 'tested']],
    label: 'Intent: 2 document claims contradicted · Code: 1 file · Proof: 2 test files' });
  assert.equal(cardMarks({ files: [], documented: true }).label, 'Intent: documented · Code: no analysed files · Proof: no test file');
  // A collapsed service whose parts are tested must not look untested.
  assert.equal(cardMarks({ files: ['a.py'], subtreeTests: 30 }).label,
    'Intent: no document · Code: 1 file · Proof: 30 test files in its parts');
  assert.deepEqual(cardMarks({ files: ['a.py'], subtreeTests: 30 }).marks.at(-1), ['proof', 'tested']);
  assert.deepEqual(cardMarks({ files: ['a'], outsideRunning: true, moduleId: 'MOD-A' }).marks,
    [['intent', 'documented'], ['code', 'outside'], ['proof', 'none']]);
  assert.deepEqual(cardMarks({ files: ['a'], testFiles: [{}] }).marks.map(([, state]) => state), ['none', 'analysed', 'none']);
  const wide = measureCard(card(), measure);
  assert.ok(wide.width >= 200 && wide.strip.marks.length === 3);
});

const explainResult = (key, extra = {}) => ({ type: 'unified-explain', key, engine: 'claude', dropped: 0,
  fingerprint: { analysisFingerprint: 'a', modelFingerprint: 'm' },
  level: { id: 'root', title: 'Running system', depth: 0, caption: '' },
  facts: [{ id: 'f1', kind: 'box', text: 'App is a runtime app with 1 file.', refs: ['App'], cite: { file: 'src/app.py', line: 1 } },
    { id: 'f2', kind: 'intent', text: 'README of App: Entry.', refs: ['App'], cite: { file: 'README.md', line: 3, doc: true } }],
  sentences: [{ text: 'The app is the entry point.', refs: ['f1', 'f2'], ai: true }],
  gaps: [{ text: 'Nothing shows it works.', refs: ['f1'], ai: true }], ...extra });

test('explain this level never runs on its own, asks via the caption button and shows a cited, secondary AI summary', async t => {
  const { view, container, sent, settled } = webview({ t });
  const app = { ...box('App'), source: 'runtime', kind: 'app' };
  view.receive({ type: 'unified', model: modelFor([app]), analysisFingerprint: 'a', modelFingerprint: 'm' });
  await settled();
  assert.deepEqual(sent, []);
  const run = () => container.querySelector('.unified-explain-bar').find('button').find(item => item.textContent === 'Explain this');
  assert.ok(run());
  run().dispatch('click');
  assert.deepEqual(sent.map(item => item.type), ['unified-explain']);
  assert.equal(JSON.stringify(sent[0].data), JSON.stringify({ expanded: [],
    fingerprint: { analysisFingerprint: 'a', modelFingerprint: 'm' } }));
  assert.ok(run().disabled);
  assert.match(container.querySelector('.unified-explain-bar').text, /Waiting for your confirmation/);
  view.receive({ type: 'unified-explain-status', state: 'waiting-agent', agent: 'Claude Code', startedAt: Date.now() - 12000,
    key: JSON.stringify([null, null, []]) });
  assert.match(container.querySelector('.unified-explain-bar').text, /Waiting for Claude Code… 0:1[23]/);
  assert.match(container.querySelector('.unified-explain-bar').text, /send the request in its chat/i);
  assert.ok(run().disabled);
  view.receive({ type: 'unified-explain-status', state: 'running-cli', agent: 'Claude CLI', startedAt: Date.now() - 65000,
    key: JSON.stringify([null, null, []]) });
  assert.match(container.querySelector('.unified-explain-bar').text, /Claude CLI is writing the summary in the background \(usually 10–30 s\)… 1:0[56]/);
  byText(container.querySelector('.unified-explain-bar'), 'Cancel').dispatch('click');
  assert.equal(sent.at(-1).type, 'unified-explain-cancel');
  view.receive(explainResult(JSON.stringify([null, null, []]), { dropped: 2 }));
  const panel = container.find('aside')[0];
  const titles = panel.find('section').map(section => section.children[0].textContent);
  assert.equal(titles[0], 'AI summary · claude · from 2 facts');
  const summary = panel.find('section')[0];
  assert.match(summary.text, /The app is the entry point\..*Not established by these facts.*Nothing shows it works\./);
  assert.match(summary.text, /2 unsupported statements were removed\./);
  view.receive(explainResult(JSON.stringify([null, null, []]), { via: 'agent', engine: 'Claude Code',
    eli5: [{ text: 'One app is where people start.', refs: ['f1'], ai: true }] }));
  const agentSummary = container.find('aside')[0].find('section')[0];
  assert.equal(agentSummary.children[0].textContent, 'AI summary · Claude Code · from 2 facts');
  const short = agentSummary.querySelector('.unified-explain-eli5');
  assert.match(short.text, /^\s*One app is where people start\./);
  assert.doesNotMatch(short.text, /In short/);
  assert.ok(agentSummary.text.indexOf('One app is where people start') < agentSummary.text.indexOf('The app is the entry point'));
  view.receive({ type: 'unified-explain-status', state: 'timeout', agent: 'Codex', key: JSON.stringify([null, null, []]) });
  assert.match(container.querySelector('.unified-explain-bar').text, /Codex did not answer in time/);
  assert.equal(run().disabled, false);
  const viaCli = container.querySelector('.unified-explain-bar').find('button').find(item => item.textContent === 'Run with the CLI instead');
  assert.ok(viaCli);
  viaCli.dispatch('click');
  assert.equal(sent.at(-1).type, 'unified-explain');
  assert.equal(sent.at(-1).data.cli, true);
  view.receive(explainResult(JSON.stringify([null, null, []]), { dropped: 2 }));
  assert.match(summary.text, /Generated from the facts above; verify before acting\./);
  const refs = summary.querySelectorAll('.unified-explain-ref');
  assert.deepEqual(refs.map(ref => ref.textContent), ['1', '2', '1']);
  assert.equal(summary.querySelector('.unified-explain-fact').hidden, true);
  refs[0].dispatch('click');
  assert.match(summary.querySelector('.unified-explain-fact').text, /Fact 1 · App is a runtime app with 1 file\./);
  assert.ok(byText(summary, 'src/app.py:1'));
  assert.ok(currentCard(container, app.id).classList.contains('unified-explain-hit'));
  view.receive({ type: 'unified', model: modelFor([app]), analysisFingerprint: 'a', modelFingerprint: 'changed' });
  assert.match(container.find('aside')[0].text, /The map changed after this summary was written/);
});

test('a box gets its own explain button and its summary follows the Proof section; cited documents open as documents', async t => {
  const { view, container, sent, settled } = webview({ t });
  const app = { ...box('App'), source: 'runtime', kind: 'app' };
  view.receive({ type: 'unified', model: modelFor([app]), analysisFingerprint: 'a', modelFingerprint: 'm' });
  await settled();
  currentCard(container, app.id).querySelector('.unified-box-title').dispatch('click');
  await settled();
  const key = JSON.stringify(['App', null, []]);
  view.receive(explainResult(key));
  const panel = container.find('aside')[0];
  assert.deepEqual(panel.find('section').map(section => section.children[0].textContent).slice(-2),
    ['Proof · tests', 'AI summary · claude · from 2 facts']);
  const header = panel.querySelector('.unified-explain-bar');
  // Once the summary is shown the button is gone; the answer replaces it.
  assert.equal(byText(header, 'Explain this box'), undefined);
  assert.equal(panel.querySelector('.unified-explain-ref').textContent, '1');
  // The level summary stays under its own key and is not shown for the selected box.
  assert.equal(container.find('aside')[0].find('section').filter(section => /^AI summary/.test(section.children[0].textContent)).length, 1);
});

test('AI role names show on the card and in the inspector while the level explanation is current, and never replace the title', async t => {
  const { view, container, settled } = webview({ t });
  const app = { ...box('App'), source: 'runtime', kind: 'app', title: 'Customer app' };
  const other = box('Other');
  const model = modelFor([app, other]);
  view.receive({ type: 'unified', model, analysisFingerprint: 'a', modelFingerprint: 'm' });
  await settled();
  const levelKey = JSON.stringify([null, null, []]);
  assert.equal(currentCard(container, 'App').querySelector('.unified-role'), undefined);
  view.receive(explainResult(levelKey, { names: [{ box: 'App', label: 'Booking front end', refs: ['f1'] },
    { box: 'Other', label: 'x'.repeat(41), refs: ['f1'] }] }));
  await settled();
  const role = currentCard(container, 'App').querySelector('.unified-role');
  assert.equal(role.textContent, 'AI · Booking front end');
  assert.equal(currentCard(container, 'Other').querySelector('.unified-role'), undefined, 'an over-long label is ignored');
  assert.equal(currentCard(container, 'App').querySelector('.unified-box-title').textContent, 'Customer app');
  // Selecting the box keeps the label on the card and adds it under the inspector heading.
  currentCard(container, 'App').querySelector('.unified-box-title').dispatch('click');
  await settled();
  const panel = container.find('aside')[0];
  assert.equal(panel.querySelector('.unified-role').textContent, 'AI · Booking front end');
  assert.equal(panel.querySelector('.unified-panel-heading').textContent, 'Customer app');
  assert.equal(currentCard(container, 'App').querySelector('.unified-role').textContent, 'AI · Booking front end');
  // A changed model makes the explanation stale; the label goes with it.
  view.receive({ type: 'unified', model, analysisFingerprint: 'a', modelFingerprint: 'changed' });
  await settled();
  assert.equal(currentCard(container, 'App').querySelector('.unified-role'), undefined);
  assert.equal(container.find('aside')[0].querySelector('.unified-role'), undefined);
  // The same labels are not shown while comparing.
  view.receive({ type: 'unified', model, analysisFingerprint: 'a', modelFingerprint: 'm' });
  await settled();
  assert.ok(currentCard(container, 'App').querySelector('.unified-role'), 'a matching fingerprint shows it again');
  view.receive({ type: 'unified', model: { ...model, comparison: { base: 'x', head: 'y' } }, comparisonId: 1 });
  await settled();
  assert.equal(currentCard(container, 'App').querySelector('.unified-role'), undefined);
});

test('a card reserves a line and the width for its AI role label', () => {
  const plain = measureCard(card({ title: 'App' }), measure);
  const named = measureCard(card({ title: 'App', role: 'Booking front end' }), measure);
  assert.equal(named.role, 'AI · Booking front end');
  assert.equal(named.height - plain.height, 16);
  assert.ok(named.width >= measure('AI · Booking front end', 'counts') + 13 + 10 + 4);
  assert.equal(plain.role, '');
});

test('comparisons disable the explain button and hide stored summaries', async t => {
  const { view, container, settled } = webview({ t });
  const nodes = [box('A'), box('B')];
  view.receive({ type: 'unified', model: modelFor(nodes), analysisFingerprint: 'a', modelFingerprint: 'm' });
  await settled();
  view.receive(explainResult(JSON.stringify([null, null, []])));
  assert.match(container.find('aside')[0].text, /AI summary/);
  view.receive({ type: 'unified', model: { ...modelFor(nodes), comparison: { base: 'x', head: 'y' } }, comparisonId: 1 });
  await settled();
  const run = container.querySelector('.unified-explain-bar').find('button')[0];
  assert.ok(run.disabled);
  assert.match(run.title, /current local map only/);
  assert.doesNotMatch(container.find('aside')[0].text, /AI summary/);
});

function boxPanel(node, extra = {}) {
  const nodes = new Map([[node.id, node], ...(extra.others ?? []).map(other => [other.id, other])]);
  return inspector({ model: { nodes: [...nodes.values()], flows: [] }, nodes, selected: node.id,
    graph: { nodes: [...nodes.values()], edges: [] }, ...extra.options });
}
const rows = panel => panel.querySelectorAll('.unified-summary-row').map(row => row.text.replace(/\s+/g, ' ').trim());

test('the inspector opens every box with one Intent, Code and Proof line each that jump to their sections', () => {
  const plain = { id: 'cb:plain', title: 'Plain', files: ['a.js', 'b.js'], methods: ['m'], children: ['cb:kid'] };
  const kid = { id: 'cb:kid', parent: 'cb:plain', title: 'Kid', files: ['k.js'],
    testFiles: [{ primary: true, file: 'test/k.test.js', line: 3, method: 'k' }] };
  const bare = boxPanel(plain, { others: [kid] });
  assert.deepEqual(rows(bare), ['Intent No document describes this box.',
    'Code 2 files · 1 method · 1 box inside · 0 arrows at this level',
    'Proof 1 primary test file in its parts']);
  const glyphs = bare.querySelectorAll('.unified-summary-row').map(row => row.querySelector('.unified-mark').className);
  assert.deepEqual(glyphs, ['unified-mark unified-mark-intent is-none', 'unified-mark unified-mark-code is-analysed',
    'unified-mark unified-mark-proof is-tested']);
  const tested = { id: 'cb:t', title: 'T', files: ['t.js'], methods: [], testFiles: [{ primary: true, file: 't.test.js', line: 1, method: 'x' }],
    supportFiles: ['test/setup.js', 'test/helpers.js'] };
  const documented = boxPanel(tested, { options: {
    docStructure: { byBox: { 'cb:t': { catalog: { id: 'MOD-T', name: 'T', doc: 'd.md', line: 1 }, readme: { text: 'r', doc: 'r.md', line: 1 },
      steps: [{ doc: 'd.md', title: 'Flow', titleLine: 1, line: 2, from: 'A', to: 'B', label: 'x', status: 'module call recorded' }] } } },
    intent: { byBox: { 'cb:t': [{ status: 'verified', doc: 'd.md', lines: [1], claimId: 1 }, { status: 'verified', doc: 'd.md', lines: [2], claimId: 2 }] },
      totals: {} } } });
  assert.deepEqual(rows(documented), ['Intent module MOD-T · README · 1 use-case step · 2 doc claims',
    'Code 1 file · 0 methods · 0 arrows at this level', 'Proof 1 primary test file · 2 test support files']);
  let scrolled = 0;
  for (const section of documented.querySelectorAll('.unified-panel-section')) section.scrollIntoView = () => scrolled++;
  documented.querySelectorAll('.unified-summary-row')[2].dispatch('click');
  assert.equal(scrolled, 1);
});

const wordsOf = el => {
  if (!(el instanceof InspectorElement)) return String(el);
  if (el.tag === 'details' && !el.open) return wordsOf(el.children.find(child => child.tag === 'summary') ?? '');
  return [el.ownText, ...el.children.map(wordsOf)].join(' ');
};
const wordCount = el => wordsOf(el).split(/\s+/).filter(Boolean).length;

test('the Intent summary row names a module by id, else by name, else as the module catalog', () => {
  const node = { id: 'cb:api', title: 'API', files: ['a.js'] };
  const row = catalog => rows(boxPanel(node, { options: { docStructure: { byBox: { 'cb:api': { catalog: { doc: 'd.md', line: 1, ...catalog } } },
    stepCounts: {} } } }))[0];
  assert.equal(row({ id: 'MOD-API', name: 'API' }), 'Intent module MOD-API');
  assert.equal(row({ name: 'HTTP adapter' }), 'Intent module HTTP adapter');
  assert.equal(row({}), 'Intent module catalog');
  assert.doesNotMatch(row({ name: 'HTTP adapter' }), /undefined/);
});

test('a box opens with its strongest group per section; every other group folds behind its title and count', () => {
  const tests = Array.from({ length: 6 }, (_, index) => ({ primary: index < 4, file: `t${index}.test.js`, line: 1, method: 'name' }));
  const node = { id: 'cb:x', title: 'X', files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'], methods: [], unanalysedFiles: ['u.js'],
    mostCalledFiles: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'], testFiles: tests, supportFiles: ['test/setup.js'] };
  const catalog = { id: 'MOD-X', name: 'X', responsibility: 'Does X', doc: 'd.md', line: 1 };
  const step = { doc: 'd.md', title: 'Flow', titleLine: 1, line: 2, from: 'A', to: 'B', label: 'x', status: 'module call recorded' };
  const panel = boxPanel(node, { options: {
    docStructure: { byBox: { 'cb:x': { catalog, readme: { text: 'Read me.', doc: 'r.md', line: 1 }, steps: [step],
      mentions: [{ text: 'm', doc: 'm.md', line: 1 }], undescribedCalls: [{ from: 'A', to: 'C' }] } }, stepCounts: {} },
    intent: { byBox: {}, totals: {} } } });
  const folds = panel.querySelectorAll('.unified-panel-fold').map(item => item.children[0].textContent);
  for (const title of ['README · 1', 'Use cases · 1', 'Mentioned in documents · 1', 'Calls no use case describes · 1',
    'Not analysed · 1 file', 'Additional tests · 2', 'Test support · 1']) assert.ok(folds.includes(title), title);
  assert.ok(!folds.includes('Relations · 0'), 'an empty group is a quiet line, not a fold');
  assert.ok(!folds.some(title => /^Documented as/.test(title)), 'the strongest document stays open');
  assert.ok(panel.find('h4').some(item => item.textContent === 'Documented as'));
  assert.deepEqual(panel.find('h4').filter(item => item.textContent === 'Most-called files').length, 1);
  assert.match(panel.text, /Show 2 more/);
  // 140 words for the sections plus the 8 of an empty Connections passport.
  assert.ok(wordCount(panel) <= 148, `${wordCount(panel)} words`);
  // A summary row opens the folds of the section it points to.
  const folded = panel.querySelectorAll('.unified-panel-section')[3].querySelectorAll('.unified-panel-fold');
  assert.ok(folded.length && folded.every(item => !item.open));
  panel.querySelectorAll('.unified-summary-row')[2].dispatch('click');
  assert.ok(folded.every(item => item.open === true));
  assert.equal(panel.querySelectorAll('.unified-panel-section')[2].querySelectorAll('.unified-panel-fold').some(item => item.open), false);
});

test('the repository overview is a few lines with its details folded and stays short', () => {
  const unattached = Array.from({ length: 4 }, (_, i) => ({ file: `tests/u${i}.test.ts`, line: 1, reason: 'No owner' }));
  const nodes = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, title: `Component ${i}`, kind: 'component', files: ['a.js'], methods: [] }));
  const panel = inspector({ model: { nodes, flows: [{}, {}], description: 'An example repository that does a few things well.',
    coverage: { total_files: 590, analyzed: 157, not_analyzed: 433, not_analyzed_by_reason: { other: 330, codeboardingignore: 103 } },
    coverageNote: { text: 'Some long note about what is not analysed and why.' },
    testFiles: { attachedCount: 56, unattachedCount: 4, unattached, reportCount: 0, unattachedReasons: { 'No owner': 4 } } },
  docStructure: { byBox: {}, matchedCount: 12, withoutCode: [{ id: 'M', doc: 'd.md', line: 1 }], stepCounts: { 'module call recorded': 47 },
    undescribedCalls: [{ from: 'A', to: 'B' }] }, nodes: new Map(nodes.map(item => [item.id, item])) });
  for (const line of ['157 of 590 files analysed', '56 test files attached · 4 not', '13 documented modules · 12 matched to boxes · 47 use-case steps']) {
    assert.ok(panel.text.includes(line), line);
  }
  const folds = panel.querySelectorAll('.unified-panel-fold').map(item => item.children[0].textContent);
  for (const title of ['Running system · 2', 'Documents · 13', 'Proof · 60', 'Not attached · 5',
    'Largest components · 8', 'File coverage · 157/590', 'Coverage details', 'Step status · 1', 'Test file details · 1']) {
    assert.ok(folds.includes(title), title);
  }
  assert.ok(panel.querySelectorAll('.unified-panel-fold').every(item => !item.open), 'all repository folds start collapsed');
  assert.ok(panel.text.includes('Component 0'), 'folded content is still there');
});

test('long lists show three items and fold the rest behind Show N more', () => {
  const tests = Array.from({ length: 5 }, (_, index) => ({ primary: true, file: `t${index}.test.js`, line: index + 1, method: 'm' + index }));
  const panel = boxPanel({ id: 'cb:x', title: 'X', files: ['x.js'], methods: [], testFiles: tests });
  const list = panel.querySelectorAll('.unified-doc-list')[0];
  assert.equal(list.children.filter(item => item.tag === 'li' && item.className === 'unified-proof-file').length, 3);
  const folded = panel.querySelectorAll('.unified-panel-details').find(details => /Show 2 more/.test(details.text));
  assert.ok(folded);
  assert.equal(folded.matches(item => item.className === 'unified-proof-file').length, 2);
  assert.doesNotMatch(boxPanel({ id: 'cb:y', title: 'Y', files: [], testFiles: tests.slice(0, 3) }).text, /Show \d+ more/);
});

test('a box without any recorded arrow says what static analysis cannot see', () => {
  const panel = boxPanel({ id: 'cb:x', title: 'X', files: ['x.js'] });
  assert.match(panel.text, /No relations to other boxes were recorded\./);
  const line = panel.find('div').find(item => /^No relations to other boxes/.test(item.textContent));
  assert.match(line.title, /configuration \(for example a router file\), dependency injection, events or framework conventions/);
  assert.equal(panel.querySelectorAll('.unified-panel-fold').filter(item => /^Relations/.test(item.children[0].textContent)).length, 0);
  const edge = { id: 'e', kind: 'calls', from: 'cb:x', to: 'cb:z', number: 1, label: 'calls', siteCount: 1, sites: [] };
  const other = { id: 'cb:z', title: 'Z', files: [] };
  const linked = boxPanel({ id: 'cb:x', title: 'X', files: ['x.js'] }, { others: [other], options: { graph: { edges: [edge] } } });
  assert.doesNotMatch(linked.text, /No relations to other boxes/);
  assert.deepEqual(rows(linked)[1], 'Code 1 file · 0 methods · 1 arrow at this level');
});

test('Proof lists test support files apart from tests and opens them at line 1', () => {
  const opened = [];
  const panel = boxPanel({ id: 'cb:x', title: 'X', files: ['x.js'], supportFiles: ['test/setup.ts'] },
    { options: { openCode: (...args) => opened.push(args) } });
  assert.match(panel.text, /Test support · 1/);
  assert.equal(panel.querySelectorAll('.unified-panel-fold').find(item => /^Test support/.test(item.text.trim())).children[0].title, 'Setup and helpers, not tests');
  panel.find('button').find(button => button.textContent === 'test/setup.ts:1').dispatch('click');
  assert.deepEqual(opened, [['test/setup.ts', 1, 'head']]);
  assert.doesNotMatch(boxPanel({ id: 'cb:x', title: 'X', files: [] }).text, /Test support/);
});

test('an opened scope with nothing selected shows its level, counts and a breadcrumb that opens scopes', () => {
  const app = { id: 'App', title: 'App', parent: null, children: ['Api'], files: [], methods: [] };
  const api = { id: 'Api', title: 'Api', parent: 'App', children: ['Route', 'Db'], files: ['api.js'], methods: [] };
  const route = { id: 'Route', title: 'Route', parent: 'Api', files: ['r.js'] };
  const db = { id: 'Db', title: 'Db', parent: 'Api', files: ['d.js'] };
  const nodes = new Map([app, api, route, db].map(item => [item.id, item]));
  const opened = [], selected = [];
  const render = options => inspector({ model: { nodes: [...nodes.values()], description: 'Repo text' }, nodes, scope: 'Api',
    graph: { nodes: [route, db], edges: [{ id: 'e1', kind: 'calls', from: 'Route', to: 'Db' }] },
    openScope: id => opened.push(id), select: id => selected.push(id),
    explain: { state: 'idle', run() {} }, ...options });
  const panel = render();
  assert.equal(panel.querySelector('.unified-panel-heading').textContent, 'Inside Api');
  assert.match(panel.text, /Level 2 inside App › Api: 2 boxes and 1 arrow shown\./);
  assert.doesNotMatch(panel.text, /Repository overview|Largest components/);
  assert.ok(panel.find('button').some(button => button.textContent === 'Explain this level'));
  assert.deepEqual(rows(panel)[1], 'Code 1 file · 0 methods · 2 boxes inside · 1 arrow at this level');
  const crumbs = panel.querySelector('.unified-panel-breadcrumb').find('button');
  crumbs[0].dispatch('click');
  crumbs[1].dispatch('click');
  assert.deepEqual(opened, [undefined, 'App']);
  assert.deepEqual(selected, []);
  // Level 0 shows the Info panel for Repository (no "Repository overview" heading).
  const rootPanel = render({ scope: undefined });
  assert.equal(rootPanel.querySelector('.unified-info-title').textContent, 'Info');
  assert.equal(rootPanel.querySelector('.unified-info-subject').textContent, 'Repository');
  assert.doesNotMatch(rootPanel.text, /Repository overview/);
});

test('opening a box as root places the whole map at readable zoom from the top-left margin, not on an arbitrary box', async t => {
  const web = webview({ t });
  const nodes = Array.from({ length: 12 }, (_, i) => box('Box ' + i));
  nodes.push(box('Scope', ['Child']), box('Child', [], 'Scope'));
  receiveModel(web.view, modelFor(nodes, [], nodes.slice(0, 12).map((node, i) => flow(node.id, nodes[i + 1].id))));
  await web.settled();
  const bounds = () => web.cy.elements().renderedBoundingBox({ includeLabels: false, includeOverlays: false });
  assert.equal(web.cy.zoom(), 11 / 14);
  assert.ok(Math.abs(bounds().y1 - 38) < 0.5, JSON.stringify(bounds()));
  const { x1, w } = bounds();
  if (w > 780) assert.ok(Math.abs(x1 - 38) < 0.5, JSON.stringify(bounds()));
  else assert.ok(Math.abs(x1 - (780 - w) / 2) < 0.5, JSON.stringify(bounds()));
});


test('relations are filed by their real direction, with a Both directions group that leads with the stronger way', () => {
  const x = { id: 'cb:x', title: 'X', files: ['x.js'] };
  const others = ['out', 'inc', 'both'].map(name => ({ id: 'cb:' + name, title: name, files: [] }));
  const sites = (kind, count) => Array.from({ length: count }, (_, i) => ({ kind, file: 'src/a.js', line: i + 1 }));
  const rel = (id, from, to, kind, count) => ({ id, kind: 'calls', from, to, sites: sites(kind, count), siteCount: count });
  const pair = (id, number, other, ways) => ({ id, kind: 'calls', number, from: ways[0].from, to: ways[0].to,
    sites: ways.flatMap(way => way.sites), siteCount: ways.reduce((sum, way) => sum + way.siteCount, 0),
    directions: ways.map(way => ({ from: way.from, to: way.to, counts: { [way.sites[0].kind === 'reference' ? 'references' : 'calls']: way.siteCount },
      relations: [way] })) });
  const edges = [
    pair('p-out', 1, 'out', [rel('o', 'cb:x', 'cb:out', 'call', 2)]),
    pair('p-inc', 2, 'inc', [rel('i', 'cb:inc', 'cb:x', 'call', 3)]),
    pair('p-both', 3, 'both', [rel('b1', 'cb:x', 'cb:both', 'reference', 2), rel('b2', 'cb:both', 'cb:x', 'call', 6)])
  ];
  const nodes = new Map([x, ...others].map(item => [item.id, item]));
  const panel = inspector({ model: { nodes: [...nodes.values()], flows: [] }, nodes, selected: x.id,
    graph: { nodes: [...nodes.values()], edges } });
  const headings = panel.querySelectorAll('.unified-panel-direction').map(item => item.textContent);
  assert.deepEqual(headings, ['Outgoing', 'Incoming', 'Both directions']);
  const summaries = panel.querySelectorAll('.unified-panel-relation-summary').map(item => item.textContent);
  assert.deepEqual(summaries, ['1. out · calls · 2 sites', '2. inc · calls · 3 sites', '3. both · ← calls 6 · → references 2']);
  // The mostly-incoming pair is not filed under Outgoing any more.
  const group = name => panel.querySelectorAll('.unified-panel-direction').find(item => item.textContent === name);
  const order = panel.find('h5').map(item => item.textContent);
  assert.equal(order.indexOf('Both directions'), 2);
  assert.ok(group('Outgoing'));
  const none = inspector({ selected: 'cb:api' });
  assert.deepEqual(none.querySelectorAll('.unified-panel-direction').map(item => item.textContent), []);

  // Runtime flows get the same three groups and one row per counterpart.
  const api = { id: 'cb:api', title: 'API', files: [] };
  const peer = { id: 'cb:peer', title: 'Peer', files: [] };
  const flows = [{ id: 'f1', kind: 'http', from: 'cb:api', to: 'cb:peer', label: 'GET /x',
    projections: [{ from: 'cb:api', to: 'cb:peer', rows: [{ file: 'a.js', line: 1 }] }] },
  { id: 'f2', kind: 'http', from: 'cb:peer', to: 'cb:api', label: 'POST /y', projections: [{ from: 'cb:peer', to: 'cb:api',
    rows: [{ file: 'p.js', line: 1 }, { file: 'p.js', line: 2 }, { file: 'p.js', line: 3 }] }] }];
  const runtime = inspector({ model: { nodes: [api, peer], flows }, nodes: new Map([api, peer].map(item => [item.id, item])),
    selected: api.id, graph: { nodes: [api, peer], edges: [] } });
  const flowHeadings = runtime.find('h5').map(item => item.textContent).slice(-1);
  assert.deepEqual(flowHeadings, ['Both directions']);
  assert.deepEqual(runtime.querySelectorAll('.unified-panel-relation-summary').map(item => item.textContent),
    ['Peer · ← HTTP 3 · → HTTP 1']);
});

test('edge badges keep off frame headers and tool rows by sliding along the route', async t => {
  const points = [{ x: 100, y: 0 }, { x: 100, y: 200 }];
  const half = { x: 14, y: 11 };
  const header = { x1: 0, x2: 300, y1: 60, y2: 140 };
  const point = badgePoint(points, [header], half);
  assert.equal(point.x, 100);
  assert.ok(point.y + half.y <= header.y1 || point.y - half.y >= header.y2, JSON.stringify(point));
  assert.deepEqual(badgePoint(points, [], half), { x: 100, y: 100 });
  // With nowhere clear the middle is kept, and an empty route yields nothing.
  assert.deepEqual(badgePoint(points, [{ x1: 0, x2: 300, y1: -50, y2: 300 }], half), { x: 100, y: 100 });
  assert.equal(badgePoint([], [header], half), undefined);

  // The route is converted with the live zoom and pan, and reversed to follow the edge's direction.
  const cy = cytoscape({ headless: true, styleEnabled: true, elements: [{ data: { id: 'A' } }, { data: { id: 'B' } },
    { data: { id: 'e', source: 'B', target: 'A' } }] });
  t.after(() => cy.destroy());
  cy.viewport({ zoom: 2, pan: { x: 10, y: 20 } });
  const route = { from: 'A', points: [{ x: 0, y: 0 }, { x: 0, y: 50 }, { x: 30, y: 50 }] };
  assert.deepEqual(renderedRoute(cy, cy.getElementById('e'), new Map([['e', route]])),
    [{ x: 70, y: 120 }, { x: 10, y: 120 }, { x: 10, y: 20 }]);
  assert.equal(renderedRoute(cy, cy.getElementById('e'), new Map()), undefined);

  // End to end: a numbered arrow that leaves an expanded frame never puts its number on the frame's header.
  const web = webview({ t });
  const children = ['First', 'Second'];
  receiveModel(web.view, modelFor([box('Frame', children), box('Other'), ...children.map(id => box(id, [], 'Frame'))],
    [relation('First', 'Other', 'call'), relation('Second', 'Other', 'call'), relation('First', 'Second', 'call')]));
  await web.settled();
  currentCard(web.container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  currentCard(web.container, 'Other').querySelector('.unified-box-title').dispatch('click');
  await web.settled();
  // No edge badges are shown by default until an edge is hovered/tapped.
  assert.equal(web.container.querySelectorAll('.unified-edge-badge').length, 0);
  const scale = web.cy.zoom();
  const frame = web.cy.getElementById('Frame').renderedBoundingBox({ includeLabels: false, includeOverlays: false });
  const headerHeight = parseFloat(currentCard(web.container, 'Frame').style.height) * scale;
  // Tap an edge to display its badge and verify it keeps off the frame header.
  web.cy.edges().first().emit('tap');
  const badges = web.container.querySelectorAll('.unified-edge-badge').filter(item => !item.hidden);
  assert.equal(badges.length, 1);
  for (const badge of badges) {
    const x = parseFloat(badge.style.left), y = parseFloat(badge.style.top);
    const onHeader = x > frame.x1 && x < frame.x2 && y > frame.y1 - 11 && y < frame.y1 + headerHeight + 11;
    assert.equal(onHeader, false, `badge at ${x},${y} sits on the header ${JSON.stringify(frame)} / ${headerHeight}`);
  }
});

test('the tour covers levels, boxes as code, arrows, drill down, the inspector, explain and compare in two sentences or fewer', async t => {
  const web = webview({ t, tourSeen: false });
  receiveModel(web.view, modelFor([box('Frame', ['Child']), box('Child', [], 'Frame')]));
  await web.settled();
  const tour = web.container.querySelector('.unified-tour');
  const board = web.container.querySelector('.unified-board');
  assert.equal(tour.parentElement, board, 'the tour sits inside the board');
  assert.ok(!web.container.querySelector('.unified-viewport').contains(tour), 'the guide has its own space below the map');
  const titles = [];
  for (let step = 0; step < 7; step++) {
    titles.push(tour.find('h3')[0].textContent);
    const copy = tour.find('p').filter(item => item.className !== 'unified-tour-progress').map(item => item.textContent).join(' ');
    assert.ok((copy.match(/[.!?](?:\s|$)/g) ?? []).length <= 2, copy);
    if (step < 6) byText(tour, 'Next').dispatch('click');
  }
  assert.deepEqual(titles, ['Levels', 'Boxes are code', 'Arrows', 'Drill down', 'Inspector', 'Explain this', 'Compare with a branch']);
  byText(tour, 'Done').dispatch('click');
  assert.equal(tour.hidden, true);
  const copyOf = index => {
    byLabel(web.container, 'Take a tour').dispatch('click');
    for (let i = 0; i < index; i++) byText(tour, 'Next').dispatch('click');
    return tour.text;
  };
  assert.match(copyOf(0), /Level 0 is the running system/);
  assert.match(copyOf(1), /circle Intent \(documents\), square Code, diamond Proof \(tests\)/);
  assert.match(copyOf(2), /Arrows.*number its arrows.*References/);
  assert.match(copyOf(5), /Nothing is sent until you confirm/);
  assert.match(copyOf(6), /Compare with another branch…/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'unified.css'), 'utf8');
  assert.match(css, /\.unified-tour \{[^}]*position: absolute[^}]*left: 8px[^}]*bottom: 8px[^}]*width: min\(300px,/);
});

test('the view state is published after 400 ms and restored once with only the ids that still exist', async t => {
  const model = modelFor([box('Frame', ['Child']), box('Child', [], 'Frame'), box('Other')], [relation('Child', 'Other', 'call')]);
  const web = webview({ t });
  receiveModel(web.view, model);
  await web.settled();
  web.flushTimers();
  assert.deepEqual(web.sent.filter(item => item.type === 'unified-view-state'), [], 'loading alone sends nothing');
  currentCard(web.container, 'Frame').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  currentCard(web.container, 'Child').querySelector('.unified-box-title').dispatch('click');
  await web.settled();
  showArrows(web.container, 'all');
  await web.settled();
  assert.equal(web.timers.size, 1, 'rapid changes collapse into one pending message');
  assert.equal([...web.timers.values()][0].delay, 400);
  assert.deepEqual(web.sent.filter(item => item.type === 'unified-view-state'), []);
  web.flushTimers();
  const states = web.sent.filter(item => item.type === 'unified-view-state');
  assert.equal(states.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(states[0].data.state)), { expanded: ['Frame'], scope: null,
    selected: ['Child'], edgeMode: 'all', showReferences: false });

  const restored = webview({ t });
  restored.view.receive({ type: 'unified', model, viewState: { expanded: ['Frame', 'Ghost', 'Other'], scope: 'Missing',
    selected: ['Child', 'Nope'], edgeMode: 'all', showReferences: true } });
  await restored.settled();
  assert.ok(currentCard(restored.container, 'Child'), 'the expanded frame is open again');
  assert.deepEqual(restored.selections.at(-1), ['Child']);
  assert.equal(arrowsShown(restored.container), 'all');
  assert.equal(restored.timers.size, 0, 'restoring does not echo the state back');
  restored.view.receive({ type: 'unified', model, viewState: { expanded: [], selected: [], edgeMode: 'focused', showReferences: false } });
  await restored.settled();
  assert.ok(currentCard(restored.container, 'Child'), 'only the first message restores');
  assert.equal(arrowsShown(restored.container), 'all');

  const scoped = webview({ t });
  scoped.view.receive({ type: 'unified', model, viewState: { expanded: [], scope: 'Frame', selected: ['Other'], edgeMode: 'same-level' } });
  await scoped.settled();
  assert.match(scoped.container.querySelector('.unified-caption').textContent, /Inside Frame/);
  assert.deepEqual(scoped.selections.at(-1) ?? [], [], 'a selection outside the scope is dropped');
});

test('restoring more than two open boxes keeps only the selection\'s ancestors open', async t => {
  const model = modelFor([box('A', ['A1']), box('A1', ['A2'], 'A'), box('A2', [], 'A1'), box('B', ['B1']), box('B1', [], 'B'),
    box('C', ['C1']), box('C1', [], 'C')]);
  const many = webview({ t });
  many.view.receive({ type: 'unified', model, viewState: { expanded: ['A', 'B', 'C'], selected: ['A2'], edgeMode: 'focused' } });
  await many.settled();
  assert.ok(currentCard(many.container, 'A1') && currentCard(many.container, 'A2'), 'the selection stays visible');
  assert.equal(currentCard(many.container, 'B1'), undefined);
  assert.equal(currentCard(many.container, 'C1'), undefined);
  const few = webview({ t });
  few.view.receive({ type: 'unified', model, viewState: { expanded: ['B', 'C'], selected: [], edgeMode: 'focused' } });
  await few.settled();
  assert.ok(currentCard(few.container, 'B1') && currentCard(few.container, 'C1'), 'two open boxes are restored as saved');
});

test('narrow webviews use a viewport-height grid with an inspector that scrolls on its own', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'unified.css'), 'utf8');
  const narrow = css.match(/@media \(max-width: 760px\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.match(narrow, /grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(narrow, /grid-template-rows: minmax\(0, 62fr\) minmax\(0, 38fr\)/);
  assert.doesNotMatch(narrow, /height: auto/);
  assert.match(css, /\.unified-panel \{[^}]*overflow: auto/);
  assert.match(css, /#app:has\(> \.unified-view\) \{[^}]*height: 100dvh/);
});

test('the legend is a toggle that starts collapsed once the tour was seen and remembers its state', async t => {
  const remembered = [];
  const seen = webview({ t, tourSeen: true, rememberLegend: open => remembered.push(open) });
  receiveModel(seen.view, modelFor([box('Leaf')]));
  await seen.settled();
  const body = seen.container.querySelector('.unified-legend-body');
  assert.equal(body.hidden, true);
  assert.ok(seen.container.querySelector('.unified-caption'), 'the level caption stays outside the legend');
  assert.equal(seen.container.querySelector('.unified-caption').parentElement.parentElement, seen.container.querySelector('.unified-context'));
  assert.ok(!body.contains(seen.container.querySelector('.unified-caption')));
  assert.ok(body.querySelector('.unified-edge-key') && body.querySelector('.unified-mark-key'));
  // The comparison line (sides, safe mode) is not folded away with the colour keys.
  assert.ok(!body.querySelector('.unified-compare-legend'));
  byText(seen.container, 'Legend').dispatch('click');
  assert.equal(body.hidden, false);
  byText(seen.container, 'Legend').dispatch('click');
  assert.equal(body.hidden, true);
  assert.deepEqual(remembered, [true, false]);
  const fresh = webview({ t, tourSeen: false });
  receiveModel(fresh.view, modelFor([box('Leaf')]));
  await fresh.settled();
  assert.equal(fresh.container.querySelector('.unified-legend-body').hidden, false);
  const stored = webview({ t, tourSeen: true, legendOpen: true });
  receiveModel(stored.view, modelFor([box('Leaf')]));
  await stored.settled();
  assert.equal(stored.container.querySelector('.unified-legend-body').hidden, false, 'a remembered choice wins over the default');
});

test('a fitted map less than 15% taller than the canvas is zoomed out to fit instead of clipping its bottom box', async t => {
  const readable = 11 / 14;
  const zoomFor = async (count, wrapped) => {
    const web = webview({ t });
    const nodes = Array.from({ length: count }, (_, i) => ({ ...box('Box ' + i),
      title: i < wrapped ? `Box ${i} with a very long descriptive title that certainly wraps onto two lines here` : 'Box ' + i }));
    receiveModel(web.view, modelFor(nodes, [], nodes.slice(0, -1).map((node, i) => flow(node.id, nodes[i + 1].id))));
    await web.settled();
    return web.cy.zoom();
  };
  // Five boxes with three two-line titles are a little taller than the canvas at readable zoom.
  const slightly = await zoomFor(5, 3);
  assert.ok(slightly < readable - 0.01 && slightly > readable / 1.15, `zoom ${slightly}`);
  // Six plain boxes fit when zoomed to no less than three quarters of the readable zoom, so the whole level shows.
  const six = await zoomFor(6, 0);
  assert.ok(six >= readable * 0.75 && six < readable, `zoom ${six}`);
});

test('explain citations show three buttons per sentence and fold the rest behind +N', async t => {
  const web = webview({ t });
  const app = { ...box('App'), source: 'runtime', kind: 'app' };
  web.view.receive({ type: 'unified', model: modelFor([app]), analysisFingerprint: 'a', modelFingerprint: 'm' });
  await web.settled();
  const facts = Array.from({ length: 6 }, (_, i) => ({ id: 'f' + (i + 1), kind: 'box', text: 'Fact text ' + (i + 1), refs: ['App'] }));
  web.view.receive(explainResult(JSON.stringify([null, null, []]), { facts, sentences: [
    { text: 'A long sentence.', refs: facts.map(fact => fact.id), ai: true }, { text: 'A short one.', refs: ['f1', 'f2'], ai: true }], gaps: [] }));
  const block = web.container.querySelector('.unified-explain');
  const [long, short] = block.querySelectorAll('.unified-explain-sentence');
  assert.deepEqual(long.querySelectorAll('.unified-explain-ref').map(ref => ref.textContent), ['1', '2', '3']);
  const more = long.querySelector('.unified-explain-more');
  assert.equal(more.textContent, '+3');
  assert.deepEqual(short.querySelectorAll('.unified-explain-ref').map(ref => ref.textContent), ['1', '2']);
  assert.equal(short.querySelector('.unified-explain-more'), undefined);
  more.dispatch('click');
  assert.deepEqual(long.querySelectorAll('.unified-explain-ref').map(ref => ref.textContent), ['1', '2', '3', '4', '5', '6']);
  assert.equal(long.querySelector('.unified-explain-more'), undefined);
});

test('the Code section points to Intent instead of repeating the README', () => {
  const node = { id: 'cb:x', title: 'X', files: ['x.js'] };
  const readme = { text: 'This package does things.', doc: 'README.md', line: 4 };
  const panel = boxPanel(node, { options: { docStructure: { byBox: { 'cb:x': { readme } } } } });
  const sections = panel.find('section');
  const intent = sections.find(item => item.children[0].textContent.startsWith('Intent'));
  const code = sections.find(item => item.children[0].textContent.startsWith('Code'));
  assert.match(intent.text, /This package does things\./);
  assert.match(code.text, /Described in Intent \(README\)\./);
  assert.doesNotMatch(code.text, /This package does things\.|From docs/);
  const described = boxPanel({ ...node, description: 'Analysis text.' }, { options: { docStructure: { byBox: { 'cb:x': { readme } } } } });
  assert.match(described.find('section').find(item => item.children[0].textContent.startsWith('Code')).text, /Analysis text\./);
  assert.doesNotMatch(described.text, /Described in Intent/);
});

test('test attribution and use-case chips use plain words with a tooltip that explains the rule', () => {
  const tests = ['import', 'name', 'colocated', 'mirrored'].map((method, index) => ({ primary: index < 2, file: `t${index}.test.js`, line: 1, method }));
  const step = { title: 'Flow', titleLine: 1, line: 2, from: 'A', to: 'B', label: 'x', status: 'module has no analysed code', doc: 'd.md' };
  const panel = boxPanel({ id: 'cb:x', title: 'X', files: ['x.js'], testFiles: tests }, { options: {
    docStructure: { byBox: { 'cb:x': { steps: [step] } }, matchedCount: 1, stepCounts: {} } } });
  const chips = panel.querySelectorAll('.unified-proof-file').map(item => item.querySelector('.unified-doc-status'));
  assert.deepEqual(chips.map(chip => chip.textContent), ['matched by import', 'matched by file name', 'matched by folder', 'matched by mirrored path']);
  assert.ok(chips.every(chip => chip.title.length > 20));
  assert.match(chips[0].title, /imports/);
  assert.match(chips[1].title, /name matches/);
  const stepChip = panel.querySelectorAll('.unified-doc-status').find(chip => chip.textContent === 'module not in analysed code');
  assert.ok(stepChip, 'the chip is renamed');
  assert.match(stepChip.title, /no analysed code/);
  const overview = inspector({ model: { nodes: [] }, docStructure: { byBox: {}, matchedCount: 0, withoutCode: [],
    stepCounts: { 'module call recorded': 2, 'no call recorded': 1, 'no HTTP call recorded': 1, 'module has no analysed code': 3, 'module HTTP recorded': 1 } } });
  const totals = overview.querySelector('.unified-doc-totals').find('span').filter(item => item.className === 'unified-doc-status');
  assert.equal(totals.length, 5);
  assert.ok(totals.every(chip => chip.title && chip.title.length > 20), totals.map(chip => chip.textContent).join());
  assert.ok(totals.some(chip => chip.textContent === 'module not in analysed code · 3'));
});

test('unanalysed files, the coverage note, document mentions and alternative call targets are rendered when present', () => {
  const node = { id: 'cb:x', title: 'X', files: ['x.js'], unanalysedFiles: Array.from({ length: 7 }, (_, i) => `docs/f${i}.md`) };
  const mentions = [{ doc: 'docs/guide.md', line: 12, text: 'X handles the intake.' }];
  const opened = [];
  const panel = boxPanel(node, { options: { docStructure: { byBox: { 'cb:x': { mentions } } },
    openDocStructure: (...args) => opened.push(args), openCode: (...args) => opened.push(args) } });
  const code = panel.find('section').find(item => item.children[0].textContent.startsWith('Code'));
  assert.match(code.text, /Not analysed · 7 files/);
  assert.match(code.text, /No functions or classes found, so calls to and from these files are not recorded\./);
  assert.match(code.text, /Show 2 more/, 'the list is capped');
  byText(panel, 'docs/f0.md:1').dispatch('click');
  assert.match(panel.text, /Mentioned in documents/);
  assert.match(panel.text, /X handles the intake\./);
  assert.doesNotMatch(panel.text, /No document describes this box\./);
  byText(panel, 'docs/guide.md:12').dispatch('click');
  assert.deepEqual(opened, [['docs/f0.md', 1, undefined], ['docs/guide.md', 12]]);
  assert.match(rows(panel)[0], /^Intent 1 document mention/);
  assert.match(rows(panel)[1], /7 not analysed/);
  assert.equal(cardMarks({ ...node, documented: true }).marks[0][1], 'documented');
  assert.equal(cardMarks({ ...node, documented: true, documentCounts: { total: 0, contradicted: 0 } }).marks[0][1], 'documented');

  assert.doesNotMatch(inspector({ model: { nodes: [], coverage: { total_files: 3 } } }).text, /ignored/);
  const overview = inspector({ model: { nodes: [], coverage: { total_files: 3 }, coverageNote: { text: '2 files are docs and were ignored.', counts: { docs: 2 } } } });
  assert.match(overview.querySelectorAll('.unified-panel-fold').find(item => /^File coverage/.test(item.children[0].textContent)).text, /2 files are docs and were ignored\./);

  const other = { id: 'cb:y', title: 'Y', files: [] };
  const edge = { id: 'e', kind: 'calls', from: 'cb:x', to: 'cb:y', number: 1, siteCount: 2, sites: [
    { file: 'src/a.js', line: 3, kind: 'call', to: { qualifiedName: 'Y.run', file: 'y.js', line: 1 },
      targets: [{ id: 'a', qualifiedName: 'Y.run', file: 'y.js', line: 1 }, { id: 'b', qualifiedName: 'Z.run', file: 'z.js', line: 8 }] },
    { file: 'src/a.js', line: 9, kind: 'call', to: { qualifiedName: 'Y.go', file: 'y.js', line: 5 },
      targets: [{ id: 'c', qualifiedName: 'Y.go', file: 'y.js', line: 5 }] }] };
  const linked = boxPanel({ id: 'cb:x', title: 'X', files: ['x.js'] }, { others: [other], options: { graph: { edges: [edge] } } });
  linked.querySelector('.unified-panel-relation').dispatch('toggle');
  const alternatives = linked.querySelectorAll('.unified-panel-note').filter(item => /also resolves to/.test(item.textContent));
  assert.deepEqual(alternatives.map(item => item.textContent), ['also resolves to: Z.run (z.js:8)']);
});

test('the inspector says where a re-homed file went, where it came from, and which files lie outside', () => {
  const kernel = { id: 'cb:k', title: 'Res · top-level files', files: ['res/ports.py'],
    movedIn: [{ file: 'res/ports.py', from: 'cb:o', fromTitle: 'Orders' }] };
  const orders = { id: 'cb:o', title: 'Orders', files: ['res/order/o1.py'],
    movedOut: [{ file: 'res/ports.py', to: 'cb:k', toTitle: 'Res · top-level files' }], strays: ['res/other/z.py'] };
  const text = node => inspector({ selected: node.id, nodes: new Map([[node.id, node]]), model: { nodes: [node] } }).text;
  assert.match(text(kernel), /Moved here: ports\.py \(the analysis grouped it with Orders; it sits in res\/\)\./);
  assert.match(text(orders), /ports\.py is shown in Res · top-level files \(it sits outside this folder\)\./);
  assert.match(text(orders), /Outside this folder: z\.py\./);
});

test('an Ask answer focuses the unified map on its boxes and shows a dismissible, marked-up answer above the inspector', async t => {
  const web = webview({ t, map: false });
  const { view, container } = web;
  const model = modelFor([box('Staff', ['Lib']), box('Lib', [], 'Staff'), box('Backend'), box('Other')], [],
    [flow('Staff', 'Backend')]);
  const binding = { analysisFingerprint: 'analysis-1', modelFingerprint: 'model-1' };
  view.receive({ type: 'unified', model, ...binding });
  await web.settled();
  const focus = { version: 1, title: 'Staff to backend', engine: 'Claude', nodes: ['Backend', 'Lib', 'Missing'], ...binding,
    summary: '**Staff app** calls the *Backend* over `HTTP`.\n\n- first\n- second' };
  assert.equal(view.receive({ type: 'agent-focus', focus }), true);
  await web.settled();
  const panel = container.find('aside')[0];
  const answer = panel.querySelector('.unified-answer');
  assert.ok(answer, 'the answer section exists');
  assert.equal(panel.find('section')[0], answer, 'the answer is the first section');
  assert.equal(panel.children[1], answer, 'the answer sits directly under the Info header');
  assert.match(answer.text, /AI answer · Claude/);
  assert.match(answer.text, /Grounded in the facts of this map/);
  assert.deepEqual(answer.find('strong').map(node => node.text.trim()), ['Staff app']);
  assert.deepEqual(answer.find('code').map(node => node.text.trim()), ['HTTP']);
  assert.equal(answer.find('li').length, 2);
  assert.doesNotMatch(answer.text, /\*\*/);
  // Selected: the first named box is primary, the others join it; the unknown id is ignored.
  assert.equal(view.selection().at(-1), 'Backend');
  assert.ok(view.selection().includes('Lib'));
  byText(answer, 'Dismiss').dispatch('click');
  assert.equal(container.find('aside')[0].querySelector('.unified-answer'), undefined);
});

test('an Ask answer bound to another map is not shown, and a new map drops a stale answer', async t => {
  const web = webview({ t });
  const { view, container } = web;
  const model = modelFor([box('Staff'), box('Backend')], [], [flow('Staff', 'Backend')]);
  view.receive({ type: 'unified', model, analysisFingerprint: 'a1', modelFingerprint: 'm1' });
  await web.settled();
  const focus = { version: 1, title: 'T', summary: 'Answer text', nodes: ['Staff'], analysisFingerprint: 'a1', modelFingerprint: 'm1' };
  assert.equal(view.receive({ type: 'agent-focus', focus: { ...focus, analysisFingerprint: 'old' } }), false);
  assert.equal(container.find('aside')[0].querySelector('.unified-answer'), undefined);
  assert.equal(view.receive({ type: 'agent-focus', focus }), true);
  assert.ok(container.find('aside')[0].querySelector('.unified-answer'));
  assert.doesNotMatch(container.find('aside')[0].querySelector('.unified-answer').text, /AI answer ·/);
  view.receive({ type: 'unified', model, analysisFingerprint: 'a2', modelFingerprint: 'm1' });
  await web.settled();
  assert.equal(container.find('aside')[0].querySelector('.unified-answer'), undefined);
});

test('the whole-map Fit floor is three quarters of the readable zoom; a larger map shows what fits with a hint', async t => {
  const web = webview({ t });
  const floor = 11 / 14 * 0.75;
  const nodes = Array.from({ length: 400 }, (_, i) => box('Box ' + i));
  receiveModel(web.view, modelFor(nodes, [], nodes.slice(1).map((node, i) => flow(nodes[i].id, node.id))));
  await web.settled();
  const status = web.container.querySelector('.unified-status-line');
  assert.equal(status.hidden, true);
  byLabel(web.container, 'Fit').dispatch('click');
  assert.ok(web.cy.getFitViewport(web.cy.elements(), 38).zoom < floor, 'the fixture needs a zoom below the floor');
  assert.ok(Math.abs(web.cy.zoom() - floor) < 1e-9);
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /The whole map is too large to read at once\. Showing what fits\./);
  assert.equal(byText(status, 'Collapse all'), undefined, 'nothing is open, so there is nothing to collapse');
  assert.ok([...web.timers.values()].find(item => item.delay === 4000), 'the hint clears after 4 s');
  web.flushTimers();
  assert.equal(status.hidden, true);
});

test('the Fit hint offers Collapse all when boxes are open, and collapsing fits the map again', async t => {
  const web = webview({ t });
  const nodes = Array.from({ length: 11 }, (_, i) => ({ ...box('Box ' + i), title: `Box ${i} ` + 'wide '.repeat(30) }));
  nodes.push(box('Scope', ['Child']), box('Child', [], 'Scope'));
  receiveModel(web.view, modelFor(nodes, [], nodes.slice(1, 11).map((node, i) => flow(nodes[i].id, node.id))));
  await web.settled();
  currentCard(web.container, 'Scope').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  byLabel(web.container, 'Fit').dispatch('click');
  const status = web.container.querySelector('.unified-status-line');
  assert.equal(status.hidden, false);
  assert.ok(byText(status, 'Collapse all'));
  assert.ok([...web.timers.values()].find(item => item.delay === 10000), 'a hint with a button stays 10 s');
  byText(status, 'Collapse all').dispatch('click');
  await web.settled();
  assert.equal(byText(status, 'Collapse all'), undefined, 'nothing is open any more');
  assert.equal(currentCard(web.container, 'Scope').classList.contains('unified-frame'), false);
});

test('Fit shows a map whose whole-map zoom lies between the floor and readable zoom without a hint', async t => {
  const web = webview({ t });
  const floor = 11 / 14 * 0.75;
  const nodes = Array.from({ length: 6 }, (_, i) => box('Box ' + i));
  receiveModel(web.view, modelFor(nodes, [], nodes.slice(1).map((node, i) => flow(nodes[i].id, node.id))));
  await web.settled();
  const zoom = web.cy.getFitViewport(web.cy.elements(), 38).zoom;
  assert.ok(zoom >= floor && zoom < 11 / 14 / 1.15, 'fixture zoom ' + zoom);
  byLabel(web.container, 'Fit').dispatch('click');
  assert.ok(Math.abs(web.cy.zoom() - zoom) < 1e-9);
  assert.equal(web.container.querySelector('.unified-status-line').hidden, true);
});

test('an expanded frame keeps only its header opaque in the canvas colour', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'unified.css'), 'utf8');
  const header = css.match(/\.unified-card\.unified-frame > :is\(\.unified-card-copy, \.unified-card-tools\) \{([^}]*)\}/)?.[1] ?? '';
  assert.match(header, /background: var\(--unified-bg\)/);
  assert.match(header, /padding: \d+px \d+px/);
  assert.match(css, /--unified-bg: color-mix/);
  assert.doesNotMatch(css, /\.unified-card\.unified-frame \{[^}]*background/, 'the frame itself stays transparent');
});

test('the grouped toolbar keeps its action names and uses VS Code theme colours at both widths', async t => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'unified.css'), 'utf8');
  const harness = fs.readFileSync(path.join(__dirname, '..', 'media', 'unified-harness.html'), 'utf8');
  assert.match(harness, /get\('theme'\) === 'light'\) document.body.classList.remove\('vscode-dark'\)/);
  assert.match(css, /\.unified-tools \.button, \.unified-context-actions \.button \{[^}]*var\(--vscode-button-secondaryBackground,[^}]*var\(--vscode-button-secondaryForeground,/);
  assert.match(css, /\.unified-caption \{[^}]*line-clamp: 2/);
  assert.match(css, /\.unified-viewport > \.unified-status-line \{[^}]*position: absolute/);
  for (const width of [540, 1000]) {
    const web = webview({ t, width });
    receiveModel(web.view, modelFor([box('Leaf')]));
    await web.settled();
    const { container } = web;
    const caption = container.querySelector('.unified-caption');
    assert.equal(caption.title, caption.textContent, 'the full caption is the tooltip');
    // The top bar keeps the Meaning/Structure toggle, the health badge, Explain this and More only.
    const tools = container.querySelector('.unified-tools');
    assert.ok(tools.contains(container.querySelector('.unified-perspective')));
    assert.ok(tools.contains(container.querySelector('.unified-glance-badge')));
    assert.ok(tools.contains(container.querySelector('.unified-explain-bar')));
    const explain = byText(tools, 'Explain this');
    assert.ok(explain && /primary/.test(explain.className), 'Explain this is the primary action');
    const more = container.querySelector('.unified-more-menu');
    assert.ok(tools.contains(more));
    assert.ok(!more.hidden);
    assert.equal(more.querySelector('.unified-more-summary').textContent, 'More ▾');
    assert.deepEqual(more.find('button').map(item => item.textContent),
      ['Compare with another branch…', 'Add the running system view (apps, services, databases)', 'Arrows: show all', 'Arrows: show focused', 'References']);
    for (const name of ['Zoom out', 'Zoom in', 'Fit', 'Take a tour']) assert.ok(!tools.contains(byLabel(container, name)), `${name} left the top bar`);
    assert.equal(container.querySelector('.unified-trace-toggle'), undefined, 'no visible Trace… button');
    assert.equal(container.find('select').length, 0, 'the Arrows select is gone');
    // The floating dock holds trace search, Fit, zoom and the tour.
    const dock = container.querySelector('.unified-dock');
    assert.ok(dock && dock.parentElement === container.querySelector('.unified-viewport'));
    assert.equal(dock.querySelector('.unified-trace-search').placeholder, 'Find a function to trace…');
    for (const [label, glyph] of [['Fit', 'Fit'], ['Zoom out', '−'], ['Zoom in', '+'], ['Take a tour', '?']]) {
      const button = byLabel(dock, label);
      assert.equal(button.title, label === 'Take a tour' ? 'How to read this map' : label);
      assert.equal(button.textContent, glyph);
    }
    assert.match(dock.querySelector('.unified-zoom-percent').textContent, /^\d+%$/);
  }
});

test('More ▾ explains each action in a full sentence and flips health dots and arrows', async t => {
  const web = webview({ t });
  const model = modelFor([box('cb:a')]);
  web.view.receive({ type: 'unified', model, health: healthReport({}, { score: 90, counts: zeroCounts }) });
  await web.settled();
  const more = web.container.querySelector('.unified-more-menu');
  assert.deepEqual(more.find('button').map(item => item.textContent),
    ['Compare with another branch…', 'Add the running system view (apps, services, databases)', 'Arrows: show all', 'Arrows: show focused', 'Hide health dots', 'References']);
  assert.equal(byText(more, 'Arrows: show focused').getAttribute('aria-pressed'), 'true');
  byText(more, 'Arrows: show all').dispatch('click');
  await web.settled();
  assert.equal(byText(more, 'Arrows: show all').getAttribute('aria-pressed'), 'true');
  assert.equal(byText(more, 'Arrows: show focused').getAttribute('aria-pressed'), 'false');
  web.view.receive({ type: 'unified', model: { ...modelFor([box('cb:a')]), comparison: { base: 'a', head: 'b' } }, comparisonId: 1 });
  await web.settled();
  assert.ok(byText(more, 'Swap sides') && byText(more, 'Stop comparing'));
});

test('the legend dock floats bottom-left and lists the box kinds present with counts', async t => {
  const web = webview({ t, tourSeen: true });
  receiveModel(web.view, modelFor([box('A'), box('B')]));
  await web.settled();
  const dock = web.container.querySelector('.unified-legend-dock');
  assert.ok(dock && dock.parentElement === web.container.querySelector('.unified-viewport'));
  const chips = dock.querySelectorAll('.unified-legend-chip');
  assert.ok(chips.length >= 1);
  assert.match(chips.map(chip => chip.textContent).join(' '), /\b2\b/);
});

test('typing in the dock search opens the trace picker above the dock', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-dock-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => {}, showWarningMessage() {}, showQuickPick: async () => {} }
  };
  const tab = createUnifiedTab({ vscode, root, post: message => posted.push(message), runNative: async () => {}, buildRuntime: async () => null });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const web = webview({ t, map: true, width: 1000 });
  web.window.dispatch('message', { data: structuredClone(posted.find(item => item.type === 'unified')) });
  await web.settled();
  const dock = web.container.querySelector('.unified-dock');
  const picker = web.container.querySelector('.unified-trace-picker');
  assert.equal(picker.hidden, true);
  const input = dock.querySelector('.unified-trace-search');
  input.value = 'connect';
  input.dispatch('input');
  assert.equal(picker.hidden, false);
  assert.ok(picker.querySelectorAll('.unified-trace-item').every(row => /connect/i.test(row.textContent)));
  assert.ok(!picker.querySelector('.unified-trace-search'), 'the search field lives in the dock');
  input.dispatch('keydown', { key: 'Escape' });
  assert.equal(picker.hidden, true);
});

test('every width shows Refresh and a keyboard-operable More actions menu', async t => {
  for (const width of [540, 1000]) {
    const web = webview({ t, map: true, width });
    const { container, messages } = web;
    const refresh = byLabel(container, 'Refresh');
    const more = byLabel(container, 'More actions');
    assert.equal(refresh.textContent, '↻');
    assert.equal(more.textContent, '⋯');
    assert.equal(more.getAttribute('aria-haspopup'), 'menu');
    refresh.dispatch('click');
    assert.deepEqual(messages.at(-1), { type: 'refresh' });
    const menu = container.querySelector('.actions-menu');
    assert.equal(menu.getAttribute('role'), 'menu');
    assert.equal(menu.hidden, true);
    const items = menu.find('button');
    assert.deepEqual(items.map(item => item.textContent), ['Import map', 'Architecture history', 'Copy agent prompt']);
    assert.equal(container.querySelector('.actions').find('button').length, items.length + 2);
    more.dispatch('click');
    assert.equal(menu.hidden, false);
    assert.equal(more.getAttribute('aria-expanded'), 'true');
    assert.equal(items[0].focused, true, 'opening focuses the first action');
    web.document.activeElement = items[0];
    menu.dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(items[1].focused, true);
    menu.dispatch('keydown', { key: 'Escape' });
    assert.equal(menu.hidden, true);
    assert.equal(more.focused, true);
    more.dispatch('click');
    items[1].dispatch('click');
    assert.equal(menu.hidden, true);
    assert.deepEqual(messages.at(-1), { type: 'open-history' });
  }
});

test('Open in map from History reveals the workspace map and compares there instead of opening a second tab', async t => {
  const sides = { base: {}, head: {}, lines: [] };
  const calls = [];
  let history;
  const host = await extensionHost(t, { stubs: {
    './history-view.cjs': exports => ({ ...exports, openHistoryPanel: (_v, _c, _r, _d, options) => { history = options; } }),
    './unified-compare.cjs': exports => ({ ...exports, branchComparison: async () => sides }),
    './unified-tab.cjs': exports => ({ ...exports, createUnifiedTab(options) {
      const tab = exports.createUnifiedTab(options);
      tab.showComparison = async (...args) => { calls.push(args); };
      return tab;
    } })
  } });
  const map = await host.open();
  await map.receive({ type: 'ready' });
  await host.command('architectureAssessment.openHistory');
  const options = { signal: new AbortController().signal };
  await history.showArchitecture({ base: 'a', head: 'b' }, options);
  assert.equal(host.panels.length, 1, 'no second map panel');
  assert.equal(map.revealed, 1);
  assert.deepEqual(calls, [[sides, true]]);
  map.dispose();
  await history.showArchitecture({ base: 'a', head: 'b' }, options);
  assert.equal(host.panels.length, 2, 'with no map open a new one is created');
  assert.deepEqual(host.errors, []);
});

test('Proof names the parts whose tests the summary counts, and an empty group is one quiet line', () => {
  const part = (id, count) => ({ id: 'cb:' + id, parent: 'cb:svc', title: id, files: [],
    testFiles: Array.from({ length: count }, (_, i) => ({ primary: true, file: `test/${id}${i}.test.js`, line: 1, method: 'name' })) });
  const svc = { id: 'cb:svc', title: 'Service', files: [], children: ['cb:a', 'cb:b', 'cb:c', 'cb:d'] };
  const panel = boxPanel(svc, { others: [part('a', 9), part('b', 5), part('c', 3), part('d', 1)] });
  assert.ok(rows(panel).some(row => /Proof .*18 primary test files in its parts/.test(row)), rows(panel).join('|'));
  assert.match(panel.text, /18 primary test files target its parts:/);
  assert.doesNotMatch(panel.text, /No test file targets this box/);
  const buttons = panel.find('button').map(item => item.textContent).filter(text => /^[abcd] · \d+$/.test(text));
  assert.deepEqual(buttons, ['a · 9', 'b · 5', 'c · 3', 'd · 1']);
  assert.match(panel.text, /Show 1 more/);
  const folded = panel.querySelectorAll('.unified-panel-details').find(item => item.children[0].textContent === 'Show 1 more');
  assert.deepEqual(folded.find('button').map(item => item.textContent), ['d · 1']);
  assert.ok(!panel.querySelectorAll('.unified-panel-fold').some(item => /\· 0$/.test(item.children[0].textContent)));
  assert.match(boxPanel({ id: 'cb:z', title: 'Z', files: [] }).text, /No test file targets this box\./);
});

test('revealing one collapsed box centres it at the readable zoom instead of filling the canvas', async t => {
  const web = webview({ t });
  const nodes = Array.from({ length: 6 }, (_, i) => box('Box ' + i));
  receiveModel(web.view, modelFor(nodes, [], nodes.slice(0, 5).map((node, i) => flow(node.id, nodes[i + 1].id))));
  await web.settled();
  assert.equal(web.view.reveal('Box 2'), true);
  await web.settled();
  assert.ok(web.cy.zoom() <= 11 / 14 + 1e-9, 'zoom ' + web.cy.zoom());
  assert.deepEqual([...web.view.selection()], ['Box 2']);
  assert.ok(web.cy.nodes().length > 1, 'the neighbours stay on the map');
});

test('the hover label names both ends and shortens the titles first', async t => {
  const web = webview({ t });
  const long = 'A very long component title that goes on and on';
  receiveModel(web.view, modelFor([{ ...box('A'), title: long }, { ...box('B'), title: long + ' two' }], [relation('A', 'B', 'call')]));
  await web.settled();
  web.cy.edges()[0].emit('mousemove');
  const text = web.container.querySelector('.unified-edge-label')?.textContent ?? '';
  assert.match(text, /…/);
  assert.match(text, / → .* · calls · \d+ sites?$/);
  assert.ok(text.length <= 56, text);
});

test('a short hover label keeps full titles and does not repeat its kind', async t => {
  const web = webview({ t });
  receiveModel(web.view, modelFor([{ ...box('A'), title: 'Infrastructure' }, { ...box('B'), title: 'Neo4j' }], [relation('A', 'B', 'call')]));
  await web.settled();
  web.cy.edges()[0].emit('mousemove');
  const text = web.container.querySelector('.unified-edge-label')?.textContent ?? '';
  assert.match(text, /^Infrastructure → Neo4j · /);
  assert.doesNotMatch(text, /…/);
});

// Data journeys: a fixture in the shape the host sends; the view renders exactly what it is given.
const journeyFingerprint = { analysisFingerprint: 'a', modelFingerprint: 'm' };
const journeyEndpoint = (id, extra = {}) => {
  const [method, ...rest] = id.split(' ');
  return { id, method, path: rest.join(' '), operationId: null,
    handler: { file: 'api/routes.py', line: 10 + id.length, function: 'handle', box: 'Api' },
    input: { path: [{ name: 'order_id', type: 'str' }], query: [], body: { type: 'CreateRequest' }, injected: ['repository', 'actor'] },
    output: { type: 'OrderResponse', status: 201, errors: [404, 422] }, clients: [],
    steps: [
      { role: 'client', box: 'Web', function: 'loadOrder', file: 'web/orders.ts', line: 7, in: null, out: 'Order' },
      { role: 'handler', box: 'Api', function: 'handle', file: 'api/routes.py', line: 12, in: 'order_id: str', out: 'OrderResponse' },
      { role: 'logic', box: 'Svc', function: 'service.get', file: 'svc/orders.py', line: 3, in: 'order_id', out: 'Order',
        note: 'no recorded call beyond this point' }],
    store: [{ op: 'write', store: 'box:@runtime/neo4j', file: 'svc/orders.py', line: 9, box: 'Svc' }], ...extra };
};
const journeyIds = ['GET /orders/{order_id}', 'POST /orders', 'PUT /orders/{id}', 'DELETE /orders/{id}', 'GET /health'];
const journeyData = () => ({
  endpoints: journeyIds.map(id => journeyEndpoint(id)),
  types: {
    CreateRequest: { file: 'api/schemas.py', line: 4, box: 'Api', fields: Array.from({ length: 12 }, (_, i) => ({ name: 'f' + i, type: 'int' })), more: 3 },
    OrderResponse: { file: 'api/schemas.py', line: 30, box: 'Api', fields: [{ name: 'id', type: 'str' }], more: 0 }
  },
  byBox: {
    Api: { handles: journeyIds, calls: [], reads: 3, writes: 2, inTypes: ['CreateRequest', 'Other', 'Third'], outTypes: ['OrderResponse'] },
    App: { handles: journeyIds, calls: [], reads: 3, writes: 2, inTypes: ['CreateRequest'], outTypes: ['OrderResponse'] },
    Svc: { handles: [], calls: [], reads: 0, writes: 0, inTypes: [], outTypes: [] }
  },
  coverage: { endpoints: 5, withClients: 1, withStore: 1, truncated: false }
});
const journeyModel = () => modelFor([box('Web'), box('App', ['Api', 'Svc']), box('Api', [], 'App'), box('Svc', [], 'App')]);
const journeyWeb = async (t, extra = {}) => {
  const web = webview({ t });
  web.view.receive({ type: 'unified', model: extra.model ?? journeyModel(), ...journeyFingerprint, ...extra.message });
  await web.settled();
  return web;
};
const pickBox = (web, id) => currentCard(web.container, id).querySelector('.unified-box-title').dispatch('click');
const asideText = web => web.container.find('aside')[0].text.replace(/\s+/g, ' ');

test('data journeys are requested once per fingerprint, on the first selection of a local map', async t => {
  const web = await journeyWeb(t);
  assert.deepEqual(web.sent, []);
  pickBox(web, 'Web');
  pickBox(web, 'App');
  assert.deepEqual(web.sent.map(item => item.type), ['unified-journeys']);
  assert.deepEqual(JSON.parse(JSON.stringify(web.sent[0].data)), { fingerprint: journeyFingerprint });
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, dataJourneys: journeyData() });
  pickBox(web, 'Web');
  assert.equal(web.sent.length, 1);
  web.view.receive({ type: 'unified', model: journeyModel(), analysisFingerprint: 'a', modelFingerprint: 'm2' });
  await web.settled();
  assert.equal(web.sent.length, 2);
});

test('the Code row gets one Data line: names when few, counts when many, and nothing while loading', async t => {
  const web = await journeyWeb(t);
  pickBox(web, 'App');
  assert.equal(web.container.querySelector('.unified-summary-data'), undefined);
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, dataJourneys: journeyData() });
  assert.equal(web.container.querySelector('.unified-summary-data').textContent, 'Data · 5 endpoints · in CreateRequest · out OrderResponse · writes 2 · reads 3');
  const code = web.container.querySelectorAll('.unified-summary-row').find(row => row.text.includes('Code'));
  assert.equal(code.querySelectorAll('.unified-summary-data').length, 1);
  assert.equal(web.container.querySelectorAll('.unified-summary-row').length, 3);
  const panel = boxPanel({ id: 'Api', title: 'Api', files: [] }, { options: { journeys: { data: journeyData() }, openJourney() {} } });
  assert.equal(panel.querySelector('.unified-summary-data').textContent,
    'Data · 5 endpoints · in CreateRequest, Other, Third · out OrderResponse · writes 2 · reads 3');
  const empty = boxPanel({ id: 'Svc', title: 'Svc', files: [] }, { options: { journeys: { data: journeyData() }, openJourney() {} } });
  assert.equal(empty.querySelector('.unified-summary-data'), undefined);
});

test('the Data journeys fold lists the endpoints of a level-0 box through the aggregate, three first', async t => {
  const web = await journeyWeb(t);
  pickBox(web, 'App');
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, dataJourneys: journeyData() });
  const fold = web.container.querySelectorAll('.unified-panel-fold').find(item => item.children[0].textContent === 'Data journeys · 5');
  assert.ok(fold);
  const open = fold.querySelectorAll('.unified-journey-open');
  // Ordered by path, then method (no endpoint here has a frontend caller).
  assert.deepEqual(open.slice(0, 3).map(item => item.textContent), ['GET /health', 'POST /orders', 'PUT /orders/{id}']);
  assert.match(fold.text, /Show 2 more/);
  assert.equal(open.length, 5);
});

test('a journey replaces the panel body with its steps, unfolds types, selects its boxes and Back restores the selection', async t => {
  const web = await journeyWeb(t);
  pickBox(web, 'App');
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, dataJourneys: journeyData() });
  assert.deepEqual(web.selections.at(-1), ['App']);
  web.container.querySelectorAll('.unified-journey-open')[0].dispatch('click');
  await web.settled();
  assert.deepEqual(web.selections.at(-1), ['Web', 'Svc', 'Api']);
  assert.ok(currentCard(web.container, 'Api') && currentCard(web.container, 'Svc'));
  const panel = web.container.find('aside')[0];
  assert.equal(panel.find('section').some(item => item.children[0].textContent === 'Code · source of truth'), false);
  const steps = panel.querySelectorAll('.unified-journey-step');
  assert.equal(steps.length, 3);
  const text = step => step.text.replace(/\s+/g, ' ');
  assert.match(text(steps[0]), /client.*Web.*loadOrder.*— → Order.*web\/orders\.ts:7/);
  assert.match(text(steps[1]), /handler.*Api.*handle.*order_id: str → OrderResponse.*api\/routes\.py:12/);
  assert.match(text(steps[2]), /logic.*Svc.*service\.get.*no recorded call beyond this point/);
  const all = asideText(web);
  assert.match(all, /Injected · repository, actor/);
  assert.match(all, /Status · 201/);
  assert.match(all, /Errors · 404, 422/);
  assert.match(all, /write.*neo4j.*svc\/orders\.py:9/);
  byText(panel, 'api/routes.py:12').dispatch('click');
  assert.equal(web.sent.at(-1).type, 'unified-open-code');
  assert.equal(panel.querySelector('.unified-journey-fields'), undefined);
  panel.querySelectorAll('.unified-journey-type').find(item => item.textContent === 'CreateRequest').dispatch('click');
  const fields = panel.querySelector('.unified-journey-fields');
  assert.equal(fields.find('li').length, 13);
  assert.match(fields.text, /f0: int/);
  assert.match(fields.text, /\+3 more/);
  panel.querySelectorAll('.unified-journey-type').find(item => item.textContent === 'CreateRequest').dispatch('click');
  assert.equal(panel.querySelector('.unified-journey-fields'), undefined);
  assert.ok(panel.querySelectorAll('.unified-journey-type').some(item => item.textContent === 'str' && item.tag === 'span'));
  panel.querySelector('.unified-journey-back').dispatch('click');
  await web.settled();
  assert.equal(panel.querySelector('.unified-journey-back'), undefined);
  assert.deepEqual(web.selections.at(-1), ['App']);
  assert.ok(web.container.find('aside')[0].find('section').some(item => item.children[0].textContent === 'Code · source of truth'));
});

test('the journey back button names the box it came from', async t => {
  const web = await journeyWeb(t);
  pickBox(web, 'App');
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, dataJourneys: journeyData() });
  web.container.querySelectorAll('.unified-journey-open')[1].dispatch('click');
  await web.settled();
  assert.equal(web.container.querySelector('.unified-journey-back').textContent, '← App');
});

test('an HTTP evidence row whose handler matches an endpoint offers its Data journey', () => {
  const endpoint = journeyEndpoint('GET /orders/{order_id}', { handler: { file: 'src/routes.py', line: 25, function: 'get', box: 'Api' } });
  const data = { ...journeyData(), endpoints: [endpoint] };
  const edge = { id: 'http', kind: 'http', from: 'cb:api', to: 'cb:api', label: 'GET /orders', evidenceCount: 2,
    evidence: [{ file: 'src/client.ts', line: 18, side: 'from', handler: { file: 'src/routes.py', line: 25, handlerLine: 26 } },
      { file: 'src/other.py', line: 3, side: 'from', handler: { file: 'src/other.py', line: 1 } }] };
  const opened = [];
  const panel = inspector({ graph: { edges: [edge] }, edgeSelection: 'http', journeys: { data }, openJourney: id => opened.push(id) });
  const buttons = panel.querySelectorAll('.unified-journey-open');
  assert.deepEqual(buttons.map(item => item.textContent), ['Data journey']);
  buttons[0].dispatch('click');
  assert.deepEqual(opened, ['GET /orders/{order_id}']);
  assert.equal(inspector({ graph: { edges: [edge] }, edgeSelection: 'http' }).querySelector('.unified-journey-open'), undefined);
});

test('a failed journeys request stays quiet until the Data fold is opened, and shows one line there', async t => {
  const web = await journeyWeb(t);
  pickBox(web, 'App');
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, error: 'Data journeys are unavailable: boom.' });
  const aside = web.container.find('aside')[0];
  assert.equal(aside.querySelector('.unified-summary-data'), undefined);
  const fold = aside.querySelectorAll('.unified-panel-fold').find(item => item.children[0].textContent === 'Data journeys');
  assert.ok(fold);
  assert.doesNotMatch(wordsOf(fold), /boom/);
  assert.match(fold.text, /Data journeys are unavailable: boom\./);
  assert.equal(web.sent.length, 1);
});

test('comparisons and imported maps never request data journeys', async t => {
  const compared = webview({ t });
  compared.view.receive({ type: 'unified', model: { ...journeyModel(), comparison: { base: 'a', head: 'b' } }, comparisonId: 1, ...journeyFingerprint });
  await compared.settled();
  currentCard(compared.container, 'Web').querySelector('.unified-box-title').dispatch('click');
  assert.deepEqual(compared.sent, []);
  const imported = webview({ t });
  imported.view.receive({ type: 'unified', model: journeyModel(), imported: true, ...journeyFingerprint });
  await imported.settled();
  currentCard(imported.container, 'Web').querySelector('.unified-box-title').dispatch('click');
  assert.deepEqual(imported.sent, []);
});

test('endpoints a frontend calls are listed first in the Data journeys fold', async t => {
  const web = await journeyWeb(t);
  pickBox(web, 'App');
  const data = journeyData();
  data.endpoints = data.endpoints.map(item => item.id === 'GET /orders/{order_id}' ?
    { ...item, clients: [{ file: 'web/orders.ts', line: 7, box: 'Web' }] } : item);
  web.view.receive({ type: 'unified-journeys', fingerprint: journeyFingerprint, dataJourneys: data });
  const fold = web.container.querySelectorAll('.unified-panel-fold').find(item => item.children[0].textContent === 'Data journeys · 5');
  assert.equal(fold.querySelectorAll('.unified-journey-open')[0].textContent, 'GET /orders/{order_id}');
});

// Connections passport: fan-in / fan-out of the selected box, from the arrows of the current view.
function passportPanel(selected, { nodes, relations = [], flows = [] }) {
  const model = modelFor(nodes, relations, flows);
  const graph = mapGraph(model, { selected, selectedIds: [selected], mode: 'all' }, UnifiedModel.visibleGraph);
  const picks = [];
  const panel = inspector({ model, nodes: new Map(nodes.map(node => [node.id, node])), graph, selected,
    select: id => picks.push(id) });
  const section = panel.find('section').find(el => el.children[0]?.textContent === 'Connections');
  return { panel, section, picks };
}

test('the Connections passport lists who calls a box and what it calls, with the arrow kind and the reach', () => {
  const nodes = ['Web', 'Edge', 'Worker', 'Api', 'Db', 'Llm', 'Audit'].map(id => box(id));
  const { section, picks } = passportPanel('Api', { nodes,
    relations: [relation('Worker', 'Api', 'call'), relation('Edge', 'Web', 'call'), relation('Db', 'Audit', 'call')],
    flows: [flow('Web', 'Api', undefined, 'http'), flow('Api', 'Db', undefined, 'db'), flow('Api', 'Llm', undefined, 'llm')] });
  assert.ok(section, 'the box panel has a Connections section');
  const lists = section.querySelectorAll('.unified-panel-group');
  assert.deepEqual(lists.map(el => el.children[0].textContent), ['Called by (2)', 'Calls (2)']);
  const row = (list, id) => list.querySelectorAll('.unified-connection').find(item => item.find('button')[0].textContent === id);
  assert.match(row(lists[0], 'Web').text, /HTTP/);
  assert.match(row(lists[0], 'Worker').text, /call/);
  assert.match(row(lists[1], 'Db').text, /DB/);
  assert.match(row(lists[1], 'Llm').text, /LLM/);
  assert.equal(row(lists[0], 'Db'), undefined);
  assert.match(section.text, /Reach: 3 upstream · 3 downstream/);
  row(lists[1], 'Llm').find('button')[0].dispatch('click');
  assert.deepEqual(picks, ['Llm']);
});

test('a box with no arrows in the current view says so in the Connections passport', () => {
  const { section } = passportPanel('Lonely', { nodes: [box('Lonely'), box('Other')] });
  assert.match(section.text, /No recorded calls in or out at this level\./);
  assert.doesNotMatch(section.text, /Reach:/);
});

test('reach counts every box once, follows cycles and never counts the box itself', () => {
  const nodes = ['A', 'B', 'C', 'D'].map(id => box(id));
  const { section } = passportPanel('B', { nodes,
    relations: [relation('A', 'B', 'call'), relation('B', 'C', 'call'), relation('C', 'B', 'call'), relation('C', 'D', 'call')] });
  assert.match(section.text, /Reach: 2 upstream · 2 downstream/);
});

// Level breadcrumb: the drill-down path including boxes opened in place, each crumb a way back.
const levelModel = () => modelFor([box('Backend service', ['Api', 'Db']), box('Api', ['Handler'], 'Backend service'),
  box('Db', [], 'Backend service'), box('Handler', [], 'Api'), box('Other')], [],
[flow('Backend service', 'Other'), flow('Api', 'Db')]);
const crumbTexts = container => container.querySelector('.unified-breadcrumb').find('button').map(item => item.textContent);

test('the level breadcrumb names every box opened in place and an earlier crumb collapses back to that level', async t => {
  const web = webview({ t });
  const { container } = web;
  receiveModel(web.view, levelModel());
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository']);
  byLabel(container, 'Expand Backend service').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository', 'Backend service']);
  byLabel(container, 'Expand Api').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository', 'Backend service', 'Api']);
  assert.match(container.querySelector('.unified-breadcrumb').text, /Repository › Backend service › Api/);
  const last = container.querySelector('.unified-breadcrumb').find('button').at(-1);
  assert.equal(last.getAttribute('aria-current'), 'location');
  // Back to the Backend service level: Api closes, Backend service stays open.
  byText(container.querySelector('.unified-breadcrumb'), 'Backend service').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository', 'Backend service']);
  assert.ok(byLabel(container, 'Expand Api'));
  assert.ok(byLabel(container, 'Collapse Backend service'));
  byText(container.querySelector('.unified-breadcrumb'), 'Repository').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository']);
  assert.ok(byLabel(container, 'Expand Backend service'));
});

test('the level breadcrumb keeps an opened scope in front of the boxes opened in place', async t => {
  const web = webview({ t });
  const { container } = web;
  receiveModel(web.view, levelModel());
  await web.settled();
  byLabel(container, 'Expand Backend service').dispatch('click');
  await web.settled();
  byLabel(container, 'Open Backend service as root').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository', 'Backend service']);
  byLabel(container, 'Expand Api').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository', 'Backend service', 'Api']);
  // The scope crumb is the level of the scope itself: boxes opened inside it close, the scope stays.
  byText(container.querySelector('.unified-breadcrumb'), 'Backend service').dispatch('click');
  await web.settled();
  assert.deepEqual(crumbTexts(container), ['Repository', 'Backend service']);
  assert.ok(byLabel(container, 'Expand Api'));
});

// Legend with counts: the kinds actually present in the current view, each with how many.
test('the legend lists the box kinds and arrow kinds present in the view with their counts', async t => {
  const web = webview({ t });
  const { container } = web;
  const kinds = [['Site', 'app'], ['Mobile', 'app'], ['Api', 'service'], ['Db', 'store']];
  const nodes = kinds.map(([id, kind]) => ({ ...box(id), kind, source: 'runtime' }));
  receiveModel(web.view, modelFor(nodes, [], [flow('Site', 'Api', undefined, 'http'), flow('Mobile', 'Api', undefined, 'http'),
    flow('Api', 'Db', undefined, 'db')]));
  await web.settled();
  const counts = name => container.querySelector('.unified-legend-body').querySelectorAll('.unified-legend-count')
    .find(item => item.getAttribute('data-for') === name)?.text.replace(/\s+/g, ' ').trim();
  assert.equal(counts('boxes'), 'APP 2 · SERVICE 1 · STORE 1');
  assert.equal(counts('arrows'), 'HTTP 2 · DB 1');
  assert.ok(!/LLM/.test(counts('arrows')), 'a kind that is not in the view is not listed');
});

// Proof under the claim: an opened fact sits right below the claim that cited it, not at the end of the section.
test('an opened citation appears directly under the claim it belongs to, for the short answer, the statements and the gaps', async t => {
  const web = webview({ t });
  const app = { ...box('App'), source: 'runtime', kind: 'app' };
  web.view.receive({ type: 'unified', model: modelFor([app]), analysisFingerprint: 'a', modelFingerprint: 'm' });
  await web.settled();
  const facts = [1, 2, 3].map(n => ({ id: 'f' + n, kind: 'box', text: 'Fact text ' + n, refs: ['App'],
    cite: { file: `src/f${n}.js`, line: n } }));
  web.view.receive(explainResult(JSON.stringify([null, null, []]), { facts,
    eli5: [{ text: 'Short claim.', refs: ['f1'], ai: true }],
    sentences: [{ text: 'First statement.', refs: ['f1'], ai: true }, { text: 'Second statement.', refs: ['f2'], ai: true }],
    gaps: [{ text: 'A gap.', refs: ['f3'], ai: true }] }));
  const block = web.container.querySelector('.unified-explain');
  const after = el => el.parentElement.children[el.parentElement.children.indexOf(el) + 1];
  const factOf = claim => [after(claim)].find(el => el?.classList.contains('unified-explain-fact')) ??
    claim.querySelector('.unified-explain-fact');
  const [first, second] = block.querySelectorAll('.unified-explain-sentence');
  second.querySelector('.unified-explain-ref').dispatch('click');
  assert.match(factOf(second).text, /Fact 2 · Fact text 2/);
  assert.ok(factOf(second).classList.contains('unified-explain-fact'));
  assert.equal(factOf(first).hidden, true, 'a claim whose citation is closed shows no fact');
  assert.ok(byText(factOf(second), 'src/f2.js:2'), 'the source of the fact sits with the fact');
  // Opening another claim closes the first one and opens its own fact under it.
  const short = block.querySelector('.unified-explain-eli5');
  short.querySelector('.unified-explain-ref').dispatch('click');
  assert.match(factOf(short).text, /Fact 1 · Fact text 1/);
  assert.equal(factOf(second).hidden, true);
  const gap = block.querySelector('.unified-doc-claim');
  gap.querySelector('.unified-explain-ref').dispatch('click');
  assert.match(gap.querySelector('.unified-explain-fact').text, /Fact 3 · Fact text 3/);
  assert.equal(factOf(short).hidden, true);
  // Nothing is collected at the bottom of the block any more.
  assert.equal(block.children.filter(el => el.classList.contains('unified-explain-fact') && !el.hidden).length, 0);
});

// Archify-like look: an own calm palette for the unified map, one accent per box kind and per arrow kind.
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const unifiedCss = () => fs.readFileSync(path.join(__dirname, '..', 'media', 'unified.css'), 'utf8');

test('the unified map has its own paper palette, one accent per box kind, mono labels and no glow or gradient', () => {
  const css = unifiedCss();
  const look = 'body:not(.vscode-high-contrast):not(.vscode-high-contrast-light) .unified-view';
  const rule = selector => {
    const at = css.indexOf(selector + ' {');
    assert.notEqual(at, -1, selector);
    return css.slice(at, css.indexOf('}', at));
  };
  const root = rule(look);
  for (const value of ['#f7f5f0', '#ffffff', '#e3dfd6', '#1f2933', '#5b6472']) assert.ok(root.includes(value), value);
  const accents = { app: '#0369a1', service: '#6d28d9', store: '#047857', external: '#b45309', actor: '#be185d', other: '#64748b' };
  for (const [kind, hex] of Object.entries(accents)) {
    assert.ok(css.includes(`--unified-kind-${kind}: ${hex}`), kind);
    assert.match(css, new RegExp(`\\.unified-card\\[data-kind="${kind}"\\]`));
  }
  const mono = css.slice(css.indexOf(`${look} :is(.unified-kind`));
  assert.match(mono.slice(0, mono.indexOf('}')), /\.unified-count-badge[^}]*font-family: ui-monospace, "JetBrains Mono", Menlo, monospace/);
  // The perspective switch thumb is the one deliberate glow (owner's Dribbble reference); nothing else glows.
  const flatCss = css.slice(css.indexOf('/* Unified map look')).replace(/\.unified-switch-thumb \{[^}]*\}/, '')
    .replace(/\.unified-(?:dock|more-list|step-panel|legend-dock|anatomy) \{[^}]*\}/g, '');
  assert.doesNotMatch(flatCss, /gradient|text-shadow|drop-shadow|box-shadow:(?!\s*none)/);
  // Text colours keep WCAG AA (4.5:1) on the panel and on the canvas.
  for (const text of ['#1f2933', '#5b6472', accents.app, accents.service, accents.store, accents.external, accents.actor]) {
    assert.ok(contrast(text, '#ffffff') >= 4.5, `${text} on panel ${contrast(text, '#ffffff')}`);
    assert.ok(contrast(text, '#f7f5f0') >= 4.5, `${text} on canvas`);
  }
  // Lines and borders only need 3:1 against the canvas.
  assert.ok(contrast(accents.other, '#f7f5f0') >= 3);
});

test('cards carry their box kind for the accent, and arrows carry their kind for the line colour', async t => {
  const web = webview({ t });
  const nodes = [['Site', 'app'], ['Api', 'service'], ['Db', 'store'], ['Part', 'component']]
    .map(([id, kind]) => ({ ...box(id), kind, source: 'runtime' }));
  receiveModel(web.view, modelFor(nodes, [], [flow('Site', 'Api', undefined, 'http'), flow('Api', 'Db', undefined, 'db')]));
  await web.settled();
  assert.equal(currentCard(web.container, 'Site').dataset.kind, 'app');
  assert.equal(currentCard(web.container, 'Db').dataset.kind, 'store');
  assert.equal(currentCard(web.container, 'Part').dataset.kind, 'other', 'an analysis part is not one of the five running-system kinds');
  assert.ok(web.cy.edges().some(edge => edge.hasClass('unified-kind-http')));
  assert.ok(web.cy.edges().some(edge => edge.hasClass('unified-kind-db')));
  const styles = graphStyle();
  for (const kind of ['http', 'db', 'llm']) {
    const entry = styles.find(item => item.selector === `edge.unified-kind-${kind}`);
    assert.ok(entry && Object.hasOwn(entry.style, 'line-color'), kind);
  }
});

const contradictedEntry = (extra = {}) => ({ claimId: 'c1', doc: 'docs/api.md', lines: [12, 12], docKind: 'requirement',
  quote: 'The API retries failed payments.', status: 'contradicted', reason: 'No retry loop in the payment client.',
  evidence: [{ file: 'src/pay.js', line: 40 }, { file: 'src/retry.js' }], ...extra });

test('the contradiction answer card shows quote, reason and proof links, and returns to the box', () => {
  const long = 'The API retries failed payments. ' + 'x'.repeat(200);
  const opened = [], docs = [];
  let closed = 0;
  const panel = inspector({ contradiction: { box: 'cb:api' }, closeContradiction: () => closed++,
    intent: { byBox: { 'cb:api': [contradictedEntry({ quote: long }),
      { claimId: 'ok', doc: 'docs/api.md', lines: [3], status: 'holds', quote: 'Fine.' }] } },
    openCode: (...args) => opened.push(args), openDocument: id => docs.push(id) });
  assert.match(panel.text, /1 document claim contradicted by the code.*API/);
  assert.doesNotMatch(panel.text, /Fine\./);
  assert.match(panel.text, /Docs say:.*The API retries failed payments\. x+…/);
  assert.ok(!panel.text.includes('x'.repeat(200)));
  assert.match(panel.text, /Code shows:.*No retry loop in the payment client\./);
  byText(panel, 'docs/api.md:12').dispatch('click');
  assert.deepEqual(docs, ['c1']);
  byText(panel, 'src/pay.js:40').dispatch('click');
  byText(panel, 'src/retry.js').dispatch('click');
  assert.deepEqual(opened, [['src/pay.js', 40, 'head'], ['src/retry.js', 1, 'head']]);
  byText(panel, 'Back to box').dispatch('click');
  assert.equal(closed, 1);
});

test('a contradicted claim without a reason falls back to a plain sentence, and a verdict supplies its own proof', () => {
  const panel = inspector({ contradiction: { box: 'cb:api' }, intent: { byBox: { 'cb:api': [
    contradictedEntry({ reason: null, evidence: undefined }),
    { claimId: 'm', doc: 'docs/api.md', lines: [20], quote: 'Mixed.', status: 'holds', verdicts: [
      { status: 'holds', reason: null, evidence: [{ file: 'src/ok.js', line: 1 }] },
      { status: 'contradicted', reason: 'File check differs', evidence: [{ file: 'src/bad.js', line: 7 }] }] }] } } });
  assert.match(panel.text, /2 document claims contradicted by the code/);
  assert.match(panel.text, /The code does not match this claim\./);
  assert.match(panel.text, /File check differs/);
  assert.ok(byText(panel, 'src/bad.js:7'));
  assert.equal(byText(panel, 'src/ok.js:1'), undefined);
});

test('the project-wide answer lists the contradicted claims of every box under their titles', () => {
  const api = { id: 'cb:api', title: 'API', files: [] }, web = { id: 'cb:web', title: 'Web', files: [] };
  const panel = inspector({ contradiction: {}, model: { nodes: [api, web] },
    nodes: new Map([[api.id, api], [web.id, web]]),
    intent: { byBox: { 'cb:api': [contradictedEntry()], 'cb:web': [contradictedEntry({ claimId: 'c2', quote: 'Web caches.' })] } } });
  assert.match(panel.text, /2 document claims contradicted by the code.*the project/);
  assert.match(panel.text, /API.*The API retries failed payments\..*Web.*Web caches\./);
});

test('every contradicted badge on a box card is a labelled button that opens the answer card', async t => {
  const { view, container, settled } = webview({ t });
  const api = box('cb:api');
  view.receive({ type: 'unified', model: modelFor([api, box('cb:web')]),
    intent: { totals: {}, byBox: { 'cb:api': [contradictedEntry(), contradictedEntry({ claimId: 'c2' })] } } });
  await settled();
  const badge = currentCard(container, api.id).querySelector('.unified-doc-contradicted');
  assert.equal(badge.tag, 'button');
  assert.equal(badge.textContent, '2 contradicted');
  assert.equal(badge.getAttribute('aria-label'), 'Show 2 contradicted claims of cb:api');
  badge.dispatch('click');
  await settled();
  const aside = container.find('aside')[0];
  assert.match(aside.text, /2 document claims contradicted by the code/);
  assert.ok(byText(aside, 'docs/api.md:12'));
  byText(aside, 'Back to box').dispatch('click');
  assert.doesNotMatch(container.find('aside')[0].text, /contradicted by the code/);
  assert.equal(view.contradicted(api.id), 2);
});

test('showContradictions without a box opens the project-wide answer', async t => {
  const { view, container, settled } = webview({ t });
  view.receive({ type: 'unified', model: modelFor([box('cb:api')]),
    intent: { totals: {}, byBox: { 'cb:api': [contradictedEntry()] } } });
  await settled();
  view.showContradictions();
  assert.match(container.find('aside')[0].text, /1 document claim contradicted by the code.*the project/);
});

test('the contradicted card badge receives pointer events like the other card controls', () => {
  // The card overlay is pointer-events: none, so a control is only clickable when its own rule turns them back on.
  const css = fs.readFileSync(require.resolve('../media/unified.css'), 'utf8');
  const clickable = selector => css.split('}').some(rule => {
    const [selectors, body = ''] = rule.split('{');
    return selectors.split(',').some(item => item.trim() === selector) && /pointer-events:\s*auto/.test(body);
  });
  assert.ok(clickable('.unified-icon'), 'reference control');
  assert.ok(clickable('button.unified-doc-contradicted'));
});

// Review fixes: the answer card never outlives the facts or the navigation that justified it.
const openCard = async (t, boxes = [box('cb:api'), box('cb:web')]) => {
  const web = webview({ t });
  const intent = { totals: {}, byBox: { 'cb:api': [contradictedEntry(), contradictedEntry({ claimId: 'c2' })] } };
  web.view.receive({ type: 'unified', model: modelFor(boxes), intent, analysisFingerprint: 'a', modelFingerprint: 'm' });
  await web.settled();
  web.view.showContradictions('cb:api');
  const aside = () => web.container.find('aside')[0];
  assert.match(aside().text, /2 document claims contradicted by the code/);
  return { ...web, aside, intent };
};

test('a new model refreshes the open answer card and drops it when nothing is contradicted any more', async t => {
  const { view, aside, intent } = await openCard(t);
  const fresh = { totals: {}, byBox: { 'cb:api': [contradictedEntry()] } };
  view.receive({ type: 'unified', model: modelFor([box('cb:api'), box('cb:web')]), intent: fresh });
  assert.match(aside().text, /1 document claim contradicted by the code/);
  view.receive({ type: 'unified', model: modelFor([box('cb:api')]), intent: { totals: {}, byBox: { 'cb:api': [] } } });
  assert.doesNotMatch(aside().text, /contradicted by the code/);
  view.showContradictions('cb:api');
  view.receive({ type: 'unified', model: modelFor([box('cb:web')]), intent });
  assert.doesNotMatch(aside().text, /contradicted by the code|0 document/);
});

test('switching to a comparison closes the answer card', async t => {
  const { view, aside } = await openCard(t);
  view.receive({ type: 'unified', model: { ...modelFor([box('cb:api')]), comparison: { base: 'a', head: 'b' } },
    comparisonId: 1, comparisonKind: 'file', intent: { totals: {}, byBox: { 'cb:api': [contradictedEntry()] } } });
  assert.doesNotMatch(aside().text, /contradicted by the code/);
});

test('an agent answer, a level change and an opened scope close the answer card', async t => {
  let ui = await openCard(t);
  ui.view.receive({ type: 'agent-focus', focus: { nodes: ['cb:web'], summary: 'Look here.', analysisFingerprint: 'a', modelFingerprint: 'm' } });
  assert.doesNotMatch(ui.aside().text, /Contradiction|contradicted by the code/);
  assert.match(ui.aside().text, /Look here\./);
  ui = await openCard(t, [box('cb:api', ['cb:kid']), box('cb:kid', [], 'cb:api'), box('cb:web')]);
  byLabel(ui.container, 'Expand cb:api').dispatch('click');
  await ui.settled();
  ui.view.showContradictions('cb:api');
  assert.match(ui.aside().text, /contradicted by the code/);
  byText(ui.container.querySelector('.unified-breadcrumb'), 'Repository').dispatch('click');
  assert.doesNotMatch(ui.aside().text, /contradicted by the code/);
  byLabel(ui.container, 'Expand cb:api').dispatch('click');
  await ui.settled();
  ui.view.showContradictions('cb:api');
  byLabel(ui.container, 'Open cb:api as root').dispatch('click');
  await ui.settled();
  assert.doesNotMatch(ui.aside().text, /contradicted by the code/);
});

test('the project-wide card offers Back to map, a box card Back to box', () => {
  assert.ok(byText(inspector({ contradiction: {}, intent: { byBox: {} } }), 'Back to map'));
  assert.ok(byText(inspector({ contradiction: { box: 'cb:api' }, intent: { byBox: {} } }), 'Back to box'));
});

// One-page answer: Answer, Why, Step through, Check and Ask.
async function answerPage(t, extra = {}) {
  const web = webview({ t });
  const nodes = [box('App'), box('Api'), box('Store')];
  web.view.receive({ type: 'unified', model: modelFor(nodes), analysisFingerprint: 'a', modelFingerprint: 'm' });
  await web.settled();
  const facts = [1, 2, 3].map(i => ({ id: 'f' + i, kind: 'box', text: 'Fact text ' + i, refs: ['App'] }));
  const steps = [{ text: 'A person opens the App.', boxes: ['App'], refs: ['f1'], ai: true },
    { text: 'The App calls the Api.', boxes: ['App', 'Api'], refs: ['f1', 'f2'], ai: true },
    { text: 'The Api reads the Store.', boxes: ['Api', 'Store'], refs: ['f3'], ai: true }];
  web.view.receive(explainResult(JSON.stringify([null, null, []]), { facts, requestKey: 'ab12'.repeat(16), steps,
    eli5: [{ text: 'People use the App.', refs: ['f1'], ai: true }],
    sentences: [{ text: 'First thing.', refs: ['f1'], ai: true }, { text: 'Second thing.', refs: ['f2'], ai: true }],
    gaps: [{ text: 'Nothing shows it works.', refs: ['f1'], ai: true }], ...extra }));
  const page = () => web.container.querySelector('.unified-explain');
  const classes = () => Object.fromEntries(['App', 'Api', 'Store'].map(id => {
    const list = currentCard(web.container, id).className.split(' ');
    return [id, list.includes('unified-step-lit') ? 'lit' : list.includes('unified-step-dim') ? 'dim' : 'none'];
  }));
  // Step through floats over the map in its own dock.
  const dock = () => web.container.querySelector('.unified-step-dock');
  const control = name => byLabel(dock(), name);
  const counter = () => dock().querySelector('.unified-explain-counter').textContent;
  return { ...web, page, dock, classes, control, counter };
}

test('the answer page runs Answer, Why, Step through, Check, Ask and keeps proof links', async t => {
  const web = await answerPage(t);
  const text = web.page().text;
  const at = word => text.indexOf(word);
  assert.ok(at('People use the App.') >= 0 && at('People use the App.') < at('First thing.'));
  assert.ok(at('First thing.') < at('Not established by these facts'));
  assert.ok(at('Not established by these facts') < at('Copy question for your agent'));
  assert.match(web.dock().text, /Step through · 3 steps/);
  assert.doesNotMatch(text, /In short/);
  const why = web.page().querySelector('.unified-explain-why');
  assert.equal(why.tag, 'ol');
  assert.equal(why.find('li').length, 2);
  assert.equal(why.querySelectorAll('.unified-explain-ref').length, 2);
  assert.equal(web.page().querySelector('.unified-explain-eli5').querySelectorAll('.unified-explain-ref').length, 1);
  assert.match(web.page().querySelector('.unified-explain-check').text, /☐ Nothing shows it works\./);
  assert.equal(web.page().querySelector('.unified-explain-check').getAttribute('role'), 'list');
  assert.equal(web.page().querySelector('.unified-explain-box').getAttribute('aria-hidden'), 'true');
  assert.equal(web.counter(), '0 / 3');
});

test('an explanation without steps shows no Step through section', async t => {
  const web = await answerPage(t, { steps: undefined });
  assert.doesNotMatch(web.page().text, /Step through/);
  assert.equal(web.page().querySelector('.unified-explain-counter'), undefined);
  assert.ok(web.page().text.includes('Copy question for your agent'));
});

test('Next, Prev and the numbered chips move the step and light only its boxes on the map', async t => {
  const web = await answerPage(t);
  assert.deepEqual(web.classes(), { App: 'none', Api: 'none', Store: 'none' });
  web.control('Next step').dispatch('click');
  assert.equal(web.counter(), '1 / 3');
  assert.deepEqual(web.classes(), { App: 'lit', Api: 'dim', Store: 'dim' });
  assert.match(web.dock().querySelector('.unified-explain-step-text').text, /A person opens the App\./);
  web.control('Next step').dispatch('click');
  assert.equal(web.counter(), '2 / 3');
  assert.deepEqual(web.classes(), { App: 'lit', Api: 'lit', Store: 'dim' });
  assert.equal(web.dock().querySelector('.unified-explain-step-text').querySelectorAll('.unified-explain-ref').length, 2);
  web.control('Previous step').dispatch('click');
  assert.equal(web.counter(), '1 / 3');
  web.control('Go to step 3').dispatch('click');
  assert.equal(web.counter(), '3 / 3');
  assert.deepEqual(web.classes(), { App: 'dim', Api: 'lit', Store: 'lit' });
  assert.equal(web.control('Next step').disabled, true);
  assert.equal(web.dock().querySelector('.unified-explain-step-text').getAttribute('aria-live'), 'polite');
});

test('arrow keys on the step controls move between steps', async t => {
  const web = await answerPage(t);
  const group = web.dock().querySelector('.unified-explain-steps');
  let prevented = 0;
  const key = name => group.dispatch('keydown', { key: name, preventDefault: () => prevented++ });
  key('ArrowRight'); key('ArrowRight');
  assert.equal(web.counter(), '2 / 3');
  key('ArrowLeft');
  assert.equal(web.counter(), '1 / 3');
  key('Enter');
  assert.equal(prevented, 3);
});

test('Ask copies a question with the level, request key, current step, box IDs and fact IDs', async t => {
  const web = await answerPage(t);
  const copied = [];
  web.window.navigator = { clipboard: { writeText: async text => copied.push(text) } };
  web.control('Next step').dispatch('click');
  web.control('Next step').dispatch('click');
  const ask = byText(web.page(), 'Copy question for your agent');
  ask.dispatch('click');
  assert.notEqual(ask.textContent, 'Copied', 'not before the clipboard confirms');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(copied.length, 1);
  assert.match(copied[0], /Running system/);
  assert.ok(copied[0].includes('ab12'.repeat(16)));
  assert.match(copied[0], /The App calls the Api\./);
  assert.match(copied[0], /App, Api/);
  assert.match(copied[0], /f1, f2/);
  assert.match(copied[0], /Answer using get_level_facts and cite fact IDs\./);
  assert.equal(ask.textContent, 'Copied');
  assert.equal(web.page().querySelector('.unified-explain-copy-status').getAttribute('aria-live'), 'polite');
  assert.match(web.page().querySelector('.unified-explain-copy-status').textContent, /Copied/);
  assert.equal(ask.getAttribute('aria-label'), undefined);
  const [[id, timer]] = [...web.timers].filter(([, entry]) => entry.delay === 2000);
  assert.ok(id);
  timer.callback();
  assert.equal(ask.textContent, 'Copy question for your agent');
});

test('Ask works before any step is chosen', async t => {
  const web = await answerPage(t);
  const copied = [];
  web.window.navigator = { clipboard: { writeText: async text => copied.push(text) } };
  byText(web.page(), 'Copy question for your agent').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(copied[0], /Running system/);
  assert.doesNotMatch(copied[0], /Step:/);
});

test('Copy shows Copy failed when the clipboard is missing, throws or rejects, and a second click keeps its own 2 s reset', async t => {
  const web = await answerPage(t);
  const ask = () => web.page().find('button').find(b => /^Cop/.test(b.textContent) && b.className.includes('unified-explain-ask'));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  web.window.navigator = undefined;
  ask().dispatch('click');
  await settle();
  assert.equal(ask().textContent, 'Copy failed');
  web.window.navigator = { clipboard: { writeText: () => { throw new Error('denied'); } } };
  ask().dispatch('click');
  await settle();
  assert.equal(ask().textContent, 'Copy failed');
  web.window.navigator = { clipboard: { writeText: () => Promise.reject(new Error('denied')) } };
  ask().dispatch('click');
  await settle();
  assert.equal(ask().textContent, 'Copy failed');
  web.window.navigator = { clipboard: { writeText: async () => {} } };
  ask().dispatch('click');
  await settle();
  const resets = () => [...web.timers.values()].filter(entry => entry.delay === 2000);
  assert.equal(resets().length, 1);
  ask().dispatch('click');
  await settle();
  assert.equal(resets().length, 1, 'the first reset timer is replaced, not kept');
  currentCard(web.container, 'Api').querySelector('.unified-box-title').dispatch('click');
  assert.equal(resets().length, 0, 'a redraw clears the reset timer');
});

test('a CLI explanation without a valid request key leaves the key line out', async t => {
  const web = await answerPage(t, { requestKey: undefined });
  const copied = [];
  web.window.navigator = { clipboard: { writeText: async text => copied.push(text) } };
  byText(web.page(), 'Copy question for your agent').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(copied[0], /Request key: \[/);
  assert.match(copied[0], /Explain this level again in Alpha Architecture to get a request key\./);
});

const healthReport = (boxes, extra = {}) => ({ version: 1, score: 90, counts: { long: 0, cycles: 0, unused: 0, imports: 0 },
  boxes, files: {}, ...extra });
const zeroCounts = { long: 0, cycles: 0, unused: 0, imports: 0 };

test('no green dots anywhere: healthy boxes show nothing, boxes under 80 show amber or red warning triangles', async t => {
  const web = webview({ t });
  const model = modelFor([box('cb:good'), box('cb:warn'), box('cb:bad'), box('cb:none')]);
  web.view.receive({ type: 'unified', model, health: healthReport({
    good: { score: 80, counts: zeroCounts },
    warn: { score: 79, counts: { ...zeroCounts, long: 2 } },
    bad: { score: 49, counts: { ...zeroCounts, cycles: 1 } }
  }) });
  await web.settled();
  assert.equal(web.container.querySelector('.unified-health-dot'), undefined, 'no green or health dots anywhere');
  const flag = id => currentCard(web.container, id).querySelector('.unified-health-flag');
  assert.equal(flag('cb:good'), undefined, 'healthy box (>= 80) shows nothing');
  assert.ok(flag('cb:warn').classList.contains('unified-health-warn'));
  assert.ok(flag('cb:bad').classList.contains('unified-health-bad'));
  assert.match(flag('cb:warn').title, /Health 79\/100 · 2 functions over 150 lines/);
  assert.match(flag('cb:bad').title, /Health 49\/100 · 1 import loop between packages/);
  assert.equal(flag('cb:none'), undefined, 'a box the report does not know gets no flag');
});

test('the caption badge shows health ring and score without text issue counts, and details live in the Info panel fold', async t => {
  const web = webview({ t });
  const model = modelFor([box('cb:a')]);
  const badge = () => web.container.querySelector('.unified-glance-badge');
  web.view.receive({ type: 'unified', model, health: healthReport({}, { score: 72,
    counts: { long: 3, cycles: 1, unused: 12, imports: 0 } }) });
  await web.settled();
  assert.equal(web.container.querySelector('.unified-health-line'), undefined, 'old text health line is gone');
  assert.equal(web.container.querySelector('.unified-readiness-line'), undefined, 'old readiness text strip is gone');
  assert.equal(badge().hidden, false);
  assert.ok(badge().querySelector('.unified-health-ring').classList.contains('unified-health-warn'));
  assert.equal(badge().querySelector('.unified-glance-badge-score').textContent, '72');
  assert.equal(badge().title, 'Health 72/100 \u2014 3 functions over 150 lines, 1 import loop between packages, 12 functions nothing seems to call. Lower means harder to change safely.');
  // Details and counts live only inside the collapsed Health details fold in the Info panel.
  const panel = web.container.find('aside')[0];
  const card = panel.querySelector('.unified-glance-card');
  assert.doesNotMatch(card.text, /functions over 150 lines/);
  const fold = panel.querySelectorAll('.unified-panel-fold').find(el => /^Health details/.test(el.children[0].textContent));
  assert.ok(fold && !fold.open);
  assert.match(fold.text, /3 functions over 150 lines/);
  web.view.receive({ type: 'unified', model, health: healthReport({}, { score: 100, counts: zeroCounts }) });
  await web.settled();
  assert.ok(badge().querySelector('.unified-health-ring').classList.contains('unified-health-good'));
  assert.equal(badge().querySelector('.unified-glance-badge-score').textContent, '100');
  assert.equal(badge().title, 'Health 100/100 \u2014 no risk signs found. Lower means harder to change safely.');
});

test('the Health toggle hides warning triangles and caption health badge and is remembered', async t => {
  const remembered = [];
  const web = webview({ t, rememberHealth: on => remembered.push(on) });
  const model = modelFor([box('cb:frame', ['cb:kid']), box('cb:kid', [], 'cb:frame')]);
  web.view.receive({ type: 'unified', model, health: healthReport({
    frame: { score: 60, counts: { ...zeroCounts, long: 2 } }, kid: { score: 40, counts: { ...zeroCounts, imports: 1 } } }) });
  await web.settled();
  const toggle = byText(web.container, 'Hide health dots');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(web.container.querySelector('.unified-glance-badge').hidden, false);
  assert.equal(web.container.querySelector('.unified-glance-badge-score').textContent, '90');
  currentCard(web.container, 'cb:frame').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  assert.equal(currentCard(web.container, 'cb:kid').querySelector('.unified-health-dot'), undefined);
  assert.ok(currentCard(web.container, 'cb:kid').querySelector('.unified-health-flag'));
  toggle.dispatch('click');
  await web.settled();
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(toggle.textContent, 'Show health dots');
  assert.equal(currentCard(web.container, 'cb:kid').querySelector('.unified-health-flag'), undefined);
  assert.equal(web.container.querySelector('.unified-glance-badge').hidden, true);
  assert.deepEqual(remembered, [false]);
  toggle.dispatch('click');
  await web.settled();
  assert.ok(currentCard(web.container, 'cb:kid').querySelector('.unified-health-flag'));
  assert.deepEqual(remembered, [false, true]);
  const off = webview({ t, healthOn: false });
  off.view.receive({ type: 'unified', model, health: healthReport({ frame: { score: 60, counts: zeroCounts } }) });
  await off.settled();
  assert.equal(currentCard(off.container, 'cb:frame').querySelector('.unified-health-flag'), undefined);
  assert.equal(byText(off.container, 'Show health dots').getAttribute('aria-pressed'), 'false');
});

test('a box with no analysed files shows no dot on its card, and skipped files live in Health details', async t => {
  const web = webview({ t });
  const model = modelFor([box('cb:js'), box('cb:py')]);
  web.view.receive({ type: 'unified', model, health: healthReport({
    js: { score: 98, counts: zeroCounts }, py: { score: null, counts: zeroCounts } }, { score: 98,
    counts: { ...zeroCounts, unused: 1 }, skipped: Array.from({ length: 68 }, (_, i) => `py/f${i}.py`),
    skippedReasons: { 'not analysed: Python interpreter not found': 68 } }) });
  await web.settled();
  assert.equal(currentCard(web.container, 'cb:py').querySelector('.unified-health-dot'), undefined);
  assert.equal(currentCard(web.container, 'cb:py').querySelector('.unified-health-flag'), undefined);
  assert.equal(currentCard(web.container, 'cb:js').querySelector('.unified-health-dot'), undefined);
  assert.equal(currentCard(web.container, 'cb:js').querySelector('.unified-health-flag'), undefined);
  const panel = web.container.find('aside')[0];
  const fold = panel.querySelectorAll('.unified-panel-fold').find(el => /^Health details/.test(el.children[0].textContent));
  assert.match(fold.text, /68 files not analysed \(Python interpreter not found\)/);
  web.view.receive({ type: 'unified', model, health: healthReport({ py: { score: null, counts: zeroCounts } }, { score: null,
    counts: zeroCounts, skipped: ['py/a.py'], skippedReasons: { 'not analysed: Python interpreter not found': 1 } }) });
  await web.settled();
  const badge = web.container.querySelector('.unified-glance-badge');
  assert.ok(badge.querySelector('.unified-health-ring').classList.contains('unified-health-none'));
  assert.equal(badge.title, 'Health not available \u2014 click for details');
  assert.match(panel.querySelectorAll('.unified-panel-fold').find(el => /^Health details/.test(el.children[0].textContent)).text,
    /1 file not analysed \(Python interpreter not found\)/);
  assert.deepEqual(web.errors, []);
});

test('without a health report or readiness there are no dots, no badge and no toggle, and nothing throws', async t => {
  const web = webview({ t });
  web.view.receive({ type: 'unified', model: modelFor([box('cb:a')]), health: null });
  await web.settled();
  assert.equal(currentCard(web.container, 'cb:a').querySelector('.unified-health-dot'), undefined);
  assert.equal(web.container.querySelector('.unified-glance-badge').hidden, true);
  assert.equal((byText(web.container, 'Hide health dots') ?? byText(web.container, 'Show health dots'))?.hidden ?? true, true);
  assert.deepEqual(web.errors, []);
  web.view.receive({ type: 'unified', model: modelFor([box('cb:a')]) });
  await web.settled();
  assert.equal(web.container.querySelector('.unified-glance-badge').hidden, true);
});

test('the Info panel shows a small ring next to a box title under 100 and folds findings into Health details', () => {
  const opened = [];
  const finding = (check, line, text, file = 'src/api.js') => ({ check, severity: 'warn', file, line, text });
  const health = healthReport({ api: { score: 55, counts: { long: 1, cycles: 1, unused: 1, imports: 1 } } }, { files: {
    'src/api.js': { score: 55, findings: [finding('H4', 1, 'os imported but unused'), finding('H1', 10, 'handle is 180 lines'),
      finding('H3', 40, 'helper — possibly unused (no static caller found; dynamic calls are not seen)')] },
    'src/other.js': { score: 90, findings: [finding('H2', 2, 'a imports b imports a', 'src/other.js')] } } });
  const panel = inspector({ selected: 'cb:api', health, openCode: (file, line, side) => opened.push([file, line, side]) });
  assert.equal(panel.querySelector('.unified-info-title').textContent, 'Info');
  assert.equal(panel.querySelector('.unified-info-subject').textContent, 'API');
  const ring = panel.querySelector('.unified-box-title-row').querySelector('.unified-health-ring');
  assert.ok(ring);
  assert.equal(ring.getAttribute('width'), '32');
  assert.ok(ring.classList.contains('unified-health-warn'));
  assert.equal(ring.textContent, '55');
  const fold = panel.querySelectorAll('.unified-panel-fold').find(el => /^Health details/.test(el.children[0].textContent));
  assert.ok(fold && !fold.open, 'box findings live in a collapsed Health details fold');
  const headings = fold.querySelectorAll('.unified-doc-heading').map(item => item.textContent);
  assert.deepEqual(headings.filter(text => ['Long functions', 'Package cycles', 'Possibly unused', 'Unused imports'].includes(text)),
    ['Long functions', 'Possibly unused', 'Unused imports'], 'only this box files, in the fixed order');
  assert.match(fold.text, /Health 55/);
  assert.match(fold.text, /handle is 180 lines/);
  byText(panel, 'src/api.js:10').dispatch('click');
  assert.deepEqual(opened, [['src/api.js', 10, 'head']]);
  const perfect = inspector({ selected: 'cb:api', health: healthReport({ api: { score: 100, counts: zeroCounts } }) });
  assert.equal(perfect.querySelector('.unified-box-title-row'), undefined, 'score 100 box gets no ring');
  const none = inspector({ selected: 'cb:api', health: null });
  assert.equal(none.querySelectorAll('.unified-panel-fold').find(el => /^Health details/.test(el.children[0].textContent)), undefined);
});

const reportWith = (score, findings, extra = {}) => ({ version: 1, score, counts: zeroCounts, boxes: {},
  files: { 'src/api.js': { score, findings } }, ...extra });
const found = (check, line, text, symbol) => ({ check, severity: 'warn', file: 'src/api.js', line, text, ...(symbol && { symbol }) });

test('compare shows base → head score and sign in the caption badge', async t => {
  const web = webview({ t });
  const model = { ...modelFor([box('cb:a')]), comparison: { base: 'main', head: 'feature' } };
  const badge = () => web.container.querySelector('.unified-glance-badge');
  const send = (base, head) => web.view.receive({ type: 'unified', model, comparisonId: 1, comparisonKind: 'git', health: { base, head } });
  send(reportWith(82, []), reportWith(76, []));
  await web.settled();
  assert.equal(badge().hidden, false);
  assert.equal(badge().title, 'Health 82 \u2192 76 (\u22126) \u2014 click for details');
  send(reportWith(70, []), reportWith(75, []));
  await web.settled();
  assert.equal(badge().title, 'Health 70 \u2192 75 (+5) \u2014 click for details');
  send(reportWith(70, []), reportWith(70, []));
  await web.settled();
  assert.equal(badge().title, 'Health 70 \u2192 70 (no change) \u2014 click for details');
  send(null, reportWith(70, []));
  await web.settled();
  assert.equal(badge().hidden, true, 'no delta when a side has no report');
});

test('new findings are only those absent on base', () => {
  const base = reportWith(80, [found('H1', 10, 'old long', 'handle'), found('H4', 3, 'os unused')]);
  const head = reportWith(70, [found('H1', 55, 'old long moved', 'handle'), found('H4', 3, 'os unused'),
    found('H1', 90, 'new long', 'build'), found('H4', 7, 'json unused')]);
  const panel = inspector({ selected: 'cb:api', model: { nodes: [{ id: 'cb:api', title: 'API', files: ['src/api.js'] }], comparison: { base: 'main', head: 'feature' } },
    compareHealth: { base, head } });
  assert.ok(panel.querySelectorAll('.unified-panel-heading').some(item => item.textContent === 'New on feature'));
  assert.match(panel.text, /new long/);
  assert.match(panel.text, /json unused/);
  assert.doesNotMatch(panel.text, /old long/);
  assert.doesNotMatch(panel.text, /os unused/);
  const many = reportWith(40, Array.from({ length: 13 }, (_, index) => found('H4', 100 + index, 'extra ' + index)));
  const capped = inspector({ selected: 'cb:api', model: { nodes: [{ id: 'cb:api', title: 'API', files: ['src/api.js'] }], comparison: { base: 'main', head: 'feature' } },
    compareHealth: { base: reportWith(90, []), head: many } });
  assert.equal(capped.querySelectorAll('.unified-doc-claim').length, 10);
  assert.match(capped.text, /and 3 more/);
  const missing = inspector({ selected: 'cb:api', model: { nodes: [{ id: 'cb:api', title: 'API', files: ['src/api.js'] }], comparison: { base: 'main', head: 'feature' } },
    compareHealth: { base: null, head: many } });
  assert.ok(!missing.querySelectorAll('.unified-panel-heading').some(item => /^New on/.test(item.textContent)));
});

// --- file and symbol levels as call flows -------------------------------------------------------
const flowMethods = [
  ['handle', 'handle', 'svc/api.py', 3, 8, 'FUNCTION'],
  ['Engine', 'Engine', 'svc/core.py', 1, 30, 'CLASS'],
  ['Engine.run', 'Engine.run', 'svc/core.py', 5, 15, 'METHOD'],
  ['helper', 'helper', 'svc/core.py', 32, 40, 'FUNCTION'],
  ['save', 'save', 'svc/store.py', 1, 9, 'FUNCTION'],
  ['tidy', 'tidy', 'svc/util.py', 1, 4, 'FUNCTION'],
  ['get', 'get', 'db/repo.py', 1, 5, 'FUNCTION']
];
const flowGraph = { methods: flowMethods, edges: [['handle', 'Engine.run', 5], ['Engine.run', 'save', 10], ['Engine.run', 'get', 12],
  ['Engine.run', 'helper', 13], ['save', 'Engine.run', 4]] };
const flowEntries = { entries: [{ id: 'route:svc/api.py:3', kind: 'route', name: 'POST /run', file: 'svc/api.py', line: 3 }], paths: [] };
function flowModel({ withService = true } = {}) {
  const app = { ...box('cb:app', withService ? ['cb:svc', 'cb:db'] : ['cb:db']), title: 'App',
    files: ['svc/api.py', 'svc/core.py', 'svc/store.py', 'svc/util.py', 'db/repo.py'] };
  const svc = { ...box('cb:svc', [], 'cb:app'), title: 'Service', files: ['svc/api.py', 'svc/core.py', 'svc/store.py', 'svc/util.py'],
    methods: ['handle', 'Engine', 'Engine.run', 'helper', 'save', 'tidy'] };
  const db = { ...box('cb:db', [], 'cb:app'), title: 'Database', files: ['db/repo.py'], methods: ['get'] };
  return modelFor(withService ? [app, svc, db] : [app, db]);
}
const crumb = (container, text) => container.querySelector('.unified-breadcrumb').find('button').find(item => item.textContent === text);
const flowNodes = container => container.querySelector('.unified-flow').querySelectorAll('.unified-flow-node')
  .map(node => [node.querySelector('.unified-flow-title').textContent, node.querySelector('.unified-flow-step')?.textContent]);

test('leaf + opens the file flow, file + opens the symbol flow, breadcrumb goes back', async t => {
  const web = webview({ t });
  const health = healthReport({}, { files: { 'svc/core.py': { score: 60,
    findings: [{ check: 'H1', file: 'svc/core.py', line: 5, text: 'Engine.run has 160 lines' }] } } });
  web.view.receive({ type: 'unified', model: flowModel(), flows: flowEntries, callGraph: flowGraph, health });
  await web.settled();
  currentCard(web.container, 'cb:app').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  assert.equal(byLabel(web.container, 'Open the files of App'), undefined, 'a box with parts opens in place as before');
  byLabel(web.container, 'Open the files of Service').dispatch('click');
  const area = web.container.querySelector('.unified-flow');
  assert.equal(area.hidden, false);
  assert.deepEqual(flowNodes(web.container), [['api.py', '1'], ['core.py', '2'], ['store.py', '3'], ['Database', undefined]]);
  assert.ok(area.querySelectorAll('.unified-flow-node').at(-1).classList.contains('is-stub'));
  assert.equal(area.querySelectorAll('.unified-flow-edge').length, 4, 'a call inside one file is not drawn at the file level');
  assert.equal(area.querySelectorAll('.is-back').length, 1);
  assert.deepEqual(area.querySelectorAll('.unified-flow-label').map(label => label.textContent),
    ['1 · Engine.run', '2 · save', '3 · get', '4 · Engine.run']);
  assert.match(area.querySelector('.unified-flow-unreached').text, /util\.py/);
  assert.deepEqual(crumbTexts(web.container), ['Repository', 'App', 'Service']);
  assert.match(web.container.querySelector('.unified-caption').textContent, /Files of Service in call order from its entry points/);

  byLabel(web.container, 'Open the symbols of core.py').dispatch('click');
  assert.deepEqual(crumbTexts(web.container), ['Repository', 'App', 'Service', 'core.py']);
  assert.deepEqual(flowNodes(web.container).filter(([, step]) => step).map(([title]) => title).sort(), ['Engine', 'helper']);
  assert.match(web.container.querySelector('.unified-glance-badge').title, /^Health 60\/100 \u2014 .*Lower means harder to change safely\.$/);
  const engine = web.container.querySelector('.unified-flow').querySelectorAll('.unified-flow-node')
    .find(node => node.querySelector('.unified-flow-title').textContent === 'Engine');
  engine.querySelector('.unified-flow-title').dispatch('click');
  const panel = web.container.find('aside')[0];
  assert.match(panel.text, /svc\/core\.py:1/);
  assert.match(panel.text, /Engine\.run has 160 lines/);

  crumb(web.container, 'Service').dispatch('click');
  assert.deepEqual(crumbTexts(web.container), ['Repository', 'App', 'Service']);
  assert.equal(flowNodes(web.container)[0][0], 'api.py');
  crumb(web.container, 'App').dispatch('click');
  await web.settled();
  assert.equal(web.container.querySelector('.unified-flow').hidden, true);
  assert.ok(currentCard(web.container, 'cb:svc'), 'back on the box level');
  assert.deepEqual(web.errors, []);
});

test('the open flow survives a refresh, falls back to the nearest box, and needs flows', async t => {
  const web = webview({ t });
  const message = { type: 'unified', model: flowModel(), flows: flowEntries, callGraph: flowGraph };
  web.view.receive(message);
  await web.settled();
  currentCard(web.container, 'cb:app').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  byLabel(web.container, 'Open the files of Service').dispatch('click');
  byLabel(web.container, 'Open the symbols of core.py').dispatch('click');
  web.flushTimers();
  assert.deepEqual({ ...web.sent.filter(item => item.type === 'unified-view-state').at(-1).data.state.flow },
    { box: 'cb:svc', file: 'svc/core.py' });
  web.view.receive({ ...message, model: flowModel() });
  assert.deepEqual(crumbTexts(web.container), ['Repository', 'App', 'Service', 'core.py'], 'same box after a refresh');
  web.view.receive({ ...message, model: flowModel({ withService: false }) });
  await web.settled();
  assert.equal(web.container.querySelector('.unified-flow').hidden, true);
  assert.deepEqual(web.selections.at(-1), ['cb:app'], 'the nearest existing box is selected');
  web.view.receive({ type: 'unified', model: flowModel(), flows: null, callGraph: null });
  await web.settled();
  assert.equal(byLabel(web.container, 'Open the files of Service'), undefined, 'no flow levels without flows');
  assert.deepEqual(web.errors, []);
  // A reopened tab brings the saved flow back.
  const reopened = webview({ t });
  reopened.view.receive({ ...message, viewState: { expanded: [], scope: null, selected: [], edgeMode: 'focused', showReferences: false,
    flow: { box: 'cb:svc', file: 'svc/core.py' } } });
  assert.deepEqual(crumbTexts(reopened.container), ['Repository', 'App', 'Service', 'core.py']);
});

test('a box level with 15 boxes draws 12 and lists the other 3 as "3 more" in the inspector', async t => {
  const web = webview({ t });
  const nodes = Array.from({ length: 15 }, (_, i) => ({ ...box(`cb:b${String(i).padStart(2, '0')}`), title: `Box ${i}`,
    files: Array.from({ length: 15 - i }, (_, k) => `b${i}/f${k}.py`) }));
  web.view.receive({ type: 'unified', model: modelFor(nodes) });
  await web.settled();
  const drawn = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card').map(card => card.dataset.node);
  assert.equal(drawn.length, 12);
  assert.ok(!drawn.includes('cb:b14'), 'the smallest boxes are grouped');
  const panel = web.container.find('aside')[0];
  assert.match(panel.text, /3 more on this level/);
  byText(web.container, 'Box 14').dispatch('click');
  await web.settled();
  const after = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card').map(card => card.dataset.node);
  assert.equal(after.length, 12);
  assert.ok(after.includes('cb:b14'), 'a selected box is drawn');
  assert.ok(web.container.find('button').every(item => !/\+\d/.test(item.textContent ?? '')), 'no "+N" in a title');
});

test('names with markup stay text in the box view and the flow drawing; a flow level disables zoom and counts no stubs', async t => {
  const web = webview({ t });
  const evil = '<img src=x onerror=alert(1)>';
  const model = flowModel();
  model.nodes.find(node => node.id === 'cb:svc').title = evil;
  const graph = { ...flowGraph, methods: flowGraph.methods.map(row => row[0] === 'Engine.run' ? [row[0], evil, ...row.slice(2)] : row) };
  web.view.receive({ type: 'unified', model, flows: flowEntries, callGraph: graph });
  await web.settled();
  currentCard(web.container, 'cb:app').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  const title = currentCard(web.container, 'cb:svc').querySelector('.unified-box-title');
  assert.equal(title.textContent, evil);
  assert.equal(title.innerHTML, undefined, 'set as text, never as markup');
  byLabel(web.container, `Open the files of ${evil}`).dispatch('click');
  const label = web.container.querySelector('.unified-flow').querySelectorAll('.unified-flow-label')[0];
  assert.equal(label.textContent.startsWith('1 · <img src=x onerror'), true);
  assert.equal(label.innerHTML, undefined);
  assert.ok(!fs.readFileSync(require.resolve('../media/unified-view.js'), 'utf8').includes('innerHTML'));
  for (const name of ['Zoom in', 'Zoom out', 'Fit']) assert.equal(byLabel(web.container, name).disabled, true, name);
  // The drawn files api.py, core.py and store.py count; the Database stub does not.
  assert.equal(web.container.querySelector('.unified-legend-count').textContent, '3');
  crumb(web.container, 'App').dispatch('click');
  await web.settled();
  for (const name of ['Zoom in', 'Zoom out', 'Fit']) assert.equal(byLabel(web.container, name).disabled, false, name);
});

test('at-a-glance card renders health ring, three readiness segments with layer toggles, caption badge, and docs caveat', async t => {
  const web = webview({ t });
  const model = modelFor([box('cb:a')]);
  const health = healthReport({}, { score: 98, counts: { long: 1, cycles: 0, unused: 0, imports: 0 } });
  const readiness = {
    version: 1,
    layers: [
      { id: 'code', label: 'Code + docstrings', status: 'ok', evidence: { sourceFiles: 4, documentedFiles: 3, ratio: 0.75, examples: ['src/a.js'] }, hint: 'Add docstrings to public functions; the map uses them as intent.' },
      { id: 'docs', label: 'Docs + git', status: 'missing', evidence: { intentDocs: 0, harness: [], commits: 0, examples: [], note: 'not a git repository' }, hint: 'Write down what the code is for: a README section per module, or a spec-first workflow such as SpecKit.' },
      { id: 'tests', label: 'Tests', status: 'thin', evidence: { testFiles: 1, sourceFiles: 10, ratio: 0.1, examples: ['test/a.test.js'] }, hint: 'Add tests; the map uses them as proof that a box does what its docs claim.' }
    ],
    outcome: 'poor',
    readingOrder: [
      { file: '.specify/memory/constitution.md', kind: 'rules', harness: 'speckit' },
      { file: 'specs/001/spec.md', kind: 'spec', harness: 'speckit' },
      { file: 'specs/001/plan.md', kind: 'plan', harness: 'speckit' },
      { file: 'README.md', kind: 'readme', harness: null }
    ]
  };
  web.view.receive({ type: 'unified', model, health, readiness });
  await web.settled();

  // Caption badge replaces both the old health line and the old readiness strip.
  assert.equal(web.container.querySelector('.unified-health-line'), undefined);
  assert.equal(web.container.querySelector('.unified-readiness-line'), undefined);
  assert.equal(web.container.querySelector('.unified-readiness-panel'), undefined);
  const badge = web.container.querySelector('.unified-glance-badge');
  assert.ok(badge && !badge.hidden);
  assert.match(badge.title, /^Health 98\/100 \u2014 .*Lower means harder to change safely\. \u00b7 Readiness: Code \u2713 Docs \u2717 Tests ~ \u2014 click for details$/);
  assert.equal(badge.querySelector('.unified-health-ring').getAttribute('width'), '16');
  const dots = badge.querySelectorAll('.unified-readiness-dot');
  assert.equal(dots.length, 3);
  assert.ok(dots[0].classList.contains('unified-readiness-ok'));
  assert.ok(dots[1].classList.contains('unified-readiness-missing'));
  assert.ok(dots[2].classList.contains('unified-readiness-thin'));

  // Clicking the badge focuses the at-a-glance card without changing selection.
  const panel = web.container.find('aside')[0];
  const card = panel.querySelector('.unified-glance-card');
  assert.ok(card);
  const beforeSelections = web.selections.length;
  badge.dispatch('click');
  assert.equal(card.focused, true);
  assert.equal(web.selections.length, beforeSelections);

  // Health ring in the at-a-glance card: 56px, band class, score in centre, Health label, no issue counts.
  const ring = card.querySelector('.unified-health-ring');
  assert.equal(ring.getAttribute('width'), '56');
  assert.ok(ring.classList.contains('unified-health-good'));
  assert.equal(ring.textContent, '98');
  assert.match(card.querySelector('.unified-glance-health').text, /Health/);
  assert.doesNotMatch(card.text, /function over 150 lines/);

  // Readiness bar: three segments with status classes and outcome word.
  const segments = card.querySelectorAll('.unified-readiness-segment');
  assert.equal(segments.length, 3);
  assert.ok(segments[0].classList.contains('unified-readiness-ok'));
  assert.ok(segments[1].classList.contains('unified-readiness-missing'));
  assert.ok(segments[2].classList.contains('unified-readiness-thin'));
  assert.equal(card.querySelector('.unified-readiness-outcome').textContent, 'poor');

  // Detail starts hidden; clicking a segment toggles only that layer's detail.
  const detail = card.querySelector('.unified-readiness-detail');
  assert.equal(detail.hidden, true);
  segments[0].dispatch('click');
  assert.equal(detail.hidden, false);
  assert.match(detail.textContent, /3\/4 source files documented/);
  assert.doesNotMatch(detail.textContent, /Add docstrings/, 'ok layer shows no hint');
  assert.doesNotMatch(detail.textContent, /Read first/, 'reading order only in Docs detail');

  // Clicking Docs switches to Docs detail with evidence, hint, and reading order.
  segments[1].dispatch('click');
  assert.equal(detail.hidden, false);
  assert.match(detail.textContent, /not a git repository/);
  assert.match(detail.textContent, /SpecKit/);
  assert.match(detail.textContent, /Read first: \.specify\/memory\/constitution\.md, specs\/001\/spec\.md, specs\/001\/plan\.md \(\+1 more\)/);

  // Clicking Docs again collapses the detail.
  segments[1].dispatch('click');
  assert.equal(detail.hidden, true);

  // Docs caveat stays in the level caption.
  const caption = web.container.querySelector('.unified-caption');
  assert.equal(caption.textContent, 'No docs found — box names and descriptions are guessed from code.');
  const thin = {
    ...readiness,
    layers: readiness.layers.map(l => l.id === 'docs' ? { ...l, status: 'thin', evidence: { intentDocs: 1, harness: [], commits: 4, examples: ['README.md'] } } : l),
    outcome: 'partial'
  };
  web.view.receive({ type: 'unified', model, health, readiness: thin });
  await web.settled();
  assert.equal(caption.textContent, 'Few docs found — some names are guessed from code.');
});

test('repository description clamps to 3 lines with a More/Less toggle and New on head is folded', () => {
  const longDesc = 'This repository coordinates architecture analysis, documentation verification, and change tracking across multiple languages and services with deterministic static facts and optional summaries.';
  const base = reportWith(80, []);
  const head = reportWith(70, [found('H1', 10, 'new long', 'build')]);
  const panel = inspector({
    model: { nodes: [], description: longDesc, comparison: { base: 'main', head: 'feature' } },
    compareHealth: { base, head }
  });
  const text = panel.querySelector('.unified-desc-text');
  const toggle = panel.querySelector('.unified-desc-toggle');
  assert.ok(text.classList.contains('is-clamped'));
  assert.equal(toggle.textContent, 'More');
  toggle.dispatch('click');
  assert.ok(!text.classList.contains('is-clamped'));
  assert.equal(toggle.textContent, 'Less');
  toggle.dispatch('click');
  assert.ok(text.classList.contains('is-clamped'));
  assert.equal(toggle.textContent, 'More');
  const freshFold = panel.querySelectorAll('.unified-panel-fold').find(el => /^New on feature/.test(el.children[0].textContent));
  assert.ok(freshFold && !freshFold.open);
  assert.equal(freshFold.children[0].textContent, 'New on feature · 1');
});

test('SampleLib unified payload renders on wide and narrow viewports without throwing', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-unified-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => {}, showWarningMessage() {}, showQuickPick: async () => {} }
  };
  const tab = createUnifiedTab({ vscode, root, post: message => posted.push(message), runNative: async () => {}, buildRuntime: async () => null });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = posted.find(item => item.type === 'unified');
  assert.ok(message, 'unified-tab publishes a unified message for SampleLib');
  assert.equal(message.model.nodes.length, 4);
  assert.equal(message.readiness.outcome, 'poor');

  for (const width of [1000, 540]) {
    const web = webview({ t, map: true, width });
    web.window.dispatch('message', { data: structuredClone(message) });
    await web.settled();
    assert.deepEqual(web.errors, []);
    // SampleLib has missing docs, so it defaults to Structural (1 collapsed `src` folder card); Semantic shows the 4 boxes.
    assert.equal(web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card').length, 1);
    const card = web.container.querySelector('.unified-glance-card');
    assert.ok(card, `glance card renders at width ${width}`);
    assert.equal(card.querySelector('.unified-health-ring').textContent, '92');
    assert.equal(card.querySelector('.unified-readiness-outcome').textContent, 'poor');
    web.container.querySelector('.unified-perspective-switch').dispatch('click');
    await web.settled();
    assert.equal(web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card').length, 4);
  }
});

test('a render failure shows a plain error message with the error text instead of a blank tab', t => {
  const error = new Error('Layout graph exploded');
  const web = webview({ t, renderError: error });
  receiveModel(web.view, modelFor([box('Leaf')]));
  const notice = web.container.querySelector('.unified-fallback');
  assert.ok(notice, 'shows a fallback notice instead of a blank tab');
  assert.match(notice.textContent, /Layout graph exploded/);
  assert.equal(notice.find('p')[0].getAttribute('role'), 'alert');
  assert.deepEqual(web.errors, [['Could not display the architecture map.', error]]);
});

test('perspective toggle defaults to Structural when docs are missing, persists, and renders folder/file structure without AI text', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-struct-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => {}, showWarningMessage() {}, showQuickPick: async () => {} }
  };
  const tab = createUnifiedTab({ vscode, root, post: message => posted.push(message), runNative: async () => {}, buildRuntime: async () => null });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = posted.find(item => item.type === 'unified');
  assert.ok(message?.structural, 'SampleLib unified payload includes structural model');
  // Add a sample docstring on demohub.py to verify Info panel rendering.
  const chNode = message.structural.nodes.find(n => n.path === 'src/demohub.py');
  chNode.docstring = 'Public DemoHub facade for connecting and controlling BLE hubs.';

  const web = webview({ t, map: true, width: 1000 });
  web.window.dispatch('message', { data: structuredClone(message) });
  await web.settled();

  // Default perspective is Structure (aria-checked="false") because docs layer is missing.
  const toggleSwitch = web.container.querySelector('.unified-perspective-switch');
  assert.ok(toggleSwitch, 'perspective switch exists');
  assert.equal(toggleSwitch.getAttribute('role'), 'switch');
  assert.equal(toggleSwitch.getAttribute('aria-checked'), 'false');
  assert.equal(web.container.querySelector('.unified-perspective-btn'), undefined, 'old two-button group is gone');
  assert.match(toggleSwitch.getAttribute('aria-label'), /Structure.*Meaning/);
  assert.equal(toggleSwitch.querySelector('.unified-switch-mode').textContent, 'Structure', 'the current mode is named beside the switch');
  assert.equal(
    web.container.querySelector('.unified-caption').textContent,
    'No docs found — showing the code structure. Switch to Meaning for guessed groupings.'
  );
  // Structural starts with depth-1 folder collapsed: 1 `src` container, no Semantic AI box titles.
  const cards = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dataset.node, 'dir:src');
  assert.doesNotMatch(web.container.textContent, /Light \(light\.py\)/);

  // Expand `src` in place: 1 folder ("10 files" only) + 10 peer file nodes (docstring, no `in N · out M`, no edge badges until hover).
  cards[0].querySelector('.unified-expand').dispatch('click');
  await web.settled();
  const expandedCards = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card');
  assert.equal(expandedCards.length, 11);
  const srcCard = expandedCards.find(c => c.dataset.node === 'dir:src');
  assert.match(srcCard.textContent, /10 files/);
  assert.doesNotMatch(srcCard.textContent, /in \d+ · out \d+/);
  const demohubCard = expandedCards.find(c => c.dataset.node === 'file:src/demohub.py');
  assert.ok(demohubCard, 'demohub.py file card rendered');
  assert.doesNotMatch(demohubCard.textContent, /in \d+ · out \d+/);
  assert.match(demohubCard.textContent, /Public DemoHub facade/);
  assert.equal(web.container.querySelector('.unified-overlay').querySelectorAll('.unified-edge-badge').length,
    web.container.querySelector('.unified-overlay').querySelectorAll('.unified-structural-pill').length, 'only label pills sit on the edges');
  assert.equal(web.container.querySelector('.unified-health-dot'), undefined);

  // Clicking a file opens it and shows docstring, symbols with lines, imports, imported-by in Info panel.
  demohubCard.querySelector('.unified-box-title').dispatch('click');
  const openMsg = web.messages.find(m => m.type === 'unified-open-code' && m.file === 'src/demohub.py');
  assert.ok(openMsg, 'clicking a file in Structural opens it');
  const panelText = web.container.querySelector('.unified-panel').textContent;
  assert.match(panelText, /Public DemoHub facade/);
  assert.match(panelText, /DemoHub\.connect/);
  assert.match(panelText, /demo_transport\.py/);

  // Switching to Meaning via the switch persists view state and renders the 4 Meaning boxes.
  toggleSwitch.dispatch('click');
  await web.settled();
  assert.equal(toggleSwitch.getAttribute('aria-checked'), 'true');
  assert.equal(web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card').length, 4);
  const stateMsg = web.messages.filter(m => m.type === 'unified-view-state').at(-1);
  assert.equal(stateMsg?.state?.perspective, 'semantic');
  // Keyboard ArrowLeft returns to Structure.
  toggleSwitch.dispatch('keydown', { key: 'ArrowLeft' });
  await web.settled();
  assert.equal(toggleSwitch.getAttribute('aria-checked'), 'false');
});

test('Trace picker lists symbols with entries first and renders file-lifeline sequence in both perspectives', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-trace-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => {}, showWarningMessage() {}, showQuickPick: async () => {} }
  };
  const tab = createUnifiedTab({ vscode, root, post: message => posted.push(message), runNative: async () => {}, buildRuntime: async () => null });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = posted.find(item => item.type === 'unified');

  const web = webview({ t, map: true, width: 1000 });
  web.window.dispatch('message', { data: structuredClone(message) });
  await web.settled();

  const traceInput = web.container.querySelector('.unified-dock').querySelector('.unified-trace-search');
  assert.ok(traceInput && !traceInput.disabled, 'the dock search is usable in Structural');
  traceInput.dispatch('focus');
  const picker = web.container.querySelector('.unified-trace-picker');
  assert.ok(picker && !picker.hidden, 'Trace picker opens');
  const firstRow = picker.querySelector('.unified-trace-item');
  assert.ok(firstRow, 'Trace picker lists candidates');
  assert.match(firstRow.textContent, /DemoHub/);

  // Filter for DemoHub.connect and pick it.
  const search = traceInput;
  search.value = 'DemoHub.connect';
  search.dispatch('input');
  const connectBtn = picker.querySelectorAll('.unified-trace-item').find(el => el.textContent.includes('DemoHub.connect'));
  assert.ok(connectBtn, 'DemoHub.connect appears in filtered trace list');
  connectBtn.dispatch('click');

  const flowArea = web.container.querySelector('.unified-flow');
  assert.equal(flowArea.hidden, false, 'sequence view is shown');
  const lifelines = flowArea.querySelectorAll('.unified-flow-lifeline');
  assert.ok(lifelines.length >= 2, 'sequence diagram renders file lifelines');
  assert.match(web.container.querySelector('.unified-caption').textContent, /DemoHub\.connect/);

  // Perspective switch is hidden while a sequence is shown.
  assert.equal(web.container.querySelector('.unified-perspective').hidden, true);
  // Returning via breadcrumb goes back to map, and Trace… also works in Meaning.
  web.container.querySelector('.unified-breadcrumb').find('button')[0].dispatch('click');
  await web.settled();
  assert.equal(flowArea.hidden, true);
  assert.equal(web.container.querySelector('.unified-perspective').hidden, false);
  web.container.querySelector('.unified-perspective-switch').dispatch('click');
  await web.settled();
  assert.equal(traceInput.disabled, false, 'the dock search is also usable in Semantic');
});

test('Features rail lists the top 5 features with evidence marks, search above 8,  Show all, collapse, sequence header, Back to map, and empty state', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-rail-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => ({}), showWarningMessage: async () => undefined }
  };
  const { createUnifiedTab } = require('../src/unified-tab.cjs');
  const tab = createUnifiedTab({
    vscode, root, post: message => posted.push(message),
    isVisible: () => true, isBusy: () => false, onAnalyze: async () => {},
    runNative: async () => ({})
  });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = posted.filter(m => m.type === 'unified').at(-1);
  assert.ok(Array.isArray(message.features) && message.features.length > 0);

  // Add extra synthetic features so we exceed 12 and exercise "Show all (N)".
  const extra = Array.from({ length: 14 }, (_, i) => ({
    ...message.features[0],
    id: `feature:extra-${i}`,
    name: `Extra action ${i + 1}`,
    description: `Used in example/extra_${i + 1}.py`,
    rank: 1
  }));
  const payload = { ...structuredClone(message), features: [...message.features, ...extra] };

  const web = webview({ t, map: true, width: 1100 });
  web.window.dispatch('message', { data: payload });
  await web.settled();

  const rail = web.container.querySelector('.unified-features-rail');
  assert.equal(rail.hidden, true, 'the rail belongs to the Meaning lens, so Structure hides it');
  await meaningLens(web);
  assert.ok(rail && !rail.hidden, 'features rail is visible');
  assert.match(rail.textContent, /What this code does/);
  assert.equal(rail.querySelectorAll('.unified-feature-row').length, 5, 'shows the top 5 by default');
  assert.equal(rail.querySelector('.unified-features-search').hidden, false, 'search appears above 8 features');
  assert.ok(rail.querySelectorAll('.unified-feature-evidence').length === 5);
  const showAllBtn = rail.querySelector('.unified-features-more');
  assert.ok(showAllBtn && showAllBtn.textContent.includes(`Show all (${payload.features.length})`));

  // Clicking Show all reveals all features.
  showAllBtn.dispatch('click');
  assert.equal(rail.querySelectorAll('.unified-feature-row').length, payload.features.length);

  // Search box filters the list.
  const search = rail.querySelector('.unified-features-search');
  search.value = 'Extra action 3';
  search.dispatch('input');
  assert.equal(rail.querySelectorAll('.unified-feature-row').length, 1);
  search.value = '';
  search.dispatch('input');

  // Clicking a feature opens its sequence diagram with the sequence header and Back to map.
  const firstRow = rail.querySelector('.unified-feature-row');
  assert.match(firstRow.querySelector('.unified-feature-evidence').textContent, /^(used in example|tested|—)$/);
  firstRow.dispatch('click');
  const flowArea = web.container.querySelector('.unified-flow');
  assert.equal(flowArea.hidden, false);
  const header = flowArea.querySelector('.unified-sequence-header');
  assert.ok(header, 'sequence header is rendered above the diagram');
  assert.ok(header.querySelector('.unified-sequence-entry'), 'entry symbol link is rendered');
  assert.match(header.querySelector('.unified-sequence-stats').textContent, /Steps \d+ · Files \d+/);
  const backBtn = flowArea.querySelector('.unified-back-to-map');
  assert.ok(backBtn && backBtn.textContent === 'Close');

  // Clicking the entry symbol opens the code.
  header.querySelector('.unified-sequence-entry').dispatch('click');
  assert.ok(web.messages.some(m => m.type === 'unified-open-code' && m.file === payload.features[0].file));

  // Back to map closes the sequence and restores the perspective switch.
  backBtn.dispatch('click');
  await web.settled();
  assert.equal(flowArea.hidden, true);
  assert.equal(web.container.querySelector('.unified-perspective').hidden, false);

  // Collapsing the rail toggles is-collapsed.
  const collapseBtn = rail.querySelector('.unified-features-toggle');
  collapseBtn.dispatch('click');
  assert.ok(rail.classList.contains('is-collapsed'));
  collapseBtn.dispatch('click');
  assert.ok(!rail.classList.contains('is-collapsed'));

  // Empty features state offers "Trace from a function…".
  web.window.dispatch('message', { data: { ...structuredClone(message), features: [] } });
  await web.settled();
  assert.match(rail.textContent, /No features found/i);
  const traceFallback = rail.querySelector('.unified-features-trace-btn');
  assert.ok(traceFallback && traceFallback.textContent.includes('Trace from a function'));
  traceFallback.dispatch('click');
  assert.equal(web.container.querySelector('.unified-trace-picker').hidden, false);
});

test('Info panel shows "Part of these features" first for selected files and boxes and opens the sequence with matching step highlighted', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-partof-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => ({}), showWarningMessage: async () => undefined }
  };
  const { createUnifiedTab } = require('../src/unified-tab.cjs');
  const tab = createUnifiedTab({
    vscode, root, post: message => posted.push(message),
    isVisible: () => true, isBusy: () => false, onAnalyze: async () => {},
    runNative: async () => ({})
  });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = posted.filter(m => m.type === 'unified').at(-1);

  const web = webview({ t, map: true, width: 1100 });
  web.window.dispatch('message', { data: structuredClone(message) });
  await web.settled();

  // Expand src folder and click src/demo_transport.py (touched by Connect and other features).
  const srcCard = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')[0];
  srcCard.querySelector('.unified-expand').dispatch('click');
  await web.settled();
  const transportCard = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')
    .find(c => c.dataset.node === 'file:src/demo_transport.py');
  assert.ok(transportCard, 'demo_transport.py card rendered');
  transportCard.querySelector('.unified-box-title').dispatch('click');

  const panel = web.container.querySelector('.unified-panel');
  const partOf = panel.querySelector('.unified-part-of-features');
  assert.ok(partOf, 'Info panel renders Part of these features section');
  assert.match(partOf.textContent, /Part of these features/);
  // Appears before Symbols list.
  const panelText = panel.textContent;
  assert.ok(panelText.indexOf('Part of these features') < panelText.indexOf('Symbols ('),
    'Part of these features should appear before Symbols');
  const firstFeatureLink = partOf.querySelector('.unified-feature-link');
  assert.ok(firstFeatureLink, 'clickable feature link is present');
  firstFeatureLink.dispatch('click');

  // Sequence diagram opens with src/demo_transport.py highlighted as picked.
  const flowArea = web.container.querySelector('.unified-flow');
  assert.equal(flowArea.hidden, false);
  const pickedNode = flowArea.querySelectorAll('.unified-flow-node').find(el => el.classList.contains('is-picked'));
  assert.ok(pickedNode && pickedNode.dataset.flowNode === 'file:src/demo_transport.py',
    'matching file node is highlighted in the sequence diagram');

  // Back to map, switch to Meaning, select a box and verify Part of these features is shown there too.
  flowArea.querySelector('.unified-back-to-map').dispatch('click');
  await web.settled();
  web.container.querySelector('.unified-perspective-switch').dispatch('click');
  await web.settled();
  const boxCard = web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')[0];
  boxCard.querySelector('.unified-box-title').dispatch('click');
  const boxPartOf = web.container.querySelector('.unified-panel').querySelector('.unified-part-of-features');
  assert.ok(boxPartOf && boxPartOf.querySelector('.unified-feature-link'),
    'Meaning box Info panel also shows Part of these features');
});

test('unified-show-feature opens the feature containing the cursor function or traces from it if none matches', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-cmd-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => ({}), showWarningMessage: async () => undefined }
  };
  const { createUnifiedTab } = require('../src/unified-tab.cjs');
  const tab = createUnifiedTab({
    vscode, root, post: message => posted.push(message),
    isVisible: () => true, isBusy: () => false, onAnalyze: async () => {},
    runNative: async () => ({})
  });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = posted.filter(m => m.type === 'unified').at(-1);

  const web = webview({ t, map: true, width: 1100 });
  web.window.dispatch('message', { data: structuredClone(message) });
  await web.settled();

  // Case 1: Cursor inside a method reached by a discovered feature opens that feature's sequence with step highlighted.
  const targetFeature = message.features[0];
  const reachedFile = targetFeature.files.find(f => f !== targetFeature.file) ?? targetFeature.file;
  const methodRow = message.callGraph.methods.find(m => m[2] === reachedFile && m[5] !== 'MODULE' && targetFeature.symbols.includes(m[0]));
  assert.ok(methodRow, 'found a reached method inside the feature');
  web.window.dispatch('message', { data: { type: 'unified-show-feature', file: reachedFile, line: methodRow[3] } });
  const flowArea = web.container.querySelector('.unified-flow');
  assert.equal(flowArea.hidden, false);
  const pickedNode = flowArea.querySelectorAll('.unified-flow-node').find(el => el.classList.contains('is-picked'));
  assert.ok(pickedNode && pickedNode.dataset.flowNode === `file:${reachedFile}`, 'highlights the matching file step');

  // Case 2: When no feature contains the function, traces directly from that function.
  const standalonePayload = { ...structuredClone(message), features: [] };
  web.window.dispatch('message', { data: standalonePayload });
  await web.settled();
  web.window.dispatch('message', { data: { type: 'unified-show-feature', file: methodRow[2], line: methodRow[3] } });
  assert.equal(flowArea.hidden, false);
  assert.match(flowArea.querySelector('.unified-sequence-header').textContent, new RegExp(methodRow[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('Structure cards: reveal in Explorer on select, role colour strip, one-liner, no Inside button, no fan numbers', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-lens-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => {}, showWarningMessage() {}, showQuickPick: async () => {} }
  };
  const tab = createUnifiedTab({ vscode, root, post: message => posted.push(message), runNative: async () => {}, buildRuntime: async () => null });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = structuredClone(posted.find(item => item.type === 'unified'));
  message.structural.nodes.find(n => n.path === 'src').description = 'The SampleLib source code.';
  const web = webview({ t, map: true, width: 1000 });
  web.window.dispatch('message', { data: message });
  await web.settled();
  const overlay = () => web.container.querySelector('.unified-overlay');
  const srcCard = overlay().querySelectorAll('.unified-card')[0];
  assert.match(srcCard.textContent, /The SampleLib source code\./);
  assert.match(srcCard.textContent, /10 files/);
  srcCard.querySelector('.unified-box-title').dispatch('click');
  assert.deepEqual(web.messages.filter(m => m.type === 'reveal-in-explorer').at(-1), { type: 'reveal-in-explorer', path: 'src' });
  srcCard.querySelector('.unified-expand').dispatch('click');
  await web.settled();
  const hub = overlay().querySelectorAll('.unified-card').find(c => c.dataset.node === 'file:src/demohub.py');
  hub.querySelector('.unified-box-title').dispatch('click');
  assert.deepEqual(web.messages.filter(m => m.type === 'reveal-in-explorer').at(-1), { type: 'reveal-in-explorer', path: 'src/demohub.py' });
  assert.equal(overlay().querySelectorAll('.unified-inside').length, 0, 'no Inside button is drawn over any card');
  assert.equal(hub.querySelector('.unified-structural-fan'), undefined, 'fan-in and fan-out moved into the passport');
  assert.equal(hub.dataset.role, 'entry');
  assert.ok(hub.querySelector('.unified-role-strip'), 'a coloured strip on the left edge');
  assert.ok(hub.querySelector('.unified-structural-meta').textContent.length > 0, 'a one-liner under the name');
  assert.equal(hub.querySelector('.unified-structural-meta').title, hub.querySelector('.unified-structural-meta').textContent, 'the full one-liner is the tooltip');
  assert.equal(overlay().querySelectorAll('.unified-card').find(c => c.dataset.node === 'file:src/errors.py').dataset.role, 'errors');
  assert.equal(overlay().querySelectorAll('.unified-card').find(c => c.dataset.node === 'file:src/hub_info.py').dataset.role, 'data');
  // The open folder is a dashed frame with a tag `src/ · 10 files`.
  const frame = overlay().querySelectorAll('.unified-card').find(c => c.dataset.node === 'dir:src');
  assert.ok(frame.classList.contains('unified-frame'));
  assert.equal(frame.querySelector('.unified-frame-tag').textContent.replace(/[−+]$/, ''), 'src/ · 10 files');
  // Double-clicking the file name opens Inside.
  hub.querySelector('.unified-box-title').dispatch('dblclick');
  assert.equal(web.messages.filter(m => m.type === 'file-anatomy').length, 0, 'no host round trip is needed');
  assert.equal(web.container.querySelector('.unified-flow').hidden, false);
  assert.ok(web.cy.edges().length > 0 && web.cy.edges().every(edge => edge.hasClass('unified-structural-edge')));
});

test('structure arrows: solid 1.6px grey, blue 2.4px on focus, 18% when dimmed, arrowheads at both ends when mutual', () => {
  const styles = graphStyle();
  const rule = selector => styles.find(item => item.selector === selector)?.style;
  assert.equal(rule('edge.unified-structural-edge')?.width, 'data(width)');
  assert.equal(rule('edge.unified-structural-edge')?.['arrow-scale'], 1.2);
  assert.equal(rule('edge')['arrow-scale'], 0.9);
  assert.equal(rule('edge.unified-structural-edge')?.opacity, 1);
  assert.equal(rule('edge.unified-structural-edge')?.['line-color'], '#8b8f96');
  assert.equal(rule('edge.unified-structural-edge.unified-active')?.width, 'data(activeWidth)');
  assert.equal(rule('edge.unified-structural-edge.unified-active')?.['line-color'], '#2563eb');
  assert.equal(rule('edge.unified-structural-edge.unified-active')?.opacity, 1);
  assert.equal(rule('edge.unified-structural-edge.unified-dim')?.opacity, 0.18);
  assert.equal(rule('edge.unified-structural-edge.unified-bidirectional')?.['source-arrow-shape'], 'triangle');
  const css = unifiedCss();
  assert.match(css, /--unified-kind-folder: #[0-9a-f]{6}/);
  assert.doesNotMatch(css, /\.unified-structural-fan \{/);
});

test('structure edge width is a flat 1.6px; the label carries the count', () => {
  const lib = require('../media/unified-view.js');
  assert.equal(lib.structuralEdgeWidth(1), 1.6);
  assert.equal(lib.structuralEdgeWidth(1000), 1.6);
  assert.ok(lib.structuralRenderWidth(1.6, 1) >= 1.6);
});

test('Structure map: labelled edges, click focus with fading, and the passport with Goes out / Comes in', async t => {
  const { web } = await samplelibPayload(t);
  const overlay = () => web.container.querySelector('.unified-overlay');
  const cardOf = id => overlay().querySelectorAll('.unified-card').find(c => c.dataset.node === id);
  cardOf('dir:src').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  // 10 edges at this level, so every edge shows its label pill, mutual ones merged.
  const pills = () => overlay().querySelectorAll('.unified-structural-pill');
  assert.equal(pills().length, web.cy.edges().length);
  assert.ok(pills().some(pill => / ×11$/.test(pill.textContent)));
  assert.ok(pills().some(pill => / ⇄ /.test(pill.textContent)), 'mutual calls are one edge with both names');
  assert.equal(web.cy.edges().filter(edge => edge.hasClass('unified-bidirectional')).length, 2, 'light and demo_motor each talk both ways with demohub');
  const legend = web.container.querySelector('.unified-legend-dock').querySelectorAll('.unified-legend-chip').map(chip => chip.textContent);
  assert.deepEqual(legend.slice(0, 5), ['entry 2', 'device 2', 'transport 2', 'data 3', 'errors 1'], legend.join('|'));
  assert.ok(!legend.some(chip => /^module /.test(chip)), 'no file is left as a plain module');
  // Click a card: unrelated cards and edges fade, its own edges are active.
  cardOf('file:src/errors.py').querySelector('.unified-box-title').dispatch('click');
  await web.settled();
  assert.ok(!cardOf('file:src/errors.py').classList.contains('unified-dim'));
  assert.ok(!cardOf('file:src/demohub.py').classList.contains('unified-dim'), 'its neighbour stays');
  assert.ok(cardOf('file:src/transport.py').classList.contains('unified-dim'), 'an unrelated file fades');
  const active = web.cy.edges().filter(edge => edge.hasClass('unified-active'));
  assert.equal(active.length, 1);
  assert.ok(web.cy.edges().filter(edge => !edge.hasClass('unified-active')).every(edge => edge.hasClass('unified-dim')));
  const panelText = web.container.find('aside')[0].text;
  assert.match(panelText, /errors\.py/);
  assert.match(panelText, /1 file uses it/);
  assert.match(panelText, /0 files? it uses/);
  assert.match(panelText, /COMES IN/i);
  assert.match(panelText, /demohub\.py/);
  // Goes out and Comes in rows for demohub.
  cardOf('file:src/demohub.py').querySelector('.unified-box-title').dispatch('click');
  await web.settled();
  const passport = web.container.find('aside')[0];
  assert.match(passport.text, /GOES OUT/i);
  assert.ok(passport.querySelectorAll('.unified-passport-row').length >= 8);
  assert.ok(passport.querySelectorAll('.unified-passport-row').some(row => /errors\.py/.test(row.textContent) && /×11/.test(row.textContent)));
  const look = passport.find('button').find(item => item.textContent === 'Look inside demohub.py');
  assert.ok(look);
  // Clicking the empty canvas clears the focus.
  web.cy.emit('tap');
  await web.settled();
  assert.ok(overlay().querySelectorAll('.unified-card').every(card => !card.classList.contains('unified-dim')));
  cardOf('file:src/demohub.py').querySelector('.unified-box-title').dispatch('click');
  await web.settled();
  web.container.find('aside')[0].find('button').find(item => item.textContent === 'Look inside demohub.py').dispatch('click');
  assert.equal(web.container.querySelector('.unified-flow').hidden, false);
});

async function meaningLens(web) {
  const mode = () => web.container.querySelector('.unified-switch-mode').textContent;
  if (mode() !== 'Meaning') {
    web.container.querySelector('.unified-perspective-switch').dispatch('click');
    await web.settled();
  }
  assert.equal(mode(), 'Meaning');
}

async function samplelibPayload(t, tweak) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'samplelib-anatomy-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.cp(path.join(__dirname, 'fixtures', 'samplelib'), root, { recursive: true });
  const posted = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({ get: (_name, fallback) => fallback, inspect: () => ({}) }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      openTextDocument: async () => ({})
    },
    window: { showTextDocument: async () => {}, showWarningMessage() {}, showQuickPick: async () => {} }
  };
  const tab = createUnifiedTab({ vscode, root, post: message => posted.push(message), runNative: async () => {}, buildRuntime: async () => null });
  t.after(() => tab.dispose());
  await tab.receive({ type: 'unified-ready' });
  const message = structuredClone(posted.find(item => item.type === 'unified'));
  tweak?.(message);
  const web = webview({ t, map: true, width: 1000 });
  web.window.dispatch('message', { data: message });
  await web.settled();
  return { web, message };
}

const openInside = async (web, file = 'src/demohub.py') => {
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'file', file } } });
  await web.settled();
  return web.container.querySelector('.unified-flow');
};
const insideRow = (area, symbol) => area.querySelectorAll('.unified-anatomy-row').find(el => el.dataset.symbol === symbol);
const CONNECT = 'jJk0uzcRP7aX';

test('Inside a file: a diagram with the class box in the middle, callers on the left, reached files on the right', async t => {
  const { web } = await samplelibPayload(t, message => {
    const fileNode = message.structural.nodes.find(node => node.kind === 'file' && node.path === 'src/demohub.py');
    if (fileNode) fileNode.description = 'Connects to demo hubs.';
  });
  const area = await openInside(web);
  assert.equal(area.hidden, false);
  const anatomy = area.querySelector('.unified-anatomy');
  assert.ok(anatomy);
  assert.equal(anatomy.querySelector('.unified-anatomy-purpose').textContent, 'Connects to demo hubs.', 'the purpose is the lead line');
  assert.ok(anatomy.querySelector('.unified-anatomy-svg'), 'the diagram is an SVG on a dotted canvas');
  const box = anatomy.querySelectorAll('.unified-anatomy-class').find(el => /DemoHub/.test(el.querySelector('.unified-anatomy-class-name').textContent));
  assert.ok(box, 'a box for DemoHub');
  assert.equal(box.querySelector('.unified-anatomy-class-name').textContent, 'class DemoHub');
  assert.match(box.querySelector('.unified-anatomy-class-count').textContent, /^8 public · \d+ internal$/);
  const row = insideRow(box, CONNECT);
  assert.ok(row);
  assert.equal(row.querySelector('.unified-anatomy-name').textContent, 'connect()');
  // Callers on the left, reached files on the right, one orthogonal edge for each.
  const callers = anatomy.querySelectorAll('.unified-anatomy-caller').map(el => el.dataset.file).sort();
  assert.deepEqual(callers, ['src/demo_motor.py', 'src/light.py']);
  const reached = anatomy.querySelectorAll('.unified-anatomy-reached').map(el => el.dataset.file);
  for (const file of ['src/demo_transport.py', 'src/errors.py', 'src/diagnostics.py', 'src/port_info.py']) assert.ok(reached.includes(file), file);
  assert.ok(!reached.includes('src/demohub.py'));
  const errors = anatomy.querySelectorAll('.unified-anatomy-reached').find(el => el.dataset.file === 'src/errors.py');
  assert.equal(errors.dataset.role, 'errors');
  const edges = anatomy.querySelectorAll('.unified-anatomy-edge');
  assert.ok(edges.length >= callers.length + reached.length);
  assert.ok(edges.every(edge => /^M[\d. ]+( L[\d. ]+){2,}$/.test(edge.getAttribute('d'))), 'edges are orthogonal polylines');
  assert.equal(web.container.querySelector('.unified-caption').textContent, 'Who uses this file on the left, what it reaches on the right. Click a method to follow it.');
  const back = area.querySelectorAll('.unified-back-to-map').at(-1);
  back.dispatch('click');
  await web.settled();
  assert.equal(web.container.querySelector('.unified-flow').hidden, true);
  assert.ok(web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card').length > 0, 'back on the Structure level');
});

test('Inside a file: private methods stay out of the class rows and sit behind the internal helpers pill', async t => {
  const { web } = await samplelibPayload(t);
  const area = await openInside(web);
  assert.ok(insideRow(area, CONNECT));
  assert.ok(insideRow(area, '0Tfx02aH7O8w'), '__init__ stays public');
  assert.equal(insideRow(area, 'chy14Xz1_7U8'), undefined, 'a private method is not a row');
  const pill = () => web.container.querySelector('.unified-anatomy-helpers');
  assert.match(pill().querySelector('.unified-anatomy-helpers-text').textContent, /^\+ \d+ internal helpers ▸$/);
  pill().dispatch('click');
  await web.settled();
  assert.match(pill().querySelector('.unified-anatomy-helpers-text').textContent, /^\+ \d+ internal helpers ▾$/);
  assert.ok(insideRow(web.container.querySelector('.unified-flow'), 'chy14Xz1_7U8'), 'the list shows the private method');
  pill().dispatch('click');
  await web.settled();
  assert.equal(insideRow(web.container.querySelector('.unified-flow'), 'chy14Xz1_7U8'), undefined);
});

test('Inside a file: clicking a method keeps only its edges and shows the passport with Step through and Open code', async t => {
  const { web } = await samplelibPayload(t);
  const area = await openInside(web);
  insideRow(area, CONNECT).dispatch('click');
  await web.settled();
  const now = () => web.container.querySelector('.unified-flow');
  assert.equal(web.messages.filter(m => m.type === 'unified-open-code').length, 0, 'clicking a row does not open code');
  assert.ok(insideRow(now(), CONNECT).classList.contains('is-active'));
  const edges = now().querySelectorAll('.unified-anatomy-edge');
  const hot = edges.filter(edge => edge.classList.contains('unified-hot'));
  assert.ok(hot.length >= 2, 'connect reaches several files');
  assert.ok(hot.every(edge => edge.dataset.from === CONNECT));
  assert.ok(edges.filter(edge => !edge.classList.contains('unified-hot')).every(edge => edge.classList.contains('unified-dim')));
  const pills = now().querySelectorAll('.unified-anatomy-pill');
  assert.equal(pills.length, hot.length);
  assert.ok(pills.every(pill => /^\S+ ×\d+$/.test(pill.textContent)), pills.map(pill => pill.textContent).join('|'));
  const reached = now().querySelectorAll('.unified-anatomy-reached');
  assert.ok(reached.some(el => el.classList.contains('unified-dim')), 'files it does not reach fade');
  assert.ok(reached.some(el => !el.classList.contains('unified-dim')));
  const panel = web.container.find('aside')[0];
  assert.match(panel.text, /DemoHub\.connect\(\)/);
  assert.match(panel.text, /\d+ files? it reaches/);
  assert.match(panel.text, /\d+ helpers? it calls/);
  assert.match(panel.text, /REACHES/i);
  assert.ok(panel.querySelectorAll('.unified-passport-row').some(row => /errors\.py/.test(row.textContent)));
  const open = panel.find('button').find(control => control.textContent === 'Open code');
  open.dispatch('click');
  const opened = web.messages.filter(m => m.type === 'unified-open-code').at(-1);
  assert.equal(opened.file, 'src/demohub.py');
  assert.equal(opened.line, 58);
  panel.find('button').find(control => control.textContent === 'Step through connect()').dispatch('click');
  await web.settled();
  assert.ok(web.container.querySelector('.unified-sequence-header'), 'Step through opens the call sequence');
});

test('Inside a file: clicking the picked method again clears the focus', async t => {
  const { web } = await samplelibPayload(t);
  const area = await openInside(web);
  insideRow(area, CONNECT).dispatch('click');
  await web.settled();
  insideRow(web.container.querySelector('.unified-flow'), CONNECT).dispatch('click');
  await web.settled();
  const edges = web.container.querySelector('.unified-flow').querySelectorAll('.unified-anatomy-edge');
  assert.ok(edges.every(edge => !edge.classList.contains('unified-dim') && !edge.classList.contains('unified-hot')));
});

test('Inside a file: docs summaries arrive from the host and sit under each method name', async t => {
  const { web } = await samplelibPayload(t);
  const area = await openInside(web);
  const requests = () => web.messages.filter(m => m.type === 'unified-anatomy-docs' && m.file === 'src/demohub.py');
  assert.equal(requests().length, 1, 'opening the view asks the host once for docs');
  web.window.dispatch('message', { data: { type: 'unified-anatomy-docs', file: 'src/demohub.py', docs: { 'DemoHub.connect': 'Connect to the hub.' } } });
  await web.settled();
  const row = insideRow(web.container.querySelector('.unified-flow'), CONNECT);
  assert.equal(row.querySelector('.unified-anatomy-doc').textContent, 'Connect to the hub.');
  assert.equal(requests().length, 1, 'a delivered reply does not ask again');
  assert.ok(area);
});

test('Inside a file without recorded symbols says so and still goes back', async t => {
  const { web } = await samplelibPayload(t);
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'file', file: 'README.md' } } });
  await web.settled();
  const area = web.container.querySelector('.unified-flow');
  assert.match(area.textContent, /Everything in this file is internal\./);
  assert.match(area.querySelector('.unified-anatomy-purpose').textContent, /No description yet/);
});

test('agent-focus with a feature target switches to Meaning, opens its sequence and shows the note; a file target opens Inside', async t => {
  const { web, message } = await samplelibPayload(t);
  assert.ok(message.features.length > 0);
  const feature = message.features[0];
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'file', file: 'src/demohub.py' }, note: 'Read the hub first.' } });
  await web.settled();
  assert.ok(web.container.querySelector('.unified-anatomy'), 'a file target opens the inside-a-file view');
  assert.match(web.container.querySelector('.unified-agent-note').textContent, /^Your agent: Read the hub first\.$/);
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'feature', key: feature.id }, note: 'Start here.' } });
  await web.settled();
  assert.equal(web.container.querySelector('.unified-anatomy'), undefined);
  assert.ok(web.container.querySelector('.unified-sequence-header'), 'the feature sequence is open');
  assert.match(web.container.querySelector('.unified-agent-note').textContent, /Your agent: Start here\./);
  assert.match(web.container.querySelector('.unified-switch-mode').textContent, /Meaning/);
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'feature', key: 'feature:nope' } } });
  await web.settled();
  assert.ok(web.container.querySelector('.unified-sequence-header'), 'an unknown key changes nothing');
});


test('Meaning lens: a quiet rail for few features, evidence marks, a lead sentence and layer bands only when detected', async t => {
  const { web, message } = await samplelibPayload(t, payload => {
    payload.features = payload.features.slice(0, 6).map((feature, index) => ({
      ...feature, usedInExamples: index === 0 ? ['example/a.py'] : [], usedInTests: index === 1 ? ['tests/t.py'] : [] }));
    payload.lead = 'SampleLib drives model trains over Bluetooth.';
    payload.layers = null;
  });
  await meaningLens(web);
  const rail = web.container.querySelector('.unified-features-rail');
  assert.equal(rail.querySelectorAll('.unified-feature-row').length, 5);
  assert.equal(rail.querySelector('.unified-features-search').hidden, true, 'no search for 8 features or fewer');
  assert.match(rail.querySelector('.unified-features-more').textContent, /Show all \(6\)/);
  const marks = rail.querySelectorAll('.unified-feature-evidence').map(el => el.textContent);
  assert.deepEqual(marks.slice(0, 3), ['used in example', 'tested', '—']);
  const lead = web.container.querySelector('.unified-lead');
  assert.equal(lead.hidden, false);
  assert.equal(lead.textContent, 'SampleLib drives model trains over Bluetooth.');
  assert.equal(web.container.querySelectorAll('.unified-layer-band').length, 0, 'no bands without layers');
  web.window.dispatch('message', { data: { ...structuredClone(message), lead: null, layers: null } });
  await web.settled();
  assert.equal(web.container.querySelector('.unified-lead').hidden, true);
});

test('Meaning lens draws layer bands behind the map when the payload has layers', async t => {
  const { web } = await samplelibPayload(t, payload => {
    const files = payload.model.nodes.flatMap(node => node.files ?? []);
    const unique = [...new Set(files)];
    const half = Math.ceil(unique.length / 2);
    payload.layers = { bands: [{ id: 'frontend', label: 'Frontend', files: unique.slice(0, half) }, { id: 'backend', label: 'Backend', files: unique.slice(half) }],
      byFile: Object.fromEntries(unique.map((file, index) => [file, index < half ? 'frontend' : 'backend'])) };
  });
  await meaningLens(web);
  const bands = web.container.querySelectorAll('.unified-layer-band');
  assert.ok(bands.length >= 1, 'at least one band is drawn');
  assert.ok(bands.every(band => /^(Frontend|Backend)$/.test(band.querySelector('.unified-layer-label').textContent)));
});


test('step-through: numbered steps, one current from the start, Next and Back move, nothing rolls along the arrows', async t => {
  const { web, message } = await samplelibPayload(t);
  const feature = message.features.find(item => item.stepCount >= 3) ?? message.features[0];
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'feature', key: feature.id } } });
  await web.settled();
  const area = () => web.container.querySelector('.unified-flow');
  const items = () => area().querySelectorAll('.unified-step-item');
  const current = () => items().filter(item => item.classList.contains('is-current'));
  const edges = () => area().querySelectorAll('.unified-flow-edge');
  assert.ok(items().length >= 3);
  assert.equal(items().length, edges().length, 'one numbered step for each message');
  assert.deepEqual(items().map(item => item.querySelector('.unified-step-num').textContent), items().map((_, index) => String(index + 1)));
  assert.equal(current().length, 1, 'step 1 is current from the start');
  assert.equal(items()[0].classList.contains('is-current'), true);
  assert.match(items()[0].querySelector('.unified-step-files').textContent, /^\S+ → \S+$/);
  assert.match(items()[0].querySelector('.unified-step-call').textContent, /^calls \S+\(\)$/);
  assert.ok(items()[0].querySelector('.unified-step-detail'), 'only the current step has the detail line');
  assert.equal(items()[1].querySelector('.unified-step-detail'), undefined);
  assert.equal(area().querySelector('.unified-step-count').textContent, `1 / ${items().length}`);
  assert.equal(area().querySelector('.unified-step-back').disabled, true);
  assert.equal(edges().filter(edge => edge.classList.contains('is-current')).length, 1);
  assert.equal(edges().filter(edge => edge.classList.contains('is-faded')).length, edges().length - 1);
  assert.equal(area().querySelectorAll('.unified-flow-band').length, 1, 'the current message sits on a tinted band');
  assert.equal(area().querySelectorAll('.unified-flow-badge').length, edges().length);
  assert.match(web.container.querySelector('.unified-panel').text, /Step 1:/);
  assert.match(web.container.querySelector('.unified-panel').text, /FROM/);
  assert.match(web.container.querySelector('.unified-panel').text, /TO/);
  assert.match(web.container.querySelector('.unified-panel').text, /CALL .+\(\) at line \d+/);

  area().querySelector('.unified-step-next').dispatch('click');
  assert.equal(current().length, 1);
  assert.ok(items()[1].classList.contains('is-current'));
  assert.ok(edges()[1].classList.contains('is-current'));
  assert.equal(area().querySelector('.unified-step-count').textContent, `2 / ${items().length}`);
  assert.match(web.container.querySelector('.unified-panel').text, /Step 2:/);
  area().querySelector('.unified-step-back').dispatch('click');
  assert.ok(items()[0].classList.contains('is-current'));
  items()[2].dispatch('click');
  assert.ok(items()[2].classList.contains('is-current'), 'clicking a step selects it');
  for (let index = 0; index < items().length; index++) area().querySelector('.unified-step-next').dispatch('click');
  assert.ok(items().at(-1).classList.contains('is-current'));
  assert.equal(area().querySelector('.unified-step-next').disabled, true, 'Next stops at the last step');
  assert.equal(area().querySelectorAll('.unified-step-dot').length, 0, 'no dot rolls along the arrow');
  assert.equal(web.container.find('button').filter(control => /^(Story|All calls|Back to map|Step through|Reset)$/.test(control.textContent)).length, 0);
  assert.equal(area().querySelectorAll('.unified-back-to-map').length, 1);
  assert.equal(area().querySelector('.unified-back-to-map').textContent, 'Close', 'the exit is not a second Back next to the step arrows');
});

test('step-through: Play advances every 2 s, becomes Pause and stops at the end', async t => {
  const { web, message } = await samplelibPayload(t);
  const feature = message.features.find(item => item.stepCount >= 3) ?? message.features[0];
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'feature', key: feature.id } } });
  await web.settled();
  const area = () => web.container.querySelector('.unified-flow');
  const count = () => area().querySelector('.unified-step-count').textContent;
  const total = Number(count().split(' / ')[1]);
  assert.equal(area().querySelector('.unified-step-play').textContent, '▶ Play');
  area().querySelector('.unified-step-play').dispatch('click');
  assert.equal(area().querySelector('.unified-step-play').textContent, '❚❚ Pause');
  const pending = () => [...web.timers.values()].filter(entry => entry.delay === 2000);
  assert.equal(pending().length, 1);
  web.flushTimers();
  assert.equal(count(), `2 / ${total}`);
  area().querySelector('.unified-step-play').dispatch('click');
  assert.equal(area().querySelector('.unified-step-play').textContent, '▶ Play', 'Pause stops it');
  assert.equal(pending().length, 0);
  area().querySelector('.unified-step-play').dispatch('click');
  for (let guard = 0; guard < total + 2 && pending().length; guard++) web.flushTimers();
  assert.equal(count(), `${total} / ${total}`);
  assert.equal(pending().length, 0, 'it stops at the end');
  assert.equal(area().querySelector('.unified-step-play').textContent, '▶ Play');
});

test('step-through: the css has no rolling dot, fades other messages and keeps the step panel 330px wide', () => {
  const css = unifiedCss();
  assert.doesNotMatch(css, /unified-step-dot|offset-path|offset-distance/);
  assert.match(css, /\.unified-flow-edge\.is-faded[^{]*\{[^}]*opacity: \.38/);
  assert.match(css, /\.unified-step-panel \{[^}]*width: 330px/);
  assert.match(css, /\.unified-step-item \{[^}]*opacity: \.5/);
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../media/unified-view.js'), 'utf8'), /unified-step-dot|offsetPath/);
});

test('Info Insights card: at most 4 lines, linked files, next step, Copy for agent, narrowed to the selected file', async t => {
  const make = (index, file) => ({ kind: 'documented-untested', title: `Gap ${index}`, files: [file], next: `Ask your agent to add a test for gap ${index}.`,
    agentPrompt: `Add a test for gap ${index}. Relevant files: ${file}.` });
  const { web } = await samplelibPayload(t, payload => {
    payload.insights = [make(1, 'src/demohub.py'), make(2, 'src/light.py'), make(3, 'src/light.py'), make(4, 'src/errors.py'), make(5, 'src/errors.py'), make(6, 'src/errors.py')];
  });
  const written = [];
  web.window.navigator = { clipboard: { writeText: async text => { written.push(text); } } };
  const card = () => web.container.querySelector('.unified-insights-card');
  const lines = () => card().querySelectorAll('.unified-insight');
  assert.ok(card(), 'the Structure overview has an Insights card');
  assert.equal(lines().length, 4, 'at most 4 lines');
  assert.match(lines()[0].textContent, /Gap 1/);
  assert.match(lines()[0].textContent, /Ask your agent to add a test for gap 1\./);
  const link = lines()[0].querySelector('.unified-insight-file');
  assert.equal(link.textContent, 'src/demohub.py');
  link.dispatch('click');
  assert.equal(web.messages.filter(m => m.type === 'unified-open-code').at(-1).file, 'src/demohub.py');
  lines()[1].querySelector('.unified-insight-copy').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written, ['Add a test for gap 2. Relevant files: src/light.py.']);
  assert.match(lines()[1].querySelector('.unified-insight-copy').textContent, /Copied/);

  await meaningLens(web);
  assert.equal(lines().length, 4, 'the Meaning overview has the card too');

  web.container.querySelector('.unified-perspective-switch').dispatch('click');
  await web.settled();
  const overlay = () => web.container.querySelector('.unified-overlay');
  overlay().querySelectorAll('.unified-card')[0].querySelector('.unified-expand').dispatch('click');
  await web.settled();
  const hub = overlay().querySelectorAll('.unified-card').find(c => c.dataset.node === 'file:src/errors.py');
  hub.querySelector('.unified-box-title').dispatch('click');
  assert.equal(lines().length, 3, 'a selected file narrows to its own gaps');
  assert.ok(lines().every(line => line.querySelector('.unified-insight-file').textContent === 'src/errors.py'));
});

test('Structure: a double-tap on a file node opens its view', async t => {
  const { web } = await samplelibPayload(t);
  web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')[0].querySelector('.unified-expand').dispatch('click');
  await web.settled();
  web.cy.getElementById('file:src/demohub.py').emit('dbltap');
  await web.settled();
  assert.equal(web.container.querySelector('.unified-flow').hidden, false);
});

test('Structure: expanding or collapsing a folder animates a fit onto it, never leaving a giant zoom', async t => {
  const { web } = await samplelibPayload(t);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const inside = id => {
    const box = web.cy.getElementById(id).renderedBoundingBox({ includeLabels: false, includeOverlays: false });
    return box.x1 >= -1 && box.x2 <= 1001 && box.w > 0;
  };
  web.cy.zoom(3);
  web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')[0].querySelector('.unified-expand').dispatch('click');
  await web.settled();
  await wait(300);
  assert.ok(web.cy.zoom() <= 1, `zoom ${web.cy.zoom()} stays at or below 1 after expanding`);
  assert.ok(inside('dir:src'), 'the expanded folder is centred in the view');
  web.cy.zoom(3);
  web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')[0].querySelector('.unified-expand').dispatch('click');
  await web.settled();
  await wait(300);
  assert.ok(web.cy.zoom() <= 1, 'zoom stays at or below 1 after collapsing');
});

test('structure arrows stay at least 1.5px wide on screen at a fitted zoom', async t => {
  const lib = require('../media/unified-view.js');
  assert.equal(lib.structuralRenderWidth(1.75, 1), 1.75);
  assert.ok(lib.structuralRenderWidth(1.75, 0.3) * 0.3 >= 1.5 - 1e-9);
  const { web } = await samplelibPayload(t);
  web.container.querySelector('.unified-overlay').querySelectorAll('.unified-card')[0].querySelector('.unified-expand').dispatch('click');
  await web.settled();
  web.cy.zoom(0.2);
  web.cy.emit('zoom');
  const edge = web.cy.edges()[0];
  assert.ok(edge.data('width') * 0.2 >= 1.5 - 1e-9, 'rendered width at zoom 0.2');
});

test('Inside a file: public classes first, then functions, then private ones; errors and small types fold into one group', async t => {
  const lib = require('../media/unified-view.js');
  const klass = (name, methods, bases = []) => ({ name, bases, line: 1, methods: Array.from({ length: methods }, (_, i) => ({ id: name + i, name: `${name}.m${i}`, line: i })) });
  const layout = lib.anatomyLayout({ classes: [klass('_Hidden', 2), klass('NotFound', 3, ['Exception']), klass('Empty', 0), klass('DemoHub', 20), klass('ApiError', 1, ['errors.BaseError'])] });
  assert.deepEqual(layout.pub.map(c => c.name), ['DemoHub']);
  assert.deepEqual(layout.priv.map(c => c.name), ['_Hidden']);
  assert.deepEqual(layout.small.map(c => c.name), ['NotFound', 'Empty', 'ApiError']);

  const { web } = await samplelibPayload(t);
  const area = await openInside(web);
  const names = area.querySelectorAll('.unified-anatomy-class-name').map(el => el.textContent);
  assert.ok(names.includes('class DemoHub'));
  assert.ok(!names.some(name => /^class _/.test(name)), 'private classes are not boxes');
  // Errors and plain types fold into the helpers list, collapsed by default.
  const errorsArea = await openInside(web, 'src/errors.py');
  assert.match(errorsArea.querySelector('.unified-anatomy-helpers-text').textContent, /^\+ \d+ internal helpers ▸$/);
  assert.equal(insideRow(errorsArea, 'x'), undefined);
  errorsArea.querySelector('.unified-anatomy-helpers').dispatch('click');
  await web.settled();
  assert.match(web.container.querySelector('.unified-flow').textContent, /DemoHubError/);
});

test('Story mode keeps cross-file calls, skips exception constructors and folds self-calls; All calls restores the full list', async t => {
  const lib = require('../media/unified-view.js');
  const level = {
    nodes: [{ id: 'file:a.py' }, { id: 'file:b.py' }],
    edges: [
      { from: 'file:a.py', to: 'file:b.py', label: 'work' },
      { from: 'file:a.py', to: 'file:a.py', label: 'helper1' },
      { from: 'file:a.py', to: 'file:a.py', label: 'helper2' },
      { from: 'file:b.py', to: 'file:b.py', label: 'CityError' },
      { from: 'file:b.py', to: 'file:a.py', label: 'done' }
    ]
  };
  const story = lib.storyLevel(level, edge => edge.label === 'CityError');
  assert.deepEqual(story.edges.map(edge => edge.label), ['work', 'done']);
  assert.equal(story.nodes[0].internalSteps, 2);
  assert.equal(story.nodes[1].internalSteps, undefined);

  const { web, message } = await samplelibPayload(t);
  const feature = message.features.slice().sort((a, b) => b.stepCount - a.stepCount)[0];
  web.window.dispatch('message', { data: { type: 'agent-focus', target: { kind: 'feature', key: feature.id } } });
  await web.settled();
  const area = () => web.container.querySelector('.unified-flow');
  const arrows = () => area().querySelectorAll('.unified-flow-edge').length;
  const storyCount = arrows();
  const toggle = () => area().querySelector('.unified-story-hint');
  assert.match(toggle().textContent, /^Only calls that cross files are shown · show all \d+$/);
  toggle().dispatch('click');
  await web.settled();
  assert.ok(arrows() >= storyCount);
  assert.match(toggle().textContent, /^All \d+ calls · show only cross-file$/);
  assert.equal(area().querySelectorAll('.unified-flow-note').length, 0);
  toggle().dispatch('click');
  await web.settled();
  assert.equal(arrows(), storyCount);
});

test('Structure: cards with no analysed code are quiet, say why, and have no Inside button', () => {
  const css = require('node:fs').readFileSync(require.resolve('../media/unified.css'), 'utf8');
  assert.match(css, /\.unified-structural-card\.is-quiet \{[^}]*opacity/);
  const src = require('node:fs').readFileSync(require.resolve('../media/unified-view.js'), 'utf8');
  assert.match(src, /node\.analysed === false \? ' is-quiet' : ''/);
  assert.doesNotMatch(src, /button\('Inside'/, 'no Inside button is drawn over a card; the passport has it');
});

test('Inside a file: the diagram uses real arrays, because a real NodeList has no map or filter', () => {
  const src = require('node:fs').readFileSync(require.resolve('../media/unified-view.js'), 'utf8');
  assert.doesNotMatch(src, /flowArea\.querySelectorAll\('\.unified-anatomy-[\w-]+'\)\.(?:map|filter|find|some)/);
});

test('Inside a file: old lane arrows, line numbers and hover arrows are gone', () => {
  const src = require('node:fs').readFileSync(require.resolve('../media/unified-view.js'), 'utf8');
  assert.doesNotMatch(src, /paintArrows|unified-anatomy-arrows|unified-anatomy-line|anatomyHover/);
  const css = require('node:fs').readFileSync(require.resolve('../media/unified.css'), 'utf8');
  assert.doesNotMatch(css, /\.unified-anatomy-arrows|\.unified-anatomy-line|\.unified-anatomy-centre/);
});

test('Inside a file: the canvas has the map dot grid and faded parts really fade', () => {
  const css = require('node:fs').readFileSync(require.resolve('../media/unified.css'), 'utf8');
  assert.match(css, /\.unified-anatomy \{[^}]*radial-gradient/);
  assert.match(css, /\.unified-anatomy-edge\.unified-dim[^{]*\{[^}]*opacity: \.18/);
});

test('Story mode drops lifelines of files with no remaining call, but keeps the starting file', () => {
  const lib = require('../media/unified-view.js');
  const level = {
    nodes: [{ id: 'file:a.py' }, { id: 'file:errors.py' }, { id: 'file:b.py' }],
    edges: [
      { from: 'file:a.py', to: 'file:errors.py', label: 'CityError' },
      { from: 'file:a.py', to: 'file:b.py', label: 'work' }
    ]
  };
  const story = lib.storyLevel(level, edge => edge.label === 'CityError');
  assert.deepEqual(story.nodes.map(node => node.id), ['file:a.py', 'file:b.py']);
  const lone = lib.storyLevel({ nodes: [{ id: 'file:a.py' }, { id: 'file:e.py' }], edges: [{ from: 'file:a.py', to: 'file:e.py', label: 'E' }] }, () => true);
  assert.deepEqual(lone.nodes.map(node => node.id), ['file:a.py']);
});

test('Story mode keeps the lifeline the user asked to see even when no call reaches it', () => {
  const lib = require('../media/unified-view.js');
  const story = lib.storyLevel({ nodes: [{ id: 'file:a.py' }, { id: 'file:e.py' }], edges: [{ from: 'file:a.py', to: 'file:e.py', label: 'E' }] }, () => true, new Set(['file:e.py']));
  assert.deepEqual(story.nodes.map(node => node.id), ['file:a.py', 'file:e.py']);
});

test('A small map is never blown up: fitting the whole map stops at zoom 1.0', () => {
  const src = require('node:fs').readFileSync(require.resolve('../media/unified-view.js'), 'utf8');
  assert.match(src, /if \(!frame && viewport\.zoom > 1\) \{\n\s*placeAt\(1\);\n\s*return;\n\s*\}/);
});

test('a health score for one file says which file, so it cannot be read as the project score', async t => {
  const web = webview({ t });
  const health = healthReport({}, { files: { 'svc/core.py': { score: 60,
    findings: [{ check: 'H1', file: 'svc/core.py', line: 5, text: 'Engine.run has 160 lines' }] } } });
  web.view.receive({ type: 'unified', model: flowModel(), flows: flowEntries, callGraph: flowGraph, health });
  await web.settled();
  const scope = () => web.container.querySelector('.unified-glance-badge-scope')?.textContent;
  assert.equal(scope(), undefined, 'the overview score is the project score and needs no name');
  currentCard(web.container, 'cb:app').querySelector('.unified-expand').dispatch('click');
  await web.settled();
  byLabel(web.container, 'Open the files of Service').dispatch('click');
  byLabel(web.container, 'Open the symbols of core.py').dispatch('click');
  assert.equal(scope(), 'core.py');
});
