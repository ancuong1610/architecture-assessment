const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const cytoscape = require('cytoscape');
const ELK = require('elkjs');

class Element {
  constructor(tagName) {
    Object.assign(this, { tagName, children: [], attributes: {}, listeners: {}, dataset: {}, style: {}, clientWidth: 1200, value: '' });
    this.classList = {
      add: (...names) => { this.className = [this.className, ...names].filter(Boolean).join(' '); },
      toggle: (name, force) => {
        const classes = new Set(this.className?.split(' ') || []);
        if (force) classes.add(name);
        else classes.delete(name);
        this.className = [...classes].join(' ');
      }
    };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  get firstElementChild() { return this.children[0]; }
  querySelectorAll(selector) {
    return all(this).slice(1).filter(node => node.dataset.node && selector === '[data-node]');
  }
  cloneNode(deep) {
    const copy = new Element(this.tagName);
    copy.attributes = { ...this.attributes };
    if (deep) copy.append(...this.children.map(child => child.cloneNode(true)));
    return copy;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  getBoundingClientRect() { return { top: 160 }; }
  getComputedTextLength() { return [...this.textContent].reduce((width, char) => width + (char === 'W' ? 12 : 5), 0); }
  get clientHeight() { return Math.max(420, parseFloat(this.style.height) || 0) - 2; }
  click() { if (!this.disabled) this.listeners.click?.({ currentTarget: this }); }
  focus() {}
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return (this.text ?? '') + this.children.map(child => child.textContent).join(''); }
}

const all = node => [node, ...node.children.flatMap(all)];

function box(id, level, kind, title, fields = {}) {
  return { id: 'box:' + id, level, kind, title, role: '', tech: [], code: [],
    docs: [], responsibilities: [], behaviours: [], children: [], ...fields };
}
const frontend = box('@runtime/frontend', 0, 'app', 'Frontend', {
  role: 'Serves the dashboard', tech: ['React', 'Vite', 'TypeScript', 'CSS', 'TanStack React Query'],
  code: ['frontend/apps/customer/main.ts'], children: ['box:frontend/apps'],
  docs: ['frontend/README.md'], responsibilities: ['Render customer routes'],
  behaviours: [{ text: 'Opens the dashboard', test: 'frontend/dashboard.test.ts::opens' }]
});
const api = box('@runtime/api', 0, 'service', 'API', { code: ['api/main.ts'] });
const apps = box('frontend/apps', 1, 'folder', 'Apps', {
  code: frontend.code, children: ['box:frontend/apps/customer'], merged: ['box:former-apps']
});
const customer = box('frontend/apps/customer', 2, 'folder', 'Customer', {
  code: frontend.code, children: ['box:frontend/apps/customer/main.ts']
});
const main = box('frontend/apps/customer/main.ts', 3, 'file', 'main.ts', { code: frontend.code });
const system = {
  nodes: [frontend, api, apps, customer, main],
  edges: [{ from: frontend.id, to: api.id, kind: 'http', label: 'Requests customer data',
    evidence: [{ file: main.code[0], line: 4 }] }],
  meta: { runtimeDetected: true }
};

// Cytoscape keeps the process alive until its instances are destroyed.
const allLive = [];
test.after(() => { for (const live of allLive) for (const { cy } of [...live]) cy.destroy(); });

async function mount(fields = {}, { remembered = {}, startView = 'architecture', unified = false } = {}) {
  const app = new Element('main');
  app.dataset.startView = startView;
  const messages = [];
  const events = {};
  const window = {
    innerHeight: 900,
    scrollY: 0,
    getComputedStyle: () => ({ paddingBottom: '24px' }),
    addEventListener: (name, listener) => { events[name] = listener; }
  };
  const byClass = name => all(app).filter(node => (node.className || node.attributes.class)?.split(' ').includes(name));
  const btn = name => all(app).find(node => node.tagName === 'button' && node.textContent === name);
  const card = id => byClass('architecture-card').find(node => node.dataset.node === id);
  const select = label => all(app).find(node => node.tagName === 'select' && node.attributes['aria-label'] === label);
  const live = [];
  allLive.push(live);
  const observers = [];
  const timers = new Map();
  const clock = { now: Date.parse('2026-12-07T10:00:00Z') };
  const context = vm.createContext({
    // Real Cytoscape (headless) and real ELK lay out the Git maps. Cytoscape checks plain objects across VM realms, so options are cloned.
    ELK: class extends ELK { layout(graph) { return super.layout(structuredClone(graph)); } },
    cytoscape({ container, ...options }) {
      const cy = cytoscape({ ...structuredClone(options), headless: true, styleEnabled: true });
      const [viewport, zoom] = [cy.viewport.bind(cy), cy.zoom.bind(cy)];
      cy.viewport = value => viewport(structuredClone(value));
      cy.zoom = value => zoom(typeof value === 'object' ? structuredClone(value) : value);
      cy.width = () => container.clientWidth;
      cy.height = () => container.clientHeight;
      const destroy = cy.destroy.bind(cy);
      live.push({ cy, container });
      cy.destroy = () => { live.splice(live.findIndex(item => item.cy === cy), 1); destroy(); };
      return cy;
    },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = []; this.disconnected = false; observers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.disconnected = true; }
    },
    Date: class extends Date { static now() { return clock.now; } },
    setTimeout: callback => { const id = timers.size + 1 + Math.random(); timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    acquireVsCodeApi: () => ({
      getState: () => remembered, setState() {}, postMessage: message => messages.push(JSON.parse(JSON.stringify(message)))
    }),
    document: {
      querySelector: selector => selector === '#app' ? app
        : selector === '.tab[aria-current]' ? byClass('tab').find(item => item.attributes['aria-current'])
          : null,
      createElement: tag => new Element(tag),
      createElementNS: (_, tag) => new Element(tag)
    },
    window,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    createUnifiedView: unified ? ({ redraw }) => {
      let model;
      return {
        hasModel: () => !!model,
        isComparing: () => false,
        selection: () => [],
        contradicted: id => model?.contradicted?.[id] ?? 0,
        boxInfo: () => undefined,
        reveal: id => { messages.push({ type: 'test-reveal', id }); return true; },
        showContradictions: id => { messages.push({ type: 'test-contradictions', id }); return true; },
        receive(message) {
          if (message.type === 'agent-focus') return false;
          model = message.model;
          redraw();
        },
        render(container) {
          if (!model) return false;
          const graph = new Element('section');
          graph.textContent = 'Unified graph';
          container.append(graph);
          return true;
        }
      };
    } : undefined
  });
  for (const name of ['architecture-view.js', 'git-panes.js', 'git-graph.js', 'map-layout.js', 'git-maps.js', 'git-view.js', 'map.js']) {
    const file = path.join(__dirname, '../media', name);
    vm.runInContext(await fs.readFile(file, 'utf8'), context, { filename: file });
  }
  const snapshot = extra => events.message({ data: { type: 'snapshot', snapshot: {
    nodes: [
      { id: 'component:api', kind: 'component' },
      { id: 'file:api/main.ts', kind: 'file', file: 'api/main.ts', parent: 'component:api' }
    ], edges: [],
    project: 'Example', fingerprint: 'revision', system, ...extra
  } } });
  snapshot(fields);
  const doubleClick = id => card(id).listeners.dblclick();
  const key = (key, { altKey = false, tagName = 'BUTTON' } = {}) => events.keydown({
    key, altKey, target: { tagName }, preventDefault() {}
  });
  const resize = (height, width) => {
    window.innerHeight = height;
    byClass('architecture-viewport')[0].clientWidth = width;
    events.resize();
  };
  const receive = data => events.message({ data });
  // The two maps are arranged by ELK, which answers asynchronously.
  const settle = async () => {
    for (let turn = 0; turn < 400 && /Arranging the maps/.test(app.textContent) || turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  const tickClock = seconds => {
    clock.now += seconds * 1000;
    for (const [id, callback] of [...timers]) { timers.delete(id); callback(); }
  };
  return { app, messages, byClass, btn, card, select, doubleClick, key, snapshot, resize, receive, settle, tickClock, now: () => clock.now, maps: () => live.map(item => item.cy),
    containers: () => live.map(item => item.container), observers, context };
}

test('legacy focus, Last turn and imported snapshots can replace the visible unified map', async () => {
  const { app, btn, card, receive } = await mount({ intent: {} }, { unified: true });
  receive({ type: 'unified', model: {} });
  assert.match(app.textContent, /Unified graph/);
  btn('Last turn').click();
  assert.doesNotMatch(app.textContent, /Unified graph/);
  assert.match(app.textContent, /No completed agent turn yet/);
  btn('Show unified map').click();
  receive({ type: 'agent-focus', focus: { nodes: ['file:api/main.ts'] } });
  assert.doesNotMatch(app.textContent, /Unified graph/);
  assert.ok(card(api.id));
  btn('Show unified map').click();
  receive({ type: 'snapshot', revealImport: true, snapshot: {
    nodes: [ { id: 'imported', kind: 'component', label: 'Imported component' } ], edges: [],
    project: 'Imported project', origin: 'CodeBoarding imported map', overview: {}, fingerprint: 'imported'
  } });
  assert.doesNotMatch(app.textContent, /Unified graph/);
  assert.match(app.textContent, /Imported component/);
  receive({ type: 'unified', model: {}, reveal: true, imported: true });
  assert.match(app.textContent, /Unified graph/);
  assert.ok(btn('Use local map'));
});

test('tabs are Project, Architecture, Git and History link; the Ask tab is gone (the coding agent uses MCP)', async () => {
  const { app, btn, byClass, messages } = await mount({ intent: {}, review: {}, focus: { nodes: [frontend.id] } },
    { remembered: { tab: 'focus' } });
  assert.deepEqual(byClass('tab').map(tab => tab.textContent), ['Project', 'Architecture', 'Git']);
  assert.equal(btn('Architecture').attributes['aria-current'], 'page');
  btn('Architecture history').click();
  assert.equal(messages.at(-1).type, 'open-history');
  for (const label of ['Map', 'Agent view', 'Open agent view', 'Intent', 'Assessment', 'Review', 'Review changes', 'Git paths']) {
    assert.equal(btn(label), undefined, label);
  }
  assert.doesNotMatch(app.textContent, /Change Review/);
});

const compact = ({ id, title, role, kind, level, children }) => ({ id, title, role, kind, level, children });
const commitAt = (sha, parents, time) => ({ sha, parents, time, author: 'Author', subject: 'Commit ' + sha });
const graphData = {
  defaultRef: 'refs/heads/main', limit: 200, truncated: false,
  branches: [{ ref: 'refs/heads/main', label: 'main', head: 'm2', current: true },
    { ref: 'refs/heads/feat/api', label: 'feat/api', head: 'f1', current: false },
    { ref: 'refs/heads/zeta', label: 'zeta', head: 'z1', current: false }],
  commits: [commitAt('m2', ['m1'], 30), commitAt('f1', ['m1'], 20), commitAt('m1', [], 10)]
};

function gitComparison() {
  const target = 'refs/heads/main', branch = 'refs/heads/feat/api';
  const db = box('@runtime/db', 0, 'store', 'Database', { code: ['db.ts'] });
  const file = { path: 'db.ts', status: 'A', add: 2, del: 0 };
  const diffBox = (item, status, files = []) => ({ id: item.id, level: item.level, status, files,
    behaviours: { added: [], removed: [] }, facts: { added: [], removed: [] } });
  const data = {
    target, branch: target, other: branch, base: 'a'.repeat(40), head: 'b'.repeat(40), fork: 'c'.repeat(40), mode: 'three-dot',
    ahead: 3, behind: 0, summaryOptions: { cli: true, agent: 'Claude Code' },
    baseNodes: system.nodes.map(compact), ghostNodes: [api], files: [file], commitsByBox: {},
    model: { ...system, nodes: system.nodes.filter(node => node !== api).concat(db),
      edges: [{ from: frontend.id, to: db.id, kind: 'db', label: 'Read' }] },
    overlay: { boxes: { [frontend.id]: { status: 'changed', text: 'Changed: 1 file' }, [api.id]: { status: 'removed', text: 'Removed' },
      [db.id]: { status: 'added', text: 'Added' } },
    flows: [
      { from: frontend.id, to: api.id, kind: 'http', label: 'Request', status: 'removed',
        evidence: { base: [{ file: 'api/main.ts', line: 4 }], head: [] } },
      { from: frontend.id, to: db.id, kind: 'db', label: 'Read', status: 'added',
        evidence: { base: [], head: [{ file: 'db.ts', line: 2 }] } }
    ] },
    diff: { summary: { openAt: apps.id, counts: { files: 1, flows: { added: 1 }, boxes: { added: 1 } } },
      boxes: [diffBox(frontend, 'changed', [file]), diffBox(api, 'removed'), diffBox(db, 'added', [file])] }
  };
  return { data, db, file, target, branch };
}

test('Git tab: the graph on top, branches by name, and two picks compare them side by side', async () => {
  const { app, btn, byClass, messages, receive, select } = await mount();
  btn('Git').click();
  assert.equal(messages.at(-1).type, 'git-graph');
  receive({ type: 'git-cancelled', operation: 'git-graph' });
  assert.equal(messages.filter(message => message.type === 'git-graph').length, 1);
  btn('Refresh').click();
  assert.equal(messages.filter(message => message.type === 'git-graph').length, 2);
  receive({ type: 'git-graph-result', data: graphData });
  // Left starts at the default branch; the open slot is Right, and the pickers list branches by name.
  assert.deepEqual(select('Left branch').children.map(option => option.textContent), ['Pick a branch', 'main', 'feat/api', 'zeta']);
  assert.equal(select('Left branch').value, 'refs/heads/main');
  assert.match(app.textContent, /Click a branch in the graph to set Right\./);
  assert.deepEqual(byClass('git-lane-label').map(label => label.title), ['refs/heads/main', 'refs/heads/feat/api']);
  assert.match(byClass('git-lane-label')[0].textContent, /Left/);
  assert.match(app.textContent, /1 branch with no commit in this window/);
  btn('Refresh').click();
  receive({ type: 'git-graph-result', data: { ...graphData, truncated: true } });
  assert.match(app.textContent, /Showing the last 200 commits\./);

  // Commits are dots, oldest on the left; a branch tip is a button too.
  assert.equal(byClass('git-dot').length, 3);
  assert.equal(byClass('git-link').length, 2);
  const tips = byClass('git-dot').filter(dot => dot.attributes.class.includes('is-tip'));
  assert.deepEqual(tips.map(dot => dot.attributes['aria-label']), ['Pick feat/api', 'Pick main']);
  tips[0].click();
  assert.deepEqual(messages.at(-1), { type: 'git-compare', branch: 'refs/heads/main', other: 'refs/heads/feat/api', mode: 'tips' });
  assert.match(app.textContent, /Comparing Git branches…/);
  assert.match(byClass('git-lane-label')[1].textContent, /Right/);
  // The same pair again does not ask twice. The same branch on both sides clears the other side instead of comparing it with itself.
  byClass('git-lane-label')[0].click();
  assert.equal(messages.filter(message => message.type === 'git-compare').length, 1);
  byClass('git-lane-label')[0].click();
  assert.equal(messages.filter(message => message.type === 'git-compare').length, 1);
  assert.equal(select('Left branch').value, '');
  assert.match(app.textContent, /Click a branch in the graph to set Left\./);
});

const inPane = (node, name) => all(node).filter(item => (item.className || '').split(' ').includes(name));
const cardsOf = pane => inPane(pane, 'git-card');
const cardClass = item => item.className.split(' ').find(name => name.startsWith('chg-'));

test('Git tab: two real maps side by side, one layout for both, added only on the right, removed only on the left', async () => {
  const { app, btn, byClass, receive, settle, maps } = await mount();
  const { data, db } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  assert.match(app.textContent, /Arranging the maps…/);
  await settle();
  const [left, right] = byClass('git-map');
  assert.deepEqual(byClass('git-pane-side').map(item => item.textContent), ['Left', 'Right']);
  assert.deepEqual(byClass('git-pane-ref').map(item => item.textContent), ['main', 'feat/api']);
  assert.deepEqual(all(byClass('git-pane-title')[0]).filter(item => item.tagName === 'code').map(item => item.textContent), ['a'.repeat(7)]);
  assert.deepEqual(all(byClass('git-pane-title')[1]).filter(item => item.tagName === 'code').map(item => item.textContent), ['b'.repeat(7)]);
  // Each map has the boxes its branch has; the other map leaves that place empty.
  assert.deepEqual(cardsOf(left).map(item => [item.firstElementChild.dataset.node, cardClass(item)]),
    [[frontend.id, 'chg-changed'], [api.id, 'chg-removed']]);
  assert.deepEqual(cardsOf(right).map(item => [item.firstElementChild.dataset.node, cardClass(item)]),
    [[frontend.id, 'chg-changed'], [db.id, 'chg-added']]);
  const at = (pane, id) => { const item = cardsOf(pane).find(card => card.firstElementChild.dataset.node === id); return [item.style.left, item.style.top]; };
  assert.deepEqual(at(left, frontend.id), at(right, frontend.id), 'a box on both sides is at the same place');
  assert.equal(at(left, api.id)[1], at(right, db.id)[1], 'both are one step below the box that points at them');
  // The canvases carry the arrows: removed on the left, added on the right, each coloured by its change.
  const [leftMap, rightMap] = maps();
  assert.deepEqual(leftMap.nodes().map(item => item.id()).sort(), [api.id, frontend.id].sort());
  assert.deepEqual(rightMap.nodes().map(item => item.id()).sort(), [db.id, frontend.id].sort());
  assert.deepEqual(leftMap.edges().map(item => [item.source().id(), item.target().id(), item.hasClass('chg-flow-removed')]), [[frontend.id, api.id, true]]);
  assert.deepEqual(rightMap.edges().map(item => [item.source().id(), item.target().id(), item.hasClass('chg-flow-added')]), [[frontend.id, db.id, true]]);
  assert.ok(leftMap.getElementById(api.id).hasClass('chg-removed') && rightMap.getElementById(db.id).hasClass('chg-added'));
  assert.equal(byClass('git-meaning')[0].textContent,
    'Left is main, right is feat/api (3 commits ahead, 0 behind). 1 box added, 1 removed, 1 changed; 2 arrows changed. Coloured boxes are where the change happens.');
  assert.match(byClass('git-arrow-list')[0].textContent, /Arrows that changed \(2\).*Frontend → Database · db · added.*Frontend → API · http · removed/s);
  assert.equal(byClass('architecture-card').length, 0, 'the old single map is gone');
  assert.equal(byClass('git-panes').length + byClass('git-arrows').length, 0, 'the stacked rows are gone');
  assert.equal(btn('Send to Claude Code chat'), undefined);
});

test('Git tab: the two maps pan and zoom together, and Fit shows both whole', async () => {
  const { btn, byClass, receive, settle, maps } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  const [left, right] = maps();
  assert.equal(left.zoom(), right.zoom());
  assert.deepEqual(left.pan(), right.pan());
  assert.ok(left.zoom() <= 1);
  left.zoom({ level: 0.4, renderedPosition: { x: 0, y: 0 } });
  assert.equal(right.zoom(), 0.4);
  right.viewport({ zoom: 0.7, pan: { x: 30, y: 12 } });
  assert.deepEqual([left.zoom(), left.pan()], [0.7, { x: 30, y: 12 }]);
  assert.match(byClass('git-map-cards')[0].style.transform, /^translate\(30px, 12px\) scale\(0.7\)$/);
  assert.match(byClass('git-map-cards')[1].style.transform, /^translate\(30px, 12px\) scale\(0.7\)$/);
  btn('+').click();
  assert.ok(left.zoom() > 0.7 && right.zoom() === left.zoom());
  btn('Fit').click();
  assert.deepEqual([left.zoom(), left.pan()], [right.zoom(), right.pan()]);
  assert.ok(left.zoom() <= 1 && left.zoom() >= 0.2);
});

test('Git tab: a map that measures 0 x 0 is never resized (that would blank its canvas) and redraws when it gets a size', async () => {
  const { btn, byClass, receive, settle, maps, containers, observers } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  const resizes = [];
  for (const cy of maps()) { const resize = cy.resize.bind(cy); cy.resize = () => { resizes.push(cy); return resize(); }; }
  for (const container of containers()) container.clientWidth = 0;
  byClass('git-card-main')[0].click();
  assert.equal(resizes.length, 0, 'a canvas with no size is left alone');
  for (const container of containers()) container.clientWidth = 1200;
  byClass('git-card-main')[1].click();
  assert.equal(resizes.length, 2, 'both maps are resized once they have a size');
  // A canvas that gets its size later redraws itself.
  const watching = observers.filter(observer => !observer.disconnected);
  assert.equal(watching.length, 2);
  resizes.length = 0;
  for (const observer of watching) observer.callback([]);
  assert.equal(resizes.length, 2);
});

test('Git tab: a map that failed to load or draw says so and is tried again on the next refresh', async () => {
  const failures = [
    ['the libraries are missing', context => { context.cytoscape = undefined; }, /libraries could not load/],
    ['drawing throws', context => { context.cytoscape = () => { throw new Error('boom'); }; }, /Could not arrange these maps/],
    ['ELK cannot start', context => { context.ELK = class { constructor() { throw new Error('no elk'); } }; }, /Could not arrange these maps/]
  ];
  for (const [name, breakIt, expected] of failures) {
    const { app, btn, byClass, receive, settle, maps, context } = await mount();
    const { data } = gitComparison();
    const { cytoscape, ELK } = context;
    btn('Git').click();
    receive({ type: 'git-graph-result', data: graphData });
    byClass('git-lane-label')[1].click();
    breakIt(context);
    receive({ type: 'git-compare-result', data });
    await settle();
    assert.match(app.textContent, expected, name);
    assert.equal(maps().length, 0, name);
    Object.assign(context, { cytoscape, ELK });
    btn('Refresh').click();
    await settle();
    assert.equal(maps().length, 2, name + ': the same comparison is drawn once the problem is gone');
  }
});

test('Git tab: the cards always follow the canvas transform, after Fit and after a new level', async () => {
  const { btn, byClass, receive, settle, maps, containers } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  const follows = () => maps().every((cy, index) => byClass('git-map-cards')[index].style.transform
    === `translate(${cy.pan().x}px, ${cy.pan().y}px) scale(${cy.zoom()})`);
  assert.ok(follows());
  // Fit lands on the viewport the maps already have: Cytoscape fires no event, the cards must still agree.
  for (const overlay of byClass('git-map-cards')) overlay.style.transform = 'stale';
  btn('Fit').click();
  assert.ok(follows(), 'Fit repaints both overlays');
  // A new level on canvases that cannot be fitted (no size) starts from the new canvas, not the old transform.
  for (const container of containers()) container.clientWidth = 0;
  for (const overlay of byClass('git-map-cards')) overlay.style.transform = 'stale';
  byClass('git-card-inside')[0].click();
  await settle();
  assert.ok(follows(), 'a new layout paints the overlays from its own viewport');
});

test('Git tab: clicking a box marks it in both maps and shows its details; Inside moves both maps one level down', async () => {
  const { btn, byClass, receive, settle, maps, doubleClick } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  const mains = id => byClass('git-card-main').filter(item => item.dataset.node === id);
  mains(frontend.id)[0].click();
  assert.deepEqual(mains(frontend.id).map(item => item.attributes['aria-pressed']), ['true', 'true']);
  assert.deepEqual(maps().map(cy => cy.getElementById(frontend.id).hasClass('git-selected')), [true, true]);
  assert.match(byClass('git-box-details')[0].textContent, /Frontend.*Changed: 1 file/s);
  mains(frontend.id)[1].click();
  assert.equal(byClass('git-box-details').length, 0);
  // A box only one side has is selected in that map only.
  mains(api.id)[0].click();
  assert.equal(byClass('git-box-details')[0].textContent.includes('Removed'), true);
  assert.equal(mains(api.id).length, 1);

  // Every per-box button names its box.
  const inside = byClass('git-card-inside');
  assert.deepEqual(inside.map(item => item.attributes['aria-label']), ['Inside Frontend', 'Inside Frontend']);
  for (const item of byClass('git-card-main')) assert.match(item.attributes['aria-label'], /^(Frontend|API|Database), .*, (left|right) side$/);
  inside[1].click();
  await settle();
  assert.match(byClass('git-breadcrumb')[0].textContent, /Top level.*Frontend/s);
  assert.deepEqual(byClass('git-card-main').map(item => item.dataset.node), [apps.id, apps.id]);
  assert.deepEqual(maps().map(cy => cy.nodes().map(item => item.id())), [[apps.id], [apps.id]]);
  btn('Top level').click();
  await settle();
  assert.equal(byClass('git-card-main').length, 4);
  // A double click on a box that has boxes inside opens it, like Inside does.
  byClass('git-card').find(item => item.firstElementChild.dataset.node === frontend.id).listeners.dblclick();
  await settle();
  assert.deepEqual(byClass('git-card-main').map(item => item.dataset.node), [apps.id, apps.id]);
  assert.ok(doubleClick);
});

test('Git tab: swapping compares the two tips the other way round and swaps the pane headers', async () => {
  const { btn, byClass, receive, settle, messages } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  btn('⇄').click();
  assert.deepEqual(messages.at(-1), { type: 'git-compare', branch: 'refs/heads/feat/api', other: 'refs/heads/main', mode: 'tips' });
  // The extension answers with the reverse change: the added database is now removed and the removed API is now added.
  const reverse = { ...data, branch: 'refs/heads/feat/api', other: 'refs/heads/main', base: data.head, head: data.base,
    baseNodes: data.model.nodes.map(compact), ghostNodes: [databaseOf(data)], model: { ...data.model, nodes: [...data.model.nodes.filter(node => node.id !== databaseOf(data).id), api],
      edges: [{ from: frontend.id, to: api.id, kind: 'http', label: 'Request' }] },
    overlay: { boxes: { [frontend.id]: { status: 'changed', text: 'Changed: 1 file' }, [api.id]: { status: 'added', text: 'Added' }, [databaseOf(data).id]: { status: 'removed', text: 'Removed' } },
      flows: data.overlay.flows.map(flow => ({ ...flow, status: flow.status === 'added' ? 'removed' : 'added' })) } };
  receive({ type: 'git-compare-result', data: reverse });
  await settle();
  assert.deepEqual(byClass('git-pane-ref').map(item => item.textContent), ['feat/api', 'main']);
  const [left, right] = byClass('git-map');
  assert.deepEqual(cardsOf(left).map(cardClass), ['chg-changed', 'chg-removed']);
  assert.deepEqual(cardsOf(right).map(cardClass), ['chg-changed', 'chg-added']);
  assert.match(byClass('git-meaning')[0].textContent, /^Left is feat\/api, right is main /);
});

const databaseOf = data => data.model.nodes.find(node => node.title === 'Database');

test('Git tab: a branch with no architectural change says so plainly and still draws both maps', async () => {
  const { btn, byClass, receive, settle } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data: { ...data, baseNodes: system.nodes.map(compact), model: system, ghostNodes: [],
    overlay: { boxes: {}, flows: [] }, ahead: 1, behind: 0,
    diff: { boxes: [], summary: { openAt: null, counts: { files: 1, flows: {}, boxes: {} } } } } });
  await settle();
  assert.equal(byClass('git-count').length, 0);
  assert.equal(byClass('git-no-change')[0].textContent, 'No architecture change between main and feat/api.');
  assert.equal(byClass('git-meaning')[0].textContent,
    'Left is main, right is feat/api (1 commit ahead, 0 behind). Nothing changed in the architecture at this level: no box or arrow was added, removed or changed. 1 file differs.');
  const [left, right] = byClass('git-map');
  assert.deepEqual([cardsOf(left).length, cardsOf(right).length], [2, 2]);
  assert.equal(byClass('git-arrow-list').length, 0);
});

test('Git tab: the summary runs the CLI with a clock and Cancel; there is no send-to-chat button', async () => {
  const { app, btn, byClass, messages, receive, settle, tickClock, now } = await mount();
  const { data, db: database, target, branch } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  btn('Open diff').click();
  assert.deepEqual(messages.at(-1), { type: 'git-open-diff', file: 'db.ts', base: data.base, head: data.head });

  const summaryStatus = (state, fields) => receive({ type: 'git-summary-status', base: data.base, head: data.head, runId: messages.findLast(item => item.type === 'git-summarise')?.runId, state, ...fields });
  assert.equal(btn('Send to Claude Code chat'), undefined);
  assert.equal(btn('Cancel summary'), undefined);
  btn('Summarise this branch').click();
  assert.deepEqual(messages.at(-1), { type: 'git-summarise', base: data.base, head: data.head, includeCode: false, runId: messages.at(-1).runId });
  assert.match(app.textContent, /Preparing branch summary…/);
  assert.ok(btn('Cancel summary'));
  assert.equal(btn('Summarise this branch').disabled, true);
  summaryStatus('running', { agent: 'Claude CLI', startedAt: now() });
  assert.match(app.textContent, /Running Claude CLI… 0:00/);
  tickClock(12);
  assert.match(app.textContent, /Running Claude CLI… 0:12/);
  tickClock(60);
  assert.match(app.textContent, /Running Claude CLI… 1:12/);
  btn('Cancel summary').click();
  assert.deepEqual(messages.at(-1), { type: 'git-summary-cancel' });
  assert.doesNotMatch(app.textContent, /Running Claude CLI/);
  assert.equal(btn('Cancel summary'), undefined);
  assert.equal(btn('Summarise this branch').disabled, false);
  tickClock(5);
  assert.doesNotMatch(app.textContent, /Running/);

  btn('Summarise this branch').click();
  summaryStatus('error', { message: 'The CLI stopped.' });
  assert.match(app.textContent, /The CLI stopped\./);
  btn('Summarise this branch').click();
  summaryStatus('ready', { sentences: [{ text: 'Adds a database.', refs: [database.id, `${frontend.id}->${database.id}:db`], ai: true }] });
  assert.match(app.textContent, /✦ AIAdds a database/);
  // The meaning line comes first, then the summary controls, then the maps.
  assert.ok(app.textContent.indexOf('Left is main') < app.textContent.indexOf('Summarise this branch'));
  assert.ok(app.textContent.indexOf('Summarise this branch') < app.textContent.indexOf('Arrows that changed'));
  byClass('git-summary-refs')[0].firstElementChild.click();
  assert.equal(byClass('git-card-main').find(item => item.dataset.node === database.id).attributes['aria-pressed'], 'true');

  btn('Architecture').click();
  receive({ type: 'git-focus-start', branch: target, other: branch, target: undefined, mode: data.mode });
  assert.equal(btn('Git').attributes['aria-current'], 'page');
  receive({ type: 'git-compare-result', data: { ...data, focusId: api.id, summaryOptions: { cli: false } } });
  await settle();
  assert.equal(byClass('git-card-main').find(item => item.dataset.node === api.id).attributes['aria-pressed'], 'true');
  assert.equal(btn('Summarise this branch').disabled, true);
  assert.match(app.textContent, /Install or sign in to the Claude or Codex CLI to summarise\./);
});

test('Git tab: a cancelled summary run cannot come back: late status messages of an old run are ignored', async () => {
  const { app, btn, byClass, messages, receive, settle, now } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  const status = (runId, state, fields) => receive({ type: 'git-summary-status', base: data.base, head: data.head, runId, state, ...fields });
  btn('Summarise this branch').click();
  const first = messages.at(-1).runId;
  assert.equal(typeof first, 'number');
  btn('Cancel summary').click();
  status(first, 'running', { agent: 'Claude CLI', startedAt: now() });
  assert.doesNotMatch(app.textContent, /Running/);
  assert.equal(btn('Cancel summary'), undefined, 'a late running message of a cancelled run does not revive it');
  btn('Summarise this branch').click();
  const second = messages.at(-1).runId;
  assert.ok(second > first);
  status(first, 'error', { message: 'Old run failed.' });
  status(first, 'ready', { sentences: [{ text: 'Old summary.', refs: [], ai: true }] });
  assert.doesNotMatch(app.textContent, /Old run failed|Old summary/);
  assert.ok(btn('Cancel summary'), 'the new run is still the active one');
  status(second, 'ready', { sentences: [{ text: 'New summary.', refs: [], ai: true }] });
  assert.match(app.textContent, /New summary/);
  // A posted summary only shows when no run is busy.
  btn('Summarise this branch').click();
  receive({ type: 'git-summary-status', base: data.base, head: data.head, posted: true, state: 'ready',
    sentences: [{ text: 'Posted summary.', refs: [], ai: true }] });
  assert.doesNotMatch(app.textContent, /Posted summary/);
  btn('Cancel summary').click();
  receive({ type: 'git-summary-status', base: data.base, head: data.head, posted: true, state: 'ready',
    sentences: [{ text: 'Posted summary.', refs: [], ai: true }] });
  assert.match(app.textContent, /Posted summary/);
});

test('Git tab: a summary the coding agent posted through MCP appears without any button', async () => {
  const { app, btn, byClass, receive, settle } = await mount();
  const { data, db: database } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  receive({ type: 'git-summary-status', base: data.base, head: data.head, posted: true, state: 'ready',
    sentences: [{ text: 'Adds a database.', refs: [database.id], ai: true }] });
  await settle();
  assert.match(app.textContent, /✦ AIAdds a database/);
});

test('Git comparison attributes borrowed card descriptions in the details panel', async () => {
  const { btn, byClass, receive, settle } = await mount();
  const { data, target, branch } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-focus-start', branch: target, other: branch, mode: 'three-dot' });
  const model = { ...system, nodes: [{ ...frontend, describedBy: 'current-map' }, ...system.nodes.slice(1)] };
  receive({ type: 'git-compare-result', data: { ...data, model, ghostNodes: [], overlay: { boxes: {}, flows: [] }, files: [],
    diff: { boxes: [], summary: { openAt: null, counts: { files: 0, flows: {}, boxes: {} } } } } });
  await settle();
  const note = 'description from the current map';
  byClass('git-card-main').find(item => item.dataset.node === frontend.id).click();
  assert.ok(byClass('git-box-details')[0].textContent.includes(note));
  byClass('git-card-main').find(item => item.dataset.node === api.id).click();
  assert.ok(!byClass('git-box-details')[0].textContent.includes(note));
});

test('Git surfaces unmapped renames in the comparison header and the Changed files list', async () => {
  const { app, btn, byClass, receive } = await mount();
  const target = 'refs/heads/main', branch = 'refs/heads/feat/api';
  const file = { path: 'frontend/packages/design-system/button.ts', from: 'frontend/packages/ui/button.ts', status: 'R', add: 0, del: 0 };
  const regrouped = { path: 'backend/regrouped.ts', status: 'D', add: 0, del: 4 };
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data: {
    target, branch: target, other: branch, base: 'a'.repeat(40), head: 'b'.repeat(40), mode: 'three-dot', ahead: 1, behind: 0,
    baseNodes: system.nodes.map(compact), ghostNodes: [], files: [file, regrouped], model: system, overlay: { boxes: {}, flows: [] },
    diff: { boxes: [], summary: { openAt: null, unmapped: [file],
      unmappedGroups: [{ from: 'frontend/packages/ui', to: 'frontend/packages/design-system', files: 1 }],
      counts: { files: 2, flows: { added: 0 }, boxes: { added: 0 } } } }
  } });
  // The old banner is gone: one amber chip in the summary strip opens the folder list.
  assert.equal(byClass('git-outside-map').length, 0);
  assert.equal(byClass('git-outside-list').length, 0);
  assert.deepEqual(byClass('git-count').map(chip => chip.textContent), ['1 file outside the map']);
  btn('1 file outside the map').click();
  assert.match(byClass('git-outside-list')[0].textContent, /frontend\/packages\/ui → frontend\/packages\/design-system · 1 file/);
  assert.equal(btn('1 file outside the map').attributes['aria-expanded'], 'true');
  btn('1 file outside the map').click();
  assert.equal(byClass('git-outside-list').length, 0);
  assert.equal(btn('1 file outside the map').attributes['aria-expanded'], 'false');
  const [unmapped, omitted] = byClass('git-file-group');
  assert.match(unmapped.textContent, /Outside the map/);
  assert.match(omitted.textContent, /Changed files.*backend\/regrouped.ts/s);
  assert.match(app.textContent, /frontend\/packages\/design-system\/button.ts/);
});

test('level 0 renders one card per node with title, role and tech badges, and a labelled edge', async () => {
  const { byClass, card } = await mount();
  assert.deepEqual(byClass('architecture-card').map(item => item.dataset.node), [frontend.id, api.id]);
  const first = card(frontend.id);
  const label = byClass('architecture-edge-label')[0];
  assert.match(first.textContent, /Frontend.*Serves the dashboard.*React.*Vite.*TypeScript/);
  assert.match(first.textContent, /\+2/);
  assert.doesNotMatch(first.textContent, /CSS/);
  assert.equal(all(first).filter(item => item.tagName === 'svg').length, 1);
  assert.equal(byClass('architecture-edge-label').length, 1);
  assert.equal(label.textContent, 'Requests customer data');
  assert.equal(byClass('architecture-edge')[0].attributes['marker-end'], 'url(#architecture-arrow)');
  assert.ok(parseFloat(card(api.id).style.left) - parseFloat(first.style.left) - parseFloat(first.style.width) >= 180);
});

test('connection labels and badges stay compact while the inspector and tooltip show full evidence', async () => {
  const longLabel = 'Calls backend APIs over HTTP for catalogue, stock, customer records, and orders';
  const legacyEdge = { ...system.edges[0], label: longLabel };
  const summarizedEdge = { ...legacyEdge, label: 'Calls backend APIs over', detail: longLabel };
  const technology = 'TanStack React Query';
  const withEdge = edge => ({ ...system, edges: [edge], nodes: [{ ...frontend, tech: [technology, ...frontend.tech] }, ...system.nodes.slice(1)] });
  const { byClass, btn, card, messages, snapshot } = await mount({ system: withEdge(legacyEdge) });
  assert.equal(byClass('architecture-edge-label')[0].textContent, longLabel.slice(0, 27) + '…');
  const badges = byClass('architecture-badge');
  assert.deepEqual(badges.map(item => item.textContent), ['TanStack Re…', 'React', 'Vite', '+3']);
  assert.equal(badges[0].title, technology);
  const connection = byClass('architecture-edge-control')[0];
  const path = byClass('architecture-edge-hit')[0];
  const location = main.code[0] + ':4';
  for (const target of [connection, path]) {
    assert.ok(target.children.some(child => child.tagName === 'title' && child.textContent === longLabel + '\n' + location));
  }
  path.click();
  assert.equal(connection.attributes['aria-pressed'], 'true');
  assert.match(byClass('architecture-details')[0].textContent, /Calls backend APIs over HTTP/);
  btn(location).click();
  assert.deepEqual(messages.at(-1), { type: 'open-code', path: main.code[0], line: 4 });
  snapshot({ system: withEdge(summarizedEdge) });
  assert.equal(byClass('architecture-edge-control')[0].attributes['aria-pressed'], 'true');
  assert.match(byClass('architecture-details')[0].textContent, /Calls backend APIs over HTTP/);
  card(frontend.id).click();
  assert.equal(byClass('architecture-edge-control')[0].attributes['aria-pressed'], 'false');
  byClass('architecture-edge-control')[0].listeners.keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(card(frontend.id).attributes['aria-pressed'], 'false');
  assert.match(byClass('architecture-details')[0].textContent, /Calls backend APIs over HTTP/);
  assert.deepEqual(messages.at(-1), { type: 'map-selection', ids: [], fingerprint: 'revision' });
});

test('wide edge text fits inside the visible gap between cards', async () => {
  const { byClass, card } = await mount({
    system: { ...system, edges: [{ ...system.edges[0], label: 'W'.repeat(28) }] }
  });
  const label = byClass('architecture-edge-label')[0];
  const x = Number(label.attributes.x);
  const width = label.getComputedTextLength();
  const source = card(frontend.id);
  assert.match(label.textContent, /…$/);
  assert.ok(x - width / 2 >= parseFloat(source.style.left) + parseFloat(source.style.width));
  assert.ok(x + width / 2 <= parseFloat(card(api.id).style.left));
});

test('the canvas uses remaining viewport height and fits the diagram after resizing', async () => {
  const peers = Array.from({ length: 5 }, (_, index) => box('peer' + index, 0, 'store', 'Peer ' + index));
  const edges = peers.map(peer => ({ from: frontend.id, to: peer.id, kind: 'db' }));
  const { byClass, resize, btn } = await mount({ system: { ...system, nodes: [frontend, ...peers], edges } });
  const viewport = byClass('architecture-viewport')[0];
  const frame = byClass('architecture-frame')[0];
  assert.equal(viewport.style.height, '716px');
  assert.equal(frame.style.height, '616px');
  resize(500, 1200);
  assert.equal(viewport.style.height, '420px');
  assert.ok(parseFloat(frame.style.height) <= viewport.clientHeight);
  assert.ok(btn('Actual size'));
  resize(900, 230);
  assert.equal(viewport.style.height, '716px');
  assert.ok(parseFloat(frame.style.width) <= viewport.clientWidth);
  resize(1000, 1200);
  assert.equal(viewport.style.height, '816px');
  assert.equal(frame.style.height, '616px');
});

test('outgoing and parallel edges stagger labels and paint themed backgrounds above the lines', async () => {
  const store = box('@runtime/store', 0, 'store', 'Store');
  const edges = [...system.edges, { from: frontend.id, to: store.id, kind: 'db', label: 'database' },
    { from: frontend.id, to: api.id, kind: 'runs', label: 'runs' }];
  const { byClass } = await mount({ system: { ...system, nodes: [...system.nodes, store], edges } });
  const svg = byClass('architecture-connections')[0];
  const labels = byClass('architecture-edge-label');
  const background = byClass('architecture-label-background')[0];
  assert.equal(new Set(labels.map(label => label.attributes.x)).size, edges.length);
  assert.equal(background.tagName, 'feFlood');
  assert.ok(labels.every(label => label.attributes.filter === 'url(#architecture-label-background)'));
  assert.deepEqual(svg.children.slice(-edges.length), byClass('architecture-edge-control'));
  const css = await fs.readFile(path.join(__dirname, '../media/architecture.css'), 'utf8');
  assert.match(css, /\.architecture-label-background\s*\{\s*flood-color:\s*var\(--paper\)/);

  const bridge = box('@runtime/bridge', 0, 'service', 'Bridge');
  const routed = await mount({ system: { ...system, nodes: [...system.nodes, store, bridge], edges: [
    { from: frontend.id, to: bridge.id, kind: 'runs' },
    { from: bridge.id, to: api.id, kind: 'runs' },
    { from: bridge.id, to: store.id, kind: 'runs' },
    ...edges.slice(0, 2)
  ] } });
  const longLabels = routed.byClass('architecture-edge-label').filter(label =>
    ['Requests customer data', 'database'].includes(label.textContent));
  assert.equal(longLabels.length, 2);
  assert.ok(Math.abs(Number(longLabels[0].attributes.y) - Number(longLabels[1].attributes.y)) >= 20);
});

test('double-click drills into children and Back, Forward, breadcrumb and keyboard restore levels', async () => {
  const { btn, card, doubleClick, key, messages } = await mount();
  assert.equal(btn('Back').disabled, true);
  doubleClick(frontend.id);
  assert.ok(card(apps.id));
  btn('Back').click();
  assert.ok(card(frontend.id));
  btn('Forward').click();
  assert.ok(card(apps.id));
  doubleClick(apps.id);
  key('Backspace', { tagName: 'INPUT' });
  assert.ok(card(customer.id));
  key('Backspace');
  assert.ok(card(apps.id));
  key('ArrowRight', { altKey: true });
  assert.ok(card(customer.id));
  key('ArrowLeft', { altKey: true });
  assert.ok(card(apps.id));
  btn('System').click();
  assert.ok(card(frontend.id));
  doubleClick(frontend.id);
  doubleClick(apps.id);
  doubleClick(customer.id);
  doubleClick(main.id);
  assert.deepEqual(messages.at(-1), { type: 'open-code', path: main.code[0] });
});

test('Back and Forward preserve a three-level drill across Project and Git tabs', async () => {
  const { btn, card, doubleClick, snapshot } = await mount();
  for (const node of [frontend, apps, customer]) doubleClick(node.id);
  assert.ok(card(main.id));
  btn('Project').click();
  snapshot({});
  btn('Git').click();
  btn('Architecture').click();
  assert.ok(card(main.id));
  btn('Back').click();
  assert.ok(card(customer.id));
  btn('Project').click();
  btn('Architecture').click();
  btn('Forward').click();
  assert.ok(card(main.id));
  btn('Frontend').click();
  assert.ok(card(apps.id));
});

test('side panel shows role, responsibilities, tech, behaviours, docs, children and code actions', async () => {
  const { btn, byClass, card, messages } = await mount();
  card(frontend.id).click();
  assert.deepEqual(messages.at(-1), { type: 'map-selection', ids: [frontend.id], fingerprint: 'revision' });
  const inspector = byClass('architecture-details')[0];
  for (const text of [frontend.role, frontend.responsibilities[0], 'CSS', frontend.behaviours[0].text,
    frontend.behaviours[0].test, frontend.docs[0], apps.title]) assert.ok(inspector.textContent.includes(text), text);
  btn(frontend.behaviours[0].test).click();
  assert.deepEqual(messages.at(-1), { type: 'open-code', path: 'frontend/dashboard.test.ts' });
  btn('Open code').click();
  assert.deepEqual(messages.at(-1), { type: 'open-code', path: main.code[0], line: 4 });
  btn('Explain').click();
  assert.deepEqual(messages.at(-1), { type: 'explain', id: frontend.id });
});

test('no model shows Build architecture map and a stale model shows Code changed: update N boxes', async () => {
  const { app, btn, messages, snapshot } = await mount({ system: null });
  btn('Build architecture map').click();
  assert.deepEqual(messages.at(-1), { type: 'build-system' });
  snapshot({ system: { ...system, meta: { runtimeDetected: false } }, systemStale: 2 });
  assert.match(app.textContent, /Code changed: update 2 boxes/);
  assert.match(app.textContent, /runtime flows not detected; showing structure/);
  btn('Update').click();
  assert.deepEqual(messages.at(-1), { type: 'build-system' });
});

test('agent highlight and Last turn overlays mark boxes by box id', async () => {
  const { btn, card, doubleClick, snapshot } = await mount({
    focus: { nodes: ['component:api', 'file:api/main.ts', frontend.id] },
    lastTurn: { index: 1, nodes: [{ change: 'changed', source: 'agent', node: { file: main.code[0] } },
      { change: 'added', source: 'agent', node: { id: 'box:former-apps' } }], files: [] }
  });
  assert.match(card(frontend.id).className, /is-highlighted/);
  assert.match(card(api.id).className, /is-highlighted/);
  assert.doesNotMatch(card(frontend.id).className, /turn-change-changed/);
  btn('Last turn').click();
  assert.match(card(frontend.id).className, /turn-change-changed/);
  assert.doesNotMatch(card(api.id).className, /turn-change-changed/);
  doubleClick(frontend.id);
  assert.match(card(apps.id).className, /is-highlighted.*turn-change-added/);
  btn('Back').click();
  snapshot({ focus: { action: 'highlight', nodes: ['component:api'] } });
  assert.match(card(api.id).className, /is-highlighted/);
  snapshot({ focus: { action: 'focus', nodes: ['box:former-apps'] } });
  assert.equal(card(apps.id).attributes['aria-pressed'], 'true');
  snapshot({ focus: { action: 'focus', nodes: [main.id] } });
  assert.equal(card(main.id).attributes['aria-pressed'], 'true');
});

test('Git tab: the Forecast view shows the base map plus the forecast, with evidence links, clock and Cancel', async () => {
  const { app, btn, byClass, messages, receive, settle, tickClock, now } = await mount();
  const { data, db } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  assert.equal(btn('Forecast'), undefined, 'no right branch yet');
  byClass('git-lane-label')[1].click();
  assert.ok(btn('Forecast'));
  receive({ type: 'git-compare-result', data: { ...data, baseEdges: [{ from: frontend.id, to: api.id, kind: 'http', label: 'Request' }] } });
  await settle();
  assert.equal(btn('Forecast with AI'), undefined);
  btn('Forecast').click();
  const asked = messages.findLast(item => item.type === 'git-forecast');
  assert.deepEqual(asked, { type: 'git-forecast', base: data.base, head: data.head, method: 'baseline', runId: asked.runId });
  assert.match(app.textContent, /Preparing forecast…/);
  const evidence = [{ file: 'docs/plan.md', line: 7 }];
  const forecast = { boxes: [{ id: frontend.id, level: 0, status: 'changed', evidence, reason: 'The plan changes it.' },
    { newName: 'Billing', level: 0, status: 'added', evidence, reason: 'The plan adds billing.' }], arrows: [] };
  const status = (runId, state, fields) => receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: fields?.method ?? 'baseline', runId, state, ...fields });
  status(asked.runId + 99, 'ready', { forecast: { boxes: [], arrows: [] }, dropped: [] });
  assert.match(app.textContent, /Preparing forecast…/, 'a status of another run is ignored');
  status(asked.runId, 'ready', { forecast, dropped: [] });
  await settle();
  assert.equal(byClass('git-meaning')[0].textContent, 'Forecast from docs and tests of feat/api; no code read.');
  assert.deepEqual(byClass('git-pane-side').map(item => item.textContent), ['Left', 'Forecast ·']);
  assert.equal(byClass('git-pane-ref')[1].textContent, 'feat/api');
  assert.equal(btn('⇄').disabled, true);
  const [left, right] = byClass('git-map');
  const billing = cardsOf(right).find(item => item.firstElementChild.dataset.node === 'forecast:Billing');
  assert.ok(billing && billing.className.split(' ').includes('forecast'));
  assert.equal(all(billing).find(item => item.className === 'git-card-badge').textContent, 'forecast');
  assert.ok(cardsOf(right).find(item => item.firstElementChild.dataset.node === frontend.id).className.split(' ').includes('forecast'));
  assert.ok(!cardsOf(left).some(item => item.className.split(' ').includes('forecast')), 'the left map is the plain base');
  assert.equal(cardsOf(left).length, 2);

  billing.firstElementChild.click();
  const link = btn('docs/plan.md:7');
  link.click();
  assert.deepEqual(messages.at(-1), { type: 'git-open-file', path: 'docs/plan.md', line: 7, commit: data.head });

  btn('Forecast with AI').click();
  const llm = messages.findLast(item => item.type === 'git-forecast');
  assert.deepEqual([llm.method, llm.runId > asked.runId], ['llm', true]);
  assert.ok(btn('Cancel forecast'));
  status(llm.runId, 'running', { method: 'llm', agent: 'Claude CLI', startedAt: now() });
  assert.match(app.textContent, /Running Claude CLI… 0:00/);
  tickClock(12);
  assert.match(app.textContent, /Running Claude CLI… 0:12/);
  btn('Cancel forecast').click();
  assert.deepEqual(messages.at(-1), { type: 'git-forecast-cancel' });
  assert.doesNotMatch(app.textContent, /Running Claude CLI/);
  status(llm.runId, 'ready', { method: 'llm', forecast: { boxes: [], arrows: [] }, dropped: [] });
  assert.ok(cardsOf(byClass('git-map')[1]).some(item => item.className.split(' ').includes('forecast')), 'a cancelled run cannot come back');

  btn('Forecast').click();
  await settle();
  assert.match(byClass('git-meaning')[0].textContent, /^Left is main, right is feat\/api/);
  assert.deepEqual(byClass('git-pane-side').map(item => item.textContent), ['Left', 'Right']);
  assert.equal(btn('⇄').disabled, false);
  assert.ok(!cardsOf(byClass('git-map')[1]).some(item => item.className.split(' ').includes('forecast')));
  assert.equal(cardsOf(byClass('git-map')[1]).find(item => item.firstElementChild.dataset.node === db.id) !== undefined, true);
});

test('Git tab: turning Forecast on from inside a box only the right branch has shows the base map, not an empty one', async () => {
  const { btn, byClass, receive, settle, messages } = await mount();
  const { data, db } = gitComparison();
  const table = box('db/tables', 1, 'folder', 'Tables', { code: ['db.ts'] });
  db.children = [table.id];
  const withInside = { ...data, model: { ...data.model, nodes: [...data.model.nodes.filter(node => node.id !== db.id), db, table] } };
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data: withInside });
  await settle();
  byClass('git-card-inside').find(item => item.attributes['aria-label'] === 'Inside Database').click();
  await settle();
  assert.match(byClass('git-breadcrumb')[0].textContent, /Top level.*Database/s);
  btn('Forecast').click();
  const asked = messages.findLast(item => item.type === 'git-forecast');
  receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: 'baseline', runId: asked.runId, state: 'ready',
    forecast: { boxes: [{ id: frontend.id, level: 0, status: 'changed', evidence: [{ file: 'docs/plan.md', line: 7 }], reason: 'x' }], arrows: [] }, dropped: [] });
  await settle();
  assert.doesNotMatch(byClass('git-breadcrumb')[0].textContent, /Database/);
  assert.ok(byClass('git-card-main').some(item => item.dataset.node === frontend.id), 'the forecast map shows the base boxes');
});

test('Git tab: a stored forecast shows when Forecast is turned on, without a new run; the Claude CLI one first', async () => {
  const { app, btn, byClass, messages, receive, settle } = await mount();
  const { data } = gitComparison();
  btn('Git').click();
  receive({ type: 'git-graph-result', data: graphData });
  byClass('git-lane-label')[1].click();
  receive({ type: 'git-compare-result', data });
  await settle();
  const llm = { forecast: { boxes: [{ newName: 'Stripe API', level: 0, status: 'added', evidence: [{ file: 'docs/plan.md', line: 4 }], reason: 'calls Stripe' }], arrows: [] }, dropped: [] };
  receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: 'llm', state: 'ready', stored: true, createdAt: '2026-12-08T00:00:00.000Z', ...llm });
  receive({ type: 'git-forecast-status', base: 'other', head: data.head, method: 'baseline', state: 'ready', stored: true, ...llm });
  await settle();
  assert.equal(byClass('git-map').length && byClass('git-map')[1].textContent.includes('Stripe API'), false, 'nothing shows before Forecast is on');
  const sent = messages.length;
  btn('Forecast').click();
  await settle();
  assert.equal(messages.slice(sent).filter(item => item.type === 'git-forecast').length, 0, 'no new run');
  assert.match(app.textContent, /Showing the AI forecast: 1 box, 0 arrows\. Saved from an earlier run\./);
  assert.ok(byClass('git-map')[1].textContent.includes('Stripe API'));
  btn('Show rules baseline').click();
  const asked = messages.findLast(item => item.type === 'git-forecast');
  assert.equal(asked.method, 'baseline', 'without a stored baseline, showing it runs it');
});


async function openGitComparison(fields) {
  const view = await mount();
  const comparison = gitComparison();
  view.btn('Git').click();
  view.receive({ type: 'git-graph-result', data: graphData });
  view.byClass('git-lane-label')[1].click();
  view.receive({ type: 'git-compare-result', data: { ...comparison.data, ...fields } });
  await view.settle();
  return { ...view, ...comparison };
}

test('Git tab: the summary strip shows one chip per non-zero status, in order, under the graph and above the maps', async () => {
  const { app, byClass } = await openGitComparison();
  assert.deepEqual(byClass('git-count').map(chip => chip.textContent), ['+1 added', '~1 changed', '−1 removed']);
  assert.deepEqual(byClass('git-count').map(chip => chip.className.split(' ').find(name => name.startsWith('git-count-'))),
    ['git-count-added', 'git-count-changed', 'git-count-removed']);
  assert.equal(byClass('git-no-change').length, 0);
  const text = app.textContent;
  assert.ok(text.indexOf('Click a branch in the graph') < text.indexOf('+1 added'));
  assert.ok(text.indexOf('+1 added') < text.indexOf('Fit'));
  assert.equal(byClass('git-outside-map').length, 0);
});

test('Git tab: the strip counts moved, affected and unanalysed boxes at the current level', async () => {
  const database = box('@runtime/db', 0, 'store', 'Database', { code: ['db.ts'] });
  const { byClass } = await openGitComparison({ baseNodes: [...system.nodes, database].map(compact), ghostNodes: [],
    model: { ...system, nodes: [...system.nodes, database] },
    overlay: { boxes: { [frontend.id]: { status: 'moved', text: 'Moved' }, [api.id]: { status: 'affected', text: 'Depends' },
      [database.id]: { status: 'unanalysed', text: 'Not analysed' } }, flows: [] } });
  assert.deepEqual(byClass('git-count').map(chip => chip.textContent),
    ['↔1 moved', '1 depend on changed code', '1 changed, not analysed']);
});

test('Git tab: a status chip marks the matching boxes in both maps, a second click or the timer clears it', async () => {
  const { btn, byClass, maps, tickClock, db } = await openGitComparison();
  const marked = () => byClass('git-card').filter(item => item.className.split(' ').includes('git-focus')).map(item => item.firstElementChild.dataset.node);
  assert.deepEqual(marked(), []);
  btn('+1 added').click();
  assert.deepEqual(marked(), [db.id]);
  assert.deepEqual(maps().map(cy => cy.nodes('.git-focus').map(item => item.id())), [[], [db.id]]);
  assert.equal(btn('+1 added').attributes['aria-pressed'], 'true');
  // Another chip replaces it; the same chip again clears it.
  btn('−1 removed').click();
  assert.deepEqual(marked(), [api.id]);
  btn('−1 removed').click();
  assert.deepEqual(marked(), []);
  btn('~1 changed').click();
  assert.deepEqual(marked(), [frontend.id, frontend.id]);
  tickClock(4);
  assert.deepEqual(marked(), []);
  assert.deepEqual(maps().map(cy => cy.nodes('.git-focus').length), [0, 0]);
});

test('Git tab: the toolbar holds every action in one row, with the primary one marked', async () => {
  const { app, byClass } = await openGitComparison({ architectureMapAvailable: true });
  const bar = byClass('git-toolbar-actions');
  assert.equal(bar.length, 1);
  const labels = all(bar[0]).filter(item => item.tagName === 'button').map(item => item.textContent);
  assert.deepEqual(labels, ['Show on the architecture map', 'Forecast', 'Summarise this branch', 'Refresh', 'Fetch']);
  assert.ok(all(bar[0]).some(item => item.tagName === 'input' && item.attributes.type === undefined && item.type === 'checkbox'));
  assert.match(bar[0].textContent, /include code excerpts/);
  const primary = all(bar[0]).filter(item => item.tagName === 'button' && item.className.split(' ').includes('primary'));
  assert.deepEqual(primary.map(item => item.textContent), ['Show on the architecture map']);
  assert.equal(byClass('git-summary-actions').length + byClass('git-forecast-actions').length, 0);
  assert.ok(app.textContent.indexOf('Fetch') < app.textContent.indexOf('Fit'));
});

test('Git tab: the status line is one muted line under the toolbar', async () => {
  const { app, btn, byClass, messages, receive, data } = await openGitComparison();
  btn('Forecast').click();
  const asked = messages.findLast(item => item.type === 'git-forecast');
  receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: 'baseline', runId: asked.runId, state: 'ready',
    forecast: { boxes: [], arrows: [] }, dropped: [] });
  const line = byClass('git-status-line');
  assert.equal(line.length, 1);
  assert.match(line[0].textContent, /^Showing the rules baseline: 0 boxes, 0 arrows\./);
  assert.ok(line[0].className.split(' ').includes('muted'));
  assert.ok(app.textContent.indexOf('Fetch') < app.textContent.indexOf('Showing the rules baseline'));
});

test('Git tab: the legend lists only the statuses present, the Legend toggle shows all, Forecast adds its dashed mark', async () => {
  const { btn, byClass, messages, receive, settle, data } = await openGitComparison();
  const items = () => byClass('git-legend-item').map(item => item.textContent);
  assert.deepEqual(items(), ['Added', 'Removed', 'Changed']);
  assert.equal(btn('Legend').attributes['aria-pressed'], 'false');
  btn('Legend').click();
  assert.deepEqual(items(), ['Added', 'Removed', 'Changed', 'Moved', 'Depends on changed code', 'Changed, not analysed']);
  assert.equal(btn('Legend').attributes['aria-pressed'], 'true');
  btn('Legend').click();
  assert.deepEqual(items(), ['Added', 'Removed', 'Changed']);
  btn('Forecast').click();
  const asked = messages.findLast(item => item.type === 'git-forecast');
  receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: 'baseline', runId: asked.runId, state: 'ready',
    forecast: { boxes: [{ id: frontend.id, level: 0, status: 'changed', evidence: [], reason: 'x' }], arrows: [] }, dropped: [] });
  await settle();
  assert.ok(items().includes('Forecast (dashed)'));
});

test('Git tab: the hints live in title attributes, not in rows of text', async () => {
  const { app, btn, byClass } = await openGitComparison();
  assert.equal(byClass('git-map-hint').length, 0);
  assert.doesNotMatch(app.textContent, /Drag to move both maps/);
  for (const name of ['Fit', '+', '−']) assert.match(btn(name).title, /Drag to move both maps\. Ctrl or Cmd and scroll to zoom\./);
  const graph = byClass('git-graph')[0];
  assert.match(graph.title, /Click a branch in the graph to replace Left\./);
  assert.equal(graph.attributes['aria-description'], graph.title);
  assert.ok(byClass('git-graph-note')[0].className.split(' ').includes('muted'));
});


test('Git tab: with Forecast on, the strip counts and the chip focus follow the forecast rows the maps show', async () => {
  const { btn, byClass, messages, receive, settle, data, tickClock } = await openGitComparison();
  btn('Forecast').click();
  const asked = messages.findLast(item => item.type === 'git-forecast');
  receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: 'baseline', runId: asked.runId, state: 'ready',
    forecast: { boxes: [{ id: frontend.id, level: 0, status: 'changed', evidence: [], reason: 'x' }], arrows: [] }, dropped: [] });
  await settle();
  assert.deepEqual(byClass('git-count').map(chip => chip.textContent), ['~1 changed']);
  btn('~1 changed').click();
  const marked = () => byClass('git-card').filter(item => item.className.split(' ').includes('git-focus')).map(item => item.firstElementChild.dataset.node);
  assert.deepEqual(marked(), [frontend.id, frontend.id]);
  tickClock(4);
});

test('Git tab: the maps are scrolled into view after the redraw, not before', async () => {
  const { btn, byClass } = await openGitComparison();
  const before = btn('+1 added');
  let fresh;
  byClass('git-maps')[0].scrollIntoView = () => { fresh = btn('+1 added') !== before; };
  btn('+1 added').click();
  assert.equal(fresh, true);
});

test('Git tab: a highlight ends when the level changes, Forecast is toggled, or the tab is left', async () => {
  const { btn, byClass, receive, settle, messages, data } = await openGitComparison();
  const pressed = () => byClass('git-count').filter(chip => chip.attributes['aria-pressed'] === 'true').length;
  btn('~1 changed').click();
  assert.equal(pressed(), 1);
  byClass('git-card-inside')[0].click();
  await settle();
  assert.equal(pressed(), 0, 'Inside');
  btn('Top level').click();
  btn('+1 added').click();
  assert.equal(pressed(), 1);
  btn('Forecast').click();
  assert.equal(pressed(), 0, 'Forecast on');
  const asked = messages.findLast(item => item.type === 'git-forecast');
  receive({ type: 'git-forecast-status', base: data.base, head: data.head, method: 'baseline', runId: asked.runId, state: 'ready',
    forecast: { boxes: [{ id: frontend.id, level: 0, status: 'changed', evidence: [], reason: 'x' }], arrows: [] }, dropped: [] });
  btn('~1 changed').click();
  assert.equal(pressed(), 1);
  btn('Project').click();
  btn('Git').click();
  assert.equal(pressed(), 0, 'tab left');
});

test('Git tab: the pan and zoom hint stays available to screen readers and as a short caption', async () => {
  const { btn, byClass } = await openGitComparison();
  assert.match(byClass('git-maps')[0].attributes['aria-description'], /Drag to move both maps\. Ctrl or Cmd and scroll to zoom\./);
  assert.equal(byClass('git-map-caption')[0].textContent, 'Drag to move · Ctrl/Cmd+scroll to zoom');
  assert.ok(byClass('git-map-caption')[0].className.split(' ').includes('muted'));
  assert.match(btn('Fit').title, /Drag to move/);
});

test('Git tab: forecast and summary runs have distinct Cancel buttons', async () => {
  const { btn, byClass, messages } = await openGitComparison();
  btn('Forecast').click();
  btn('Summarise this branch').click();
  assert.ok(btn('Cancel forecast') && btn('Cancel summary'));
  assert.equal(btn('Cancel'), undefined);
  assert.ok(messages.length);
  assert.ok(byClass('git-toolbar-actions').length);
});

// Project tab: the explained folder tree.
const treeRow = (path, fields = {}) => ({ kind: 'folder', path, name: path.split('/').at(-1), chain: null, files: 10, sample: [], children: [],
  test: false, open: true, depth: path.split('/').length - 1, app: false, ...fields });
const treeFileRow = (path, fields = {}) => ({ kind: 'file', path, name: path.split('/').at(-1), chain: null, children: [],
  test: false, open: false, depth: path.split('/').length - 1, ...fields });
const treeFrontend = treeRow('frontend', { files: 166, app: true, boxId: 'box:@runtime/frontend', boxKind: 'app',
  sample: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
  children: [treeRow('frontend/apps', { files: 69, sample: ['x.ts'] }), treeFileRow('frontend/a.ts')] });
const treeApi = treeRow('backend', { files: 153, app: true, routes: 59, boxId: 'box:@runtime/api', boxKind: 'service', name: 'backend', chain: 'backend/src/cct' });
const treeDocs = treeRow('docs', { files: 281, sample: ['README.md'], children: [treeFileRow('docs/README.md')] });
const treeTools = treeRow('tools', { files: 12 });
const treeMessage = (extra = {}) => ({ type: 'project-tree', fingerprint: 'revision', rows: [treeFrontend, treeApi, treeDocs, treeTools],
  rootFiles: { names: ['README.md', 'AGENTS.md'], count: 9 }, quickLinks: ['AGENTS.md', 'README.md'],
  dotFolders: { path: '.agents · .github', name: '.agents · .github', chain: null, files: 44, sample: [], children: [], test: false, open: false, depth: 0 },
  sentences: {
    frontend: { text: 'Two web apps', sources: ['readme:frontend/README.md:3'], from: 'readme' },
    'frontend/apps': { text: 'The apps', sources: ['files'], from: 'ai', readmeOutdated: true },
    backend: { text: 'Python backend', sources: ['model:box:@runtime/api'], from: 'model' },
    docs: { text: 'Requirements', sources: ['files'], from: 'ai' },
    tools: { text: 'no description', sources: [], from: 'none' } },
  status: { state: 'running', undescribed: 0 }, ...extra });
const treeMount = (fields) => mount({ intent: {}, ...fields }, { startView: 'overview', unified: true });
const treeRows = app => all(app).filter(node => (node.className || '').split(' ').includes('tree-row'));
const treeRowOf = (app, path) => treeRows(app).find(node => node.dataset.path === path);
const classOf = (node, name) => all(node).find(item => (item.className || '').split(' ').includes(name));

test('Project tab asks for the tree once per snapshot', async () => {
  const { messages, snapshot, btn } = await treeMount();
  btn('Git').click(); btn('Project').click();
  snapshot({ fingerprint: 'revision' });
  assert.equal(messages.filter(message => message.type === 'project-tree-request').length, 1);
  assert.equal(messages.find(message => message.type === 'project-tree-request').fingerprint, 'revision');
  snapshot({ fingerprint: 'other' });
  assert.equal(messages.filter(message => message.type === 'project-tree-request').length, 2);
});

test('Project tab shows the running notice and placeholders, and ignores other fingerprints', async () => {
  const { app, receive, messages } = await treeMount();
  receive(treeMessage({ fingerprint: 'stale' }));
  assert.equal(treeRows(app).length, 0);
  receive(treeMessage());
  assert.equal(classOf(app, 'tree-notice-text').textContent, '✦ AI is writing explanations from the scanned README, docs and code…');
  assert.equal(classOf(treeRowOf(app, 'tools'), 'tree-mean').textContent, 'no description');
  all(app).find(node => node.tagName === 'button' && node.textContent === 'Stop').click();
  assert.equal(messages.at(-1).type, 'project-tree-stop');
});

test('Project tab shows the done notice with Rewrite and the other states', async () => {
  const { app, receive, messages, btn } = await treeMount();
  receive(treeMessage({ status: { state: 'done', commit: '409f460', undescribed: 2 } }));
  assert.equal(classOf(app, 'tree-notice-text').textContent,
    '✦ AI wrote these explanations from the scanned README, docs and code · cached for commit 409f460 · 2 folders not described yet');
  btn('Rewrite').click();
  assert.deepEqual(messages.at(-1), { type: 'project-tree-rewrite', fingerprint: 'revision' });
  receive(treeMessage({ status: { state: 'no-engine', undescribed: 0 } }));
  assert.equal(classOf(app, 'tree-notice-text').textContent, 'No AI engine set up · showing README sentences');
  receive(treeMessage({ status: { state: 'failed', message: 'boom', undescribed: 0 } }));
  assert.equal(classOf(app, 'tree-notice-text').textContent, 'AI explanations failed: boom · showing README sentences');
  receive(treeMessage({ status: { state: 'stopped', undescribed: 0 } }));
  assert.equal(classOf(app, 'tree-notice-text').textContent, 'Stopped · showing README sentences');
});

test('Project tab offers Retry after a stop or a failure', async () => {
  const { receive, messages, btn } = await treeMount();
  for (const status of [{ state: 'stopped', undescribed: 0 }, { state: 'failed', message: 'boom', undescribed: 0 }]) {
    receive(treeMessage({ status }));
    btn('Retry').click();
    assert.deepEqual(messages.at(-1), { type: 'project-tree-request', fingerprint: 'revision' });
  }
});

test('Project tab redraws badges when the map data arrives after the tree', async () => {
  const { app, receive } = await treeMount();
  receive(treeMessage());
  assert.doesNotMatch(treeRowOf(app, 'backend').textContent, /contradicted/);
  receive({ type: 'unified', model: { contradicted: { 'box:@runtime/api': 2 } } });
  assert.match(treeRowOf(app, 'backend').textContent, /! 2 contradicted/);
});

test('Project tab: one click on a folder without subfolders shows its file rows', async () => {
  const { app, receive } = await treeMount();
  receive(treeMessage());
  assert.equal(classOf(classOf(treeRowOf(app, 'docs'), 'tree-toggle'), 'tree-twisty').textContent, '▸');
  assert.equal(treeRowOf(app, 'docs/README.md'), undefined);
  treeRowOf(app, 'docs').click();
  const fileRow = treeRowOf(app, 'docs/README.md');
  assert.ok(fileRow, 'file renders as a tree row');
  assert.equal(fileRow.dataset.kind, 'file');
  assert.equal(classOf(app, 'tree-files'), undefined, 'no chip container for files');
});

test('Project tab shows routes only on the folder that handles them', async () => {
  const { app, receive } = await treeMount();
  const api = treeRow('backend/api', { files: 8, routes: 59 });
  receive(treeMessage({ rows: [{ ...treeApi, chain: null, children: [api] }, treeDocs] }));
  assert.equal(classOf(treeRowOf(app, 'backend'), 'tree-count').textContent, '153 files');
  assert.equal(classOf(treeRowOf(app, 'backend/api'), 'tree-count').textContent, '59 routes');
});

test('Project tab quick links come from the tree, not the shortened root list', async () => {
  const { app, receive } = await treeMount();
  receive(treeMessage({ rootFiles: { names: ['.a', '.b', 'AGENTS.md', 'CLAUDE.md'], count: 9 }, quickLinks: ['AGENTS.md', 'docs/run/local-development.md', 'README.md'] }));
  const links = all(classOf(app, 'glance-links')).filter(node => node.tagName === 'button').map(node => node.textContent);
  assert.deepEqual(links, ['AGENTS.md', 'docs/run/local-development.md', 'README.md']);
});

test('Project tab rows toggle and show file rows aligned under their folder with no chips', async () => {
  const { app, receive, messages } = await treeMount();
  receive(treeMessage({
    sentences: {
      ...treeMessage().sentences,
      'frontend/a.ts': { text: 'Bootstraps the frontend.', sources: ['docstring:frontend/a.ts'], from: 'docstring' },
      'docs/README.md': { text: '', sources: [], from: 'none' }
    }
  }));
  assert.ok(treeRowOf(app, 'frontend/apps'));
  const fileRow = treeRowOf(app, 'frontend/a.ts');
  assert.ok(fileRow, 'direct file renders as a tree row under its open folder');
  assert.equal(fileRow.dataset.kind, 'file');
  assert.ok(classOf(fileRow, 'tree-icon-file'), 'file row has a file icon');
  assert.equal(classOf(fileRow, 'tree-chip'), undefined, 'no .tree-chip for files');
  assert.match(classOf(fileRow, 'tree-mean').textContent, /Bootstraps the frontend\./);
  assert.match(classOf(fileRow, 'tree-mean').textContent, /from docstring/);
  assert.match(classOf(fileRow, 'tree-mean').attributes.title || '', /from docstring/);

  // Clicking the file name opens the file in the editor
  classOf(fileRow, 'tree-file-name').click();
  assert.deepEqual(messages.at(-1), { type: 'open', file: 'frontend/a.ts', line: 1 });

  // Collapsing and expanding toggles children
  treeRowOf(app, 'frontend').click();
  assert.equal(treeRowOf(app, 'frontend/apps'), undefined);
  assert.equal(treeRowOf(app, 'frontend/a.ts'), undefined);
  treeRowOf(app, 'frontend').click();
  assert.ok(treeRowOf(app, 'frontend/apps'));
  assert.ok(treeRowOf(app, 'frontend/a.ts'));

  // File with no description shows muted em-dash
  treeRowOf(app, 'docs').click();
  const docRow = treeRowOf(app, 'docs/README.md');
  assert.equal(classOf(docRow, 'tree-mean').textContent, '—');
  assert.match(classOf(docRow, 'tree-mean').className, /tree-none/);
});

test('Project tab requests deep folder file explanations only on expand and skips docstrings', async () => {
  const { app, receive, messages } = await treeMount();
  const deepFolder = treeRow('a/b/c/d', {
    depth: 3, open: false, files: 2,
    children: [
      treeFileRow('a/b/c/d/doc.py', { depth: 4 }),
      treeFileRow('a/b/c/d/raw.py', { depth: 4 })
    ]
  });
  const root = treeRow('a', {
    depth: 0, open: true,
    children: [treeRow('a/b', {
      depth: 1, open: true,
      children: [treeRow('a/b/c', { depth: 2, open: true, children: [deepFolder] })]
    })]
  });
  receive(treeMessage({
    rows: [root],
    sentences: {
      a: { text: 'Root.', sources: ['files'], from: 'ai' },
      'a/b': { text: 'B.', sources: ['files'], from: 'ai' },
      'a/b/c': { text: 'C.', sources: ['files'], from: 'ai' },
      'a/b/c/d': { text: 'no description', sources: [], from: 'none' },
      'a/b/c/d/doc.py': { text: 'Has docstring.', sources: ['docstring:a/b/c/d/doc.py'], from: 'docstring' },
      'a/b/c/d/raw.py': { text: '', sources: [], from: 'none' }
    }
  }));
  // Open a/b/c/d
  treeRowOf(app, 'a/b/c/d').click();
  const explainMsg = messages.find(m => m.type === 'project-tree-explain');
  assert.ok(explainMsg, 'expanding deep folder sends project-tree-explain');
  assert.ok(explainMsg.paths.includes('a/b/c/d/raw.py'));
  assert.ok(!explainMsg.paths.includes('a/b/c/d/doc.py'), 'docstring file is not requested');
});

test('Project tab rows are keyboard operable through a real toggle button', async () => {
  const { app, receive } = await treeMount();
  receive(treeMessage());
  const row = () => treeRowOf(app, 'frontend');
  const toggle = () => classOf(row(), 'tree-toggle');
  assert.equal(row().attributes.role, undefined, 'the row is a plain container');
  assert.equal(row().attributes.tabindex, undefined);
  assert.equal(toggle().tagName, 'button');
  assert.equal(toggle().attributes['aria-expanded'], 'true');
  toggle().click();
  assert.equal(toggle().attributes['aria-expanded'], 'false');
  assert.equal(treeRowOf(app, 'frontend/apps'), undefined);
  toggle().click();
  assert.equal(toggle().attributes['aria-expanded'], 'true');
  assert.ok(treeRowOf(app, 'frontend/apps'));
  assert.ok(classOf(row(), 'tree-go'), 'Architecture › stays a sibling control');
  assert.equal(treeRowOf(app, 'tools').attributes['aria-expanded'], undefined);
});

test('a repeat project-tree message does not ask for the tree again', async () => {
  const { receive, messages } = await treeMount();
  receive(treeMessage());
  receive(treeMessage({ status: { state: 'done', commit: '409f460', undescribed: 0 } }));
  assert.equal(messages.filter(message => message.type === 'project-tree-request').length, 1);
});

test('the README summary shows until a glance arrives, then the glance replaces it', async () => {
  const { app, receive } = await treeMount({ overview: { summary: 'README summary text.', source: { file: 'README.md', line: 1 } } });
  assert.match(app.textContent, /README summary text\./);
  receive(treeMessage());
  assert.match(app.textContent, /README summary text\./);
  receive(treeMessage({ glance: { conclusion: 'A travel shop.', points: [], sources: [] } }));
  assert.doesNotMatch(app.textContent, /README summary text\./);
  assert.match(app.textContent, /A travel shop\./);
});

test('Project tab shows one source link per file: the overview link wins over the quick link', async () => {
  const { app, receive } = await treeMount({ overview: { summary: 'README summary text.', source: { file: 'README.md', line: 3 } } });
  receive(treeMessage());
  const labels = all(app).filter(node => node.tagName === 'button' && (node.className || '').split(' ').includes('source')).map(node => node.textContent);
  assert.deepEqual(labels.filter(label => label.startsWith('README.md')), ['README.md:3']);
  assert.ok(labels.includes('AGENTS.md'));
});

test('Project tab hides nothing and keeps HTTP workflows', async () => {
  const { app, receive } = await treeMount({ edges: [{ id: 'e', kind: 'http', method: 'GET', route: '/x', source: 'file:api/main.ts', target: 'file:api/main.ts' }] });
  const message = treeMessage();
  receive(message);
  const paths = treeRows(app).map(node => node.dataset.path);
  for (const path of ['frontend', 'frontend/apps', 'backend', 'docs', 'tools', 'root files', '.agents · .github']) assert.ok(paths.includes(path), path);
  assert.match(app.textContent, /Supporting/);
  assert.match(app.textContent, /HTTP workflows/);
  assert.doesNotMatch(app.textContent, /Component responsibilities/);
});

test('Project tab shows route counts, contradicted badge and Architecture link', async () => {
  const { app, receive, messages, btn } = await treeMount();
  receive({ type: 'unified', model: { contradicted: { 'box:@runtime/api': 2 } } });
  receive(treeMessage());
  assert.equal(classOf(treeRowOf(app, 'backend'), 'tree-count').textContent, '59 routes');
  assert.equal(classOf(treeRowOf(app, 'frontend'), 'tree-count').textContent, '166 files');
  assert.match(treeRowOf(app, 'backend').textContent, /! 2 contradicted/);
  assert.doesNotMatch(treeRowOf(app, 'frontend').textContent, /contradicted/);
  const open = classOf(treeRowOf(app, 'docs'), 'tree-go');
  assert.equal(open.textContent, 'Open ›');
  open.click();
  assert.deepEqual(messages.at(-1), { type: 'project-tree-open', path: 'docs' });
  assert.equal(classOf(treeRowOf(app, '.agents · .github'), 'tree-go'), undefined);
  const go = classOf(treeRowOf(app, 'backend'), 'tree-go');
  assert.equal(go.textContent, 'Architecture ›');
  go.click();
  assert.deepEqual(messages.at(-1), { type: 'test-reveal', id: 'box:@runtime/api' });
  assert.equal(messages.filter(message => message.type === 'project-tree-open').length, 1);
});

test('Project tab opened row links its README source and marks outdated READMEs', async () => {
  const { app, receive, messages } = await treeMount();
  receive(treeMessage());
  treeRowOf(app, 'frontend').click();
  treeRowOf(app, 'frontend').click();
  const link = all(classOf(app, 'tree-basis')).find(node => node.tagName === 'button' && node.textContent === 'frontend/README.md:3');
  assert.ok(link);
  link.click();
  assert.deepEqual(messages.at(-1), { type: 'open', file: 'frontend/README.md', line: 3 });
  assert.equal(classOf(treeRowOf(app, 'frontend/apps'), 'tree-code').textContent, 'code');
});

test('Project at a glance shows the conclusion, points and only the links that exist', async () => {
  const { app, receive, messages } = await treeMount();
  receive(treeMessage({ glance: { conclusion: 'A travel shop.', points: ['Two apps', 'One API'], sources: [] },
    status: { state: 'done', commit: '409f460', undescribed: 0 } }));
  const glance = classOf(app, 'project-glance');
  assert.match(glance.textContent, /A travel shop\./);
  assert.match(glance.textContent, /Two apps/);
  const links = all(glance).filter(node => node.tagName === 'button').map(node => node.textContent);
  assert.deepEqual(links, ['AGENTS.md', 'README.md']);
});

test('Project tab renders only open rows of a large tree', async () => {
  const { app, receive } = await treeMount();
  const deep = Array.from({ length: 2000 }, (_, index) => treeRow(`big/a/b/c${index}`, { open: false, depth: 3 }));
  const big = treeRow('big', { children: [treeRow('big/a', { children: [treeRow('big/a/b', { open: false, depth: 2, children: deep })], depth: 1 })] });
  receive(treeMessage({ rows: [big] }));
  assert.equal(treeRows(app).filter(node => node.dataset.path.startsWith('big')).length, 3);
});

test('contradicted badges in the Project tab are buttons that open the answer card on the box', async () => {
  const { app, receive, messages, btn } = await treeMount();
  receive({ type: 'unified', model: { contradicted: { 'box:@runtime/api': 2, 'box:@runtime/frontend': 1 } } });
  receive(treeMessage());
  const badge = classOf(treeRowOf(app, 'backend'), 'tree-bad');
  assert.equal(badge.tagName, 'button');
  assert.equal(badge.textContent, '! 2 contradicted');
  assert.equal(badge.attributes['aria-label'], 'Show 2 contradicted claims of backend');
  const chip = classOf(app, 'tree-chip-bad');
  assert.equal(chip.tagName, 'button');
  assert.equal(chip.textContent, '! 3 contradicted');
  assert.equal(chip.attributes['aria-label'], 'Show 3 contradicted claims of the project');
  chip.click();
  assert.deepEqual(messages.at(-1), { type: 'test-contradictions', id: undefined });
  assert.match(app.textContent, /Unified graph/);
  btn('Project').click();
  badge.click();
  assert.deepEqual(messages.slice(-2), [{ type: 'test-reveal', id: 'box:@runtime/api' },
    { type: 'test-contradictions', id: 'box:@runtime/api' }]);
});
