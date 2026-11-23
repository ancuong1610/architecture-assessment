const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');

test('Open Map handles selection, file updates, the latest turn and claim navigation', { timeout: 15000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-map-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const extensionUri = { fsPath: path.resolve(__dirname, '..') };
  const folder = { uri: { fsPath: root, scheme: 'file' } };
  const commands = new Map();
  const documents = [];
  const clipboard = [];
  const notices = [];
  const executed = [];
  const errors = [];
  const events = new EventEmitter();
  const disposables = { dispose() {} };
  const watchers = [];
  let receive;
  let disposePanel;
  let panel;
  const vscode = {
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Active: 1, Beside: 2 },
    Uri: { file: fsPath => ({ fsPath }), joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
    extensions: { getExtension: () => ({ packageJSON: { version: '0.14.3' }, extensionUri }) },
    commands: { registerCommand: (id, fn) => commands.set(id, fn), executeCommand: (...args) => executed.push(args) },
    env: { clipboard: { writeText: text => clipboard.push(text) } },
    workspace: {
      workspaceFolders: [folder],
      registerTextDocumentContentProvider: () => disposables,
      onDidCloseTextDocument: () => disposables,
      onDidSaveTextDocument: () => disposables,
      getConfiguration: () => ({ get: () => undefined }),
      openTextDocument: async uri => ({ uri, lineCount: (await fs.readFile(uri.fsPath, 'utf8')).split('\n').length }),
      createFileSystemWatcher: ({ pattern }) => {
        const watcher = { pattern, onDidCreate: fn => { watcher.create = fn; }, onDidChange() {}, onDidDelete() {}, dispose() {} };
        watchers.push(watcher);
        return watcher;
      }
    },
    window: {
      createWebviewPanel: () => panel = {
        webview: {
          cspSource: 'https://vscode.example',
          asWebviewUri: uri => uri.fsPath,
          postMessage: message => events.emit(message.type, message),
          onDidReceiveMessage: fn => { receive = fn; }
        },
        onDidDispose: fn => { disposePanel = fn; }
      },
      showOpenDialog: () => [{ fsPath: path.join(root, 'analysis.json'), scheme: 'file' }],
      showErrorMessage: message => errors.push(message),
      showInformationMessage: message => notices.push(message),
      showWarningMessage: message => errors.push(message),
      showTextDocument: (doc, options) => documents.push({ doc, options })
    }
  };
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? vscode : load.call(this, id, ...args); };
  let activate;
  try {
    ({ activate } = require('../src/extension.cjs'));
  } finally {
    Module._load = load;
  }
  const write = (file, value) => fs.writeFile(path.join(root, file), JSON.stringify(value));
  await fs.mkdir(path.join(root, '.architecture-assessment/state'), { recursive: true });
  await fs.writeFile(path.join(root, 'main.js'), 'export function start() {}\nexport function retired() {}\n');
  const design = '# Design\n\nThe entry point is main.js.\n';
  await fs.writeFile(path.join(root, 'design.md'), design);
  await write('.architecture-assessment/claims.json', { claims: [
    { id: 'anchored', kind: 'structural', doc: 'design.md', quote: 'The entry point is main.js.',
      predicate: { op: 'exists', args: ['main.js'] } },
    { id: 'built', kind: 'structural', doc: 'design.md', quote: 'The entry point is main.js.', time: 'forward',
      predicate: { op: 'exists', args: ['main.js'] } },
    { id: 'unanchored', kind: 'structural', doc: 'design.md', quote: 'Text absent from the document.',
      lines: [2, 2], predicate: { op: 'exists', args: ['missing.js'] } }
  ] });
  await write('.architecture-assessment/state/turn-old-12.json', { session: 'old', index: 12, startedAt: 1, endedAt: 2 });
  await write('.architecture-assessment/state/turn-new-1.json', { session: 'new', index: 1, startedAt: 3, endedAt: 4 });

  activate({ subscriptions: [], extensionUri });
  t.after(() => disposePanel?.());
  await commands.get('architectureAssessment.open')();
  assert.match(panel.webview.html, /media\/map\.js/);
  const ready = once(events, 'snapshot');
  await receive({ type: 'ready' });
  const [{ snapshot }] = await ready;
  assert.equal(snapshot.lastTurn.index, 1);
  assert.equal(snapshot.intent.documentsChanged, undefined);
  const node = snapshot.nodes.find(item => item.file === 'main.js' && item.label === 'start');
  const removed = snapshot.nodes.find(item => item.file === 'main.js' && item.label === 'retired');
  const selection = path.join(root, '.architecture-assessment/selection.json');
  await receive({ type: 'map-selection', fingerprint: snapshot.fingerprint, ids: [node.id],
    nodes: [{ id: node.id, label: 'forged' }] });
  const selected = JSON.parse(await fs.readFile(selection, 'utf8'));
  assert.deepEqual(selected, { fingerprint: snapshot.fingerprint,
    nodes: [{ id: node.id, label: node.label, file: node.file, line: node.line }] });
  await receive({ type: 'map-selection', fingerprint: 'old', ids: [] });
  assert.equal(JSON.parse(await fs.readFile(selection, 'utf8')).nodes.length, 1);
  await receive({ type: 'map-selection', fingerprint: snapshot.fingerprint, ids: [] });
  await assert.rejects(fs.stat(selection), { code: 'ENOENT' });

  await receive({ type: 'open-claim', id: 'anchored', file: 'main.js', line: 1 });
  await receive({ type: 'open-claim', id: 'unanchored', line: 2 });
  assert.equal(documents[0].doc.uri.fsPath, path.join(root, 'design.md'));
  assert.equal(documents[0].options.selection.start.line, 2);
  assert.equal(documents[1].doc.uri.fsPath, path.join(root, 'design.md'));
  assert.equal(Object.hasOwn(documents[1].options, 'selection'), false);
  await receive({ type: 'copy-fix-prompt', id: 'anchored', text: 'forged' });
  await receive({ type: 'copy-fix-prompt', id: 'unknown', text: 'forged' });
  assert.deepEqual(clipboard, []);
  await receive({ type: 'copy-fix-prompt', id: 'built', text: 'forged' });
  const [built] = snapshot.intent.groups.find(group => group.value === 'outdated').claims;
  assert.deepEqual(clipboard, [[
    'The project document design.md:3 says: "The entry point is main.js.".',
    'The architecture check exists(main.js) returned PLANNED, NOW BUILT (document out of date).',
    ...(built.evidence.length ? [`Evidence: ${built.evidence.join('; ')}`] : []),
    'Update the project document to reflect the verified state of the code. Explain what changed in the document and why.'
  ].join('\n')]);
  assert.deepEqual(notices, ['Fix prompt copied']);
  await receive({ type: 'extract-claims' });
  assert.deepEqual(executed, [['architectureAssessment.extractClaims', folder]]);

  const focus = once(events, 'snapshot');
  await write('.architecture-assessment/view.json', { version: 1, fingerprint: snapshot.fingerprint,
    title: 'Agent highlight', nodes: [node.id], notes: ['Inspect this entry point.'] });
  const claimsPath = path.join(root, '.architecture-assessment/claims.json');
  const claims = JSON.parse(await fs.readFile(claimsPath, 'utf8'));
  const { ino, mtimeNs } = await fs.stat(claimsPath, { bigint: true });
  await write('.architecture-assessment/state/turn-new-2.json', { session: 'new', index: 2, startedAt: 5, endedAt: 6,
    changed: [node], attribution: { 'main.js': { source: 'agent' } },
    intent: { generation: [ino, mtimeNs].join(':'), statuses: [
      { claimId: 'anchored', value: 'pending', reason: 'source document changed in this turn' }
    ] } });
  assert.match(watchers[0].pattern, /view\.json.*claims\.json.*turn-\*\.json/);
  watchers[0].create();
  const [{ snapshot: updated }] = await focus;
  assert.deepEqual(updated.focus.notes, ['Inspect this entry point.']);
  assert.deepEqual(updated.focus.nodes, [node.id]);
  assert.equal(updated.lastTurn.index, 2);
  assert.equal(updated.lastTurn.nodes[0].source, 'agent');
  const [pending] = updated.intent.groups.find(group => group.value === 'unchecked').claims.filter(claim => claim.value === 'pending');
  assert.equal(pending.id, 'anchored');
  assert.equal(pending.line, 3);

  const refreshed = once(events, 'snapshot');
  const sha256 = createHash('sha256').update(design).digest('hex');
  await write('.architecture-assessment/claims.json', { ...claims, generated: { documents: [
    { doc: 'design.md', sha256 }, { doc: 'gone.md', sha256 }, { doc: 'edited.md', sha256 }
  ] } });
  await fs.writeFile(path.join(root, 'edited.md'), 'Changed document');
  await fs.writeFile(path.join(root, 'main.js'), 'export function start() { return 1; }\n');
  watchers[0].create();
  const [{ snapshot: next }] = await refreshed;
  assert.notEqual(next.fingerprint, updated.fingerprint);
  assert.equal(next.intent.groups.some(group => group.claims.some(claim => claim.value === 'pending')), false);
  assert.equal(next.intent.documentsChanged, 2);
  await receive({ type: 'map-selection', fingerprint: updated.fingerprint, ids: [node.id] });
  assert.equal(JSON.parse(await fs.readFile(selection, 'utf8')).fingerprint, next.fingerprint);
  await receive({ type: 'map-selection', fingerprint: updated.fingerprint, ids: [removed.id] });
  await assert.rejects(fs.stat(selection), { code: 'ENOENT' });

  await receive({ type: 'map-selection', fingerprint: next.fingerprint, ids: [node.id] });
  await write('analysis.json', { components: [{ component_id: 'imported', name: 'Imported component' }] });
  const importReady = once(events, 'snapshot');
  await receive({ type: 'import' });
  const [{ snapshot: imported }] = await importReady;
  assert.equal(imported.intent, undefined);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await fs.stat(selection).then(() => false, error => error.code === 'ENOENT')) break;
    await delay(10);
  }
  await receive({ type: 'map-selection', fingerprint: imported.fingerprint, ids: [imported.nodes[0].id] });
  await assert.rejects(fs.stat(selection), { code: 'ENOENT' });
  assert.deepEqual(errors, []);
});

test('Intent renders an actionable summary, collapses secondary claims and sends actions', async () => {
  class Element {
    constructor(tagName) { Object.assign(this, { tagName, children: [], attributes: {}, listeners: {}, open: false }); }
    append(...children) { this.children.push(...children); }
    replaceChildren() { this.children = []; }
    setAttribute(name, value) { this.attributes[name] = value; }
    addEventListener(name, listener) { this.listeners[name] = listener; }
    click() { this.listeners.click(); }
    set textContent(value) { this.text = value; }
    get textContent() { return (this.text ?? '') + this.children.map(child => child.textContent).join(''); }
  }
  const app = new Element('main');
  app.dataset = { startView: 'intent' };
  const messages = [];
  const events = {};
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ getState() {}, setState() {}, postMessage: message => messages.push({ ...message }) }),
    document: { querySelector: selector => selector === '#app' ? app : null, createElement: tag => new Element(tag) },
    window: { addEventListener: (name, listener) => { events[name] = listener; } }
  });
  const code = await fs.readFile(path.join(__dirname, '../media/map.js'), 'utf8');
  vm.runInContext(code, context);
  vm.runInContext('showNode = id => send("shown", { id })', context);
  const fileNode = { id: 'file:src/a.ts', kind: 'file', file: 'src/a.ts' };
  const render = intent => events.message({ data: { type: 'snapshot', snapshot: { nodes: [fileNode], edges: [], intent } } });
  const all = (node = app) => [node, ...node.children.flatMap(all)];
  const buttons = (label, node) => all(node).filter(item => item.tagName === 'button' && item.textContent === label);

  render({ available: false, groups: [] });
  assert.match(app.textContent, /No document claims yet\./);
  assert.match(buttons('Extract claims from docs')[0].className, /\bprimary\b/);
  buttons('Extract claims from docs')[0].click();
  assert.deepEqual(messages.at(-1), { type: 'extract-claims' });

  const items = (id, label, extra) => ({ id, label, doc: 'design.md', line: 3, ...extra });
  render({ available: true, documentsChanged: 2, groups: [
    { value: 'mismatch', claims: [items('mismatch', 'MISMATCH (contradicted)', {
      needsAttention: true, mapNode: fileNode.id, evidence: ['checked: package.json', 'src/a.ts:1']
    })] },
    { value: 'outdated', claims: [
      items('built', 'PLANNED, NOW BUILT (document out of date)', { needsAttention: true }),
      items('artifact', 'PLANNED, ARTIFACT EXISTS (plan itself not verified)', { needsAttention: true })
    ] },
    { value: 'open-plans', claims: [items('planned', 'OPEN WORK (planned, not built yet)')] },
    { value: 're-read', claims: [items('stale', 'HOLDS', { stale: true })] },
    { value: 'holds', claims: [items('holds', 'HOLDS')] },
    { value: 'unchecked', claims: [items('unchecked', 'UNCHECKED', { reason: 'import not resolved' }),
      items('descriptive', 'UNCHECKED', { reason: 'not structural', quote: 'A descriptive statement' }),
      items('pending', 'PENDING', { value: 'pending' })] }
  ] });
  assert.match(app.textContent, /1 mismatch · 2 outdated · 1 open plans · 1 to re-read · 1 hold · 3 not checkable/);
  assert.match(app.textContent, /2 documents changed since claims were extracted/);
  buttons('Re-extract')[0].click();
  assert.deepEqual(messages.at(-1), { type: 'extract-claims' });
  const groups = app.children.filter(item => item.className === 'intent-group');
  assert.deepEqual(groups.map(item => [item.tagName, item.children[0].textContent, item.open]), [
    ['details', 'Mismatch', true], ['details', 'Document out of date', true],
    ['details', 'Open plans', false], ['details', 'Re-read: code changed after the document', false],
    ['details', 'Holds', false], ['details', 'Unchecked', false]
  ]);
  assert.match(groups[0].textContent, /MISMATCH/);
  assert.match(groups[1].textContent, /PLANNED, NOW BUILT.+PLANNED, ARTIFACT EXISTS/);
  assert.match(groups[2].textContent, /OPEN WORK/);
  assert.match(groups[3].textContent, /STALE DOCUMENT/);
  assert.deepEqual(all(groups[0]).filter(item => item.tagName === 'p' &&
    /^(?:Checked|Evidence) · /.test(item.textContent)).map(item => item.textContent),
  ['Checked · package.json', 'Evidence · src/a.ts:1']);
  assert.match(groups[5].textContent, /Not checkable by static analysis \(descriptive\)A descriptive statement/);
  assert.match(groups[5].textContent, /Pending.*PENDING/);
  assert.equal(buttons('Open in document', groups[0]).length, 1);
  assert.equal(buttons('Show on map', groups[0]).length, 1);
  assert.equal(buttons('Copy fix prompt', groups[0]).length, 1);
  assert.equal(buttons('Copy fix prompt', groups[1]).length, 2);
  assert.equal(buttons('Copy fix prompt').length, 3);
  buttons('Open in document', groups[0])[0].click();
  buttons('Show on map', groups[0])[0].click();
  buttons('Copy fix prompt', groups[0])[0].click();
  assert.deepEqual(messages.slice(-3), [{ type: 'open-claim', id: 'mismatch' },
    { type: 'shown', id: fileNode.id }, { type: 'copy-fix-prompt', id: 'mismatch' }]);

  render({ available: true, documentsChanged: 0, groups: [] });
  assert.equal(buttons('Re-extract').length, 0);
  assert.match(app.textContent, /The claims file contains no claims\./);
  assert.equal(app.children.find(item => item.className === 'intent-summary').textContent, '0 mismatch');

  const { checkClaim } = require('../src/intent.cjs');
  const { groupIntentClaims } = require('../src/map-state.cjs');
  const runNode = { id: 'file:src/run.ts', kind: 'file', file: 'src/run.ts' };
  const graph = { nodes: [runNode], edges: [] };
  const forward = { id: 'run', kind: 'structural', time: 'forward', predicate: { op: 'exists', args: ['run.ts'] } };
  const intentGroups = groupIntentClaims({ claims: [forward], statuses: [checkClaim(graph, forward)], graph });
  assert.deepEqual(intentGroups.map(group => group.value), ['outdated']);
  events.message({ data: { type: 'snapshot', snapshot: { ...graph, intent: { available: true, groups: intentGroups } } } });
  assert.equal(buttons('Show on map').length, 1);
  buttons('Show on map')[0].click();
  assert.deepEqual(messages.at(-1), { type: 'shown', id: runNode.id });
});
