const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class Element {
  constructor(tagName) {
    Object.assign(this, { tagName, children: [], attributes: {}, listeners: {}, dataset: {}, style: {}, clientWidth: 1200 });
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
  const context = vm.createContext({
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
  for (const name of ['architecture-view.js', 'git-view.js', 'map.js']) {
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
  return { app, messages, byClass, btn, card, doubleClick, key, snapshot, resize, receive };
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

test('tabs are Project, Architecture, Git, Ask Codex and History link and omit retired perspectives', async () => {
  const { app, btn, byClass, messages } = await mount({ intent: {}, review: {}, focus: { nodes: [frontend.id] } },
    { remembered: { tab: 'focus' } });
  assert.deepEqual(byClass('tab').map(tab => tab.textContent), ['Project', 'Architecture', 'Git', 'Ask Codex']);
  assert.equal(btn('Architecture').attributes['aria-current'], 'page');
  btn('Architecture history').click();
  assert.equal(messages.at(-1).type, 'open-history');
  for (const label of ['Map', 'Agent view', 'Open agent view', 'Intent', 'Assessment', 'Review', 'Review changes', 'Git paths']) {
    assert.equal(btn(label), undefined, label);
  }
  assert.doesNotMatch(app.textContent, /Change Review/);
});

test('Git compares branches, shows head and removed evidence, and preserves map scope between modes', async () => {
  const { app, btn, card, byClass, messages, receive } = await mount();
  const target = 'refs/heads/main', branch = 'refs/heads/feat/api';
  btn('Git').click();
  assert.equal(messages.at(-1).type, 'git-overview');
  receive({ type: 'git-cancelled', operation: 'git-overview' });
  assert.equal(messages.filter(message => message.type === 'git-overview').length, 1);
  btn('Refresh').click();
  receive({ type: 'git-overview-result', data: {
    target: { ref: target }, boxTitles: { [frontend.id]: frontend.title },
    branches: [{ ref: branch, label: 'feat/api', authors: ['Author'], lastCommit: null,
      aheadBehind: { ahead: 1, behind: 0 }, files: ['db.ts'], boxes: [frontend.id],
      overlaps: [], conflict: { state: 'clean' }, mine: true }]
  } });
  btn('Others').click();
  assert.match(app.textContent, /No branches match/);
  btn('Mine').click();
  btn('feat/api').click();
  assert.deepEqual(messages.at(-1), { type: 'git-compare', branch, mode: 'three-dot' });

  const db = box('@runtime/db', 0, 'store', 'Database', { code: ['db.ts'] });
  const file = { path: 'db.ts', status: 'A', add: 2, del: 0 };
  const data = {
    target, branch, base: 'a'.repeat(40), head: 'b'.repeat(40), mode: 'three-dot',
    summaryOptions: { cli: true, agent: 'Claude Code' },
    ghostNodes: [api], files: [file], commitsByBox: {},
    model: { ...system, nodes: system.nodes.filter(node => node !== api).concat(db),
      edges: [{ from: frontend.id, to: db.id, kind: 'db', label: 'Read' }] },
    overlay: { boxes: { [api.id]: { status: 'removed', text: 'Removed' }, [db.id]: { status: 'added', text: 'Added' } },
      flows: [
        { from: frontend.id, to: api.id, kind: 'http', label: 'Request', status: 'removed',
          evidence: { base: [{ file: 'api/main.ts', line: 4 }], head: [] } },
        { from: frontend.id, to: db.id, kind: 'db', label: 'Read', status: 'added',
          evidence: { base: [], head: [{ file: 'db.ts', line: 2 }] } }
      ] },
    diff: { summary: { openAt: apps.id, counts: { files: 1, flows: { added: 1 }, boxes: { added: 1 } } },
      boxes: [{ id: api.id, level: 0, status: 'removed', files: [], behaviours: { added: [], removed: [] }, facts: { added: [], removed: [] } },
        { id: db.id, level: 0, status: 'added', files: [file], behaviours: { added: [], removed: [] }, facts: { added: [], removed: [] } }] }
  };
  receive({ type: 'git-compare-result', data });
  assert.ok(card(customer.id));
  btn('Show at Level 0').click();
  assert.match(card(api.id).className, /chg-removed/);
  assert.match(card(db.id).className, /chg-added/);
  assert.match(byClass('architecture-edge-label').map(label => label.textContent).join(' '), /Request \(removed\).*Read \(new\)/);
  byClass('architecture-edge-control')[0].click();
  btn('api/main.ts:4').click();
  assert.deepEqual(messages.at(-1), { type: 'open-code', path: 'api/main.ts', line: 4, side: 'base', commit: data.head });

  btn('Back').click();
  assert.ok(card(customer.id));
  btn('Files').click();
  btn('Open diff').click();
  assert.deepEqual(messages.at(-1), { type: 'git-open-diff', file: 'db.ts', base: data.base, head: data.head });
  btn('Map').click();
  assert.ok(card(customer.id));
  btn('Forward').click();
  assert.ok(card(db.id));

  const summaryStatus = (state, fields) => receive({ type: 'git-summary-status', base: data.base, head: data.head, state, ...fields });
  btn('Send to Claude Code chat').click();
  assert.equal(messages.at(-1).type, 'git-summary-agent');
  summaryStatus('waiting', { agent: 'Claude Code' });
  assert.match(app.textContent, /Waiting for Claude Code… send the request in its chat\./);
  summaryStatus('timeout', { agent: 'Claude Code' });
  assert.match(app.textContent, /Claude Code did not answer within 5 minutes/);
  btn('Summarise this branch').click();
  assert.deepEqual(messages.at(-1), { type: 'git-summarise', base: data.base, head: data.head, includeCode: false });
  summaryStatus('ready', { sentences: [{ text: 'Adds a database.', refs: [db.id, `${frontend.id}->${db.id}:db`], ai: true }] });
  assert.match(app.textContent, /✦ AIAdds a database/);
  const summaryList = byClass('git-summary-sentences')[0];
  const summarySiblings = all(app).find(node => node.children.includes(summaryList)).children;
  const summaryNote = summarySiblings[summarySiblings.indexOf(summaryList) + 1];
  assert.equal(summaryNote?.textContent, 'AI-written. References are checked against the diff; the wording is not verified.');
  btn('Files').click();
  byClass('git-summary-refs')[0].firstElementChild.click();
  assert.equal(card(db.id).attributes['aria-pressed'], 'true');

  btn('Architecture').click();
  receive({ type: 'git-focus-start', branch, target, mode: data.mode });
  assert.equal(btn('Git').attributes['aria-current'], 'page');
  receive({ type: 'git-compare-result', data: { ...data, focusId: api.id, summaryOptions: { cli: false, agent: null } } });
  assert.equal(card(api.id).attributes['aria-pressed'], 'true');
  assert.equal(btn('Summarise this branch').disabled, true);
  assert.equal(btn('Send to Claude Code chat'), undefined);
  assert.match(app.textContent, /Connect a coding agent, or install the Claude or Codex CLI, to summarise\./);
});

test('Git comparison attributes borrowed card descriptions in the details panel', async () => {
  const { card, byClass, receive } = await mount();
  const target = 'refs/heads/main', branch = 'refs/heads/feat/api', mode = 'three-dot';
  const model = { ...system, nodes: [{ ...frontend, describedBy: 'current-map' }, ...system.nodes.slice(1)] };
  receive({ type: 'git-focus-start', branch, target, mode });
  receive({ type: 'git-compare-result', data: {
    target, branch, mode, base: 'a'.repeat(40), head: 'b'.repeat(40),
    model, files: [], ghostNodes: [], commitsByBox: {}, overlay: { boxes: {}, flows: [] },
    diff: { boxes: [], summary: { openAt: null, counts: { files: 0, flows: {}, boxes: {} } } }
  } });
  const note = 'description from the current map';
  card(frontend.id).click();
  assert.ok(byClass('architecture-details')[0].textContent.includes(note));
  card(api.id).click();
  assert.ok(!byClass('architecture-details')[0].textContent.includes(note));
});

test('Git surfaces unmapped renames in overview, comparison header and Files mode', async () => {
  const { app, btn, byClass, receive } = await mount();
  const target = 'refs/heads/main', branch = 'refs/heads/chore/rename-ui';
  const file = { path: 'frontend/packages/design-system/button.ts', from: 'frontend/packages/ui/button.ts', status: 'R', add: 0, del: 0 };
  const regrouped = { path: 'backend/regrouped.ts', status: 'D', add: 0, del: 4 };
  const oldGroup = { ...api, id: 'box:backend/old-group', code: [regrouped.path, ...api.code] };
  const removed = { status: 'removed', from: oldGroup.id, to: api.id, kind: 'imports', label: 'Imports',
    evidence: { base: [{ file: regrouped.path, line: 1 }], head: [] } };
  btn('Git').click();
  receive({ type: 'git-overview-result', data: {
    target: { ref: target }, boxTitles: {},
    branches: [{ ref: branch, label: 'chore/rename-ui', authors: [], lastCommit: null,
      aheadBehind: { ahead: 1, behind: 0 }, files: [file.path], boxes: [], outsideMap: 1,
      overlaps: [], conflict: { state: 'clean' }, mine: true }]
  } });
  assert.equal(byClass('git-outside-map-chip')[0].textContent, 'outside map (1)');
  btn('chore/rename-ui').click();
  receive({ type: 'git-compare-result', data: {
    target, branch, base: 'a'.repeat(40), head: 'b'.repeat(40), mode: 'three-dot',
    ghostNodes: [oldGroup], files: [file, regrouped], model: system, overlay: { boxes: {}, flows: [removed] },
    diff: { boxes: [], summary: { openAt: null, unmapped: [file],
      unmappedGroups: [{ from: 'frontend/packages/ui', to: 'frontend/packages/design-system', files: 1 }],
      counts: { files: 2, flows: { added: 0 }, boxes: { added: 0 } } } }
  } });
  assert.match(byClass('git-outside-map')[0].textContent, /1 changed file is outside the map/);
  assert.match(byClass('git-outside-map')[0].textContent, /frontend\/packages\/ui → frontend\/packages\/design-system · 1 file/);
  assert.ok(byClass('architecture-card').length);
  assert.ok(byClass('architecture-card').every(card => card.dataset.node !== oldGroup.id));
  assert.match(app.textContent, /1 removed flow from regrouped boxes/);
  assert.ok(btn('backend/regrouped.ts:1'));
  btn('Files').click();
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

test('Back and Forward preserve a three-level drill across Project and Ask Codex tabs', async () => {
  const { btn, card, doubleClick, snapshot } = await mount();
  for (const node of [frontend, apps, customer]) doubleClick(node.id);
  assert.ok(card(main.id));
  btn('Project').click();
  snapshot({});
  btn('Ask Codex').click();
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
