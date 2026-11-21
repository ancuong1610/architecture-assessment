const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

test('Open Map handles selection, file updates, the latest turn and claim navigation', { timeout: 15000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-map-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const extensionUri = { fsPath: path.resolve(__dirname, '..') };
  const folder = { uri: { fsPath: root, scheme: 'file' } };
  const commands = new Map();
  const documents = [];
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
    commands: { registerCommand: (id, fn) => commands.set(id, fn) },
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
  await fs.writeFile(path.join(root, 'design.md'), '# Design\n\nThe entry point is main.js.\n');
  await write('.architecture-assessment/claims.json', { claims: [
    { id: 'anchored', kind: 'structural', doc: 'design.md', quote: 'The entry point is main.js.',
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
  const [pending] = updated.intent.groups.find(group => group.value === 'pending').claims;
  assert.equal(pending.id, 'anchored');
  assert.equal(pending.line, 3);

  const refreshed = once(events, 'snapshot');
  await write('.architecture-assessment/claims.json', claims);
  await fs.writeFile(path.join(root, 'main.js'), 'export function start() { return 1; }\n');
  watchers[0].create();
  const [{ snapshot: next }] = await refreshed;
  assert.notEqual(next.fingerprint, updated.fingerprint);
  assert.equal(next.intent.groups.some(group => group.value === 'pending'), false);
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
