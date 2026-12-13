const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { GIT_FOCUS_FILE } = require('../src/branch-summary.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');

test('Open Map handles model builds, selection, file updates, the latest turn and claim navigation', { timeout: 15000 }, async t => {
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
  const consent = [];
  const question = [];
  let approval;
  let noEngine = false;
  let informationAction;
  let panelReveals = 0;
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
    ProgressLocation: { Notification: 15 },
    Uri: { file: fsPath => ({ fsPath }), joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
    extensions: { getExtension: () => ({ packageJSON: { version: '0.14.3' }, extensionUri }) },
    commands: { registerCommand: (id, fn) => commands.set(id, fn), executeCommand: (...args) => executed.push(args) },
    env: { clipboard: { writeText: text => clipboard.push(text) } },
    workspace: {
      workspaceFolders: [folder],
      isTrusted: true,
      registerTextDocumentContentProvider: () => disposables,
      onDidCloseTextDocument: () => disposables,
      onDidSaveTextDocument: () => disposables,
      getConfiguration: () => ({ get: (key, fallback) => (key === 'claimsEngine' ? 'codex' : fallback),
        inspect: key => (key === 'claimsEngine' ? { globalValue: 'codex' } : undefined) }),
      openTextDocument: async uri => ({ uri, lineCount: (await fs.readFile(uri.fsPath, 'utf8')).split('\n').length }),
      createFileSystemWatcher: ({ pattern }) => {
        const watcher = { pattern, onDidCreate: fn => { watcher.create = fn; }, onDidChange() {}, onDidDelete() {}, dispose() {} };
        watchers.push(watcher);
        return watcher;
      }
    },
    window: {
      createWebviewPanel: () => panel = {
        reveal() { panelReveals++; },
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
      showQuickPick: items => items[0],
      showInformationMessage: message => { notices.push(message); return informationAction; },
      showWarningMessage: (message, options, ...buttons) => {
        if (!options?.modal) return errors.push(message);
        consent.push({ message, options, buttons });
        return buttons.includes('Replace') ? 'Replace' : buttons.find(button => button.title === approval);
      },
      showInputBox: options => { question.push(options); },
      withProgress: (_options, task) => task({ report() {} }, {
        onCancellationRequested: () => disposables
      }),
      showTextDocument: (doc, options) => documents.push({ doc, options })
    }
  };
  const load = Module._load;
  Module._load = function (id, ...args) {
    if (id === 'vscode') return vscode;
    const exports = load.call(this, id, ...args);
    if (id === './engine-select.cjs') return { ...exports, selectEngine: async (...rest) =>
      noEngine ? { engine: 'claude', executable: undefined } : exports.selectEngine(...rest) };
    if (id !== './engine/index.cjs') return exports;
    return { ...exports, runNativeEngine: async () => {
      await fs.mkdir(path.join(root, '.codeboarding'), { recursive: true });
      await fs.writeFile(path.join(root, '.codeboarding/analysis.json'), JSON.stringify(analysis));
    } };
  };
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

  await fs.mkdir(path.dirname(path.join(root, GIT_FOCUS_FILE)));
  await write(GIT_FOCUS_FILE, { version: 1, view: 'git', action: 'focus', nodes: ['box:main.js'],
    branch: 'refs/heads/feature', base: 'a'.repeat(40), head: 'b'.repeat(40), mode: 'three-dot', publishedAt: 1 });
  activate({ subscriptions: [], extensionUri, globalStorageUri: { fsPath: path.join(root, 'extension-storage') } });
  t.after(() => disposePanel?.());
  await commands.get('architectureAssessment.open')();
  assert.match(panel.webview.html, /media\/map\.js/);
  assert.match(panel.webview.html, /media\/architecture-view\.js/);
  assert.match(panel.webview.html, /media\/architecture\.css/);
  const focusOrder = [];
  events.once('snapshot', () => focusOrder.push('snapshot'));
  events.once('git-focus-start', () => focusOrder.push('git-focus-start'));
  const rejectedGitFocus = once(events, 'git-error');
  const ready = once(events, 'snapshot');
  await receive({ type: 'ready' });
  const [{ snapshot }] = await ready;
  assert.equal((await rejectedGitFocus)[0].operation, 'git-compare');
  assert.deepEqual(focusOrder, ['snapshot', 'git-focus-start']);
  assert.equal(snapshot.lastTurn.index, 1);
  assert.equal(snapshot.system, null);
  assert.equal(snapshot.systemStale, 0);
  noEngine = true;
  const tree = once(events, 'project-tree');
  await receive({ type: 'project-tree-request', fingerprint: snapshot.fingerprint });
  const [posted] = await tree;
  noEngine = false;
  assert.equal(posted.fingerprint, snapshot.fingerprint);
  assert.equal(posted.status.state, 'no-engine');
  assert.ok(posted.rows.some(row => row.path === 'main.js') === false && Array.isArray(posted.rows) && posted.rootFiles.names.includes('main.js'));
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

  const modelFile = path.join(root, '.architecture-assessment/model.json');
  await receive({ type: 'build-system' });
  assert.equal(consent[0].message, 'Build architecture map');
  assert.deepEqual(consent[0].buttons.map(button => button.title), ['Build', 'Build without AI', 'Cancel']);
  assert.equal(consent[0].buttons.at(-1).isCloseAffordance, true);
  assert.match(consent[0].options.detail, /Engine: codex\n\d+ requests? · \d+ units?/);
  assert.match(consent[0].options.detail, /Document and code excerpts are sent/);
  await assert.rejects(fs.stat(modelFile), { code: 'ENOENT' });

  approval = 'Build without AI';
  const builtMap = once(events, 'snapshot');
  await receive({ type: 'build-system' });
  const [{ snapshot: architected }] = await builtMap;
  assert.equal(consent.length, 2);
  assert.equal(architected.systemStale, 0);
  const mainBox = architected.system.nodes.find(box => box.kind === 'file' && box.code.includes('main.js'));
  assert.ok(mainBox);
  await receive({ type: 'map-selection', fingerprint: architected.fingerprint, ids: [mainBox.id] });
  assert.deepEqual(JSON.parse(await fs.readFile(selection, 'utf8')).nodes,
    [{ id: mainBox.id, label: mainBox.title, file: 'main.js' }]);
  await receive({ type: 'open-code', path: 'main.js', line: 2 });
  assert.equal(documents.at(-1).doc.uri.fsPath, path.join(root, 'main.js'));
  assert.equal(documents.at(-1).options.selection.start.line, 1);
  await receive({ type: 'explain', id: mainBox.id });
  assert.match(question[0].value, /Explain main\.js\./);

  await write('.architecture-assessment/view.json', { version: 1, fingerprint: architected.fingerprint,
    title: 'Focus on main', nodes: [mainBox.id], action: 'focus' });
  const focusedMap = once(events, 'snapshot');
  await receive({ type: 'refresh' });
  const [{ snapshot: focused }] = await focusedMap;
  assert.deepEqual(focused.focus.nodes, [mainBox.id]);
  assert.equal(focused.focus.action, 'focus');

  const staleMap = once(events, 'snapshot');
  await fs.appendFile(path.join(root, 'main.js'), 'export const changed = true;\n');
  await receive({ type: 'refresh' });
  const [{ snapshot: stale }] = await staleMap;
  assert.ok(stale.systemStale > 0);
  assert.equal(stale.focus, undefined);
  approval = undefined;
  await receive({ type: 'build-system' });
  assert.equal(consent[2].message, 'Update architecture map');
  assert.equal(JSON.parse(await fs.readFile(modelFile, 'utf8')).meta.builtAt, architected.system.meta.builtAt);

  await receive({ type: 'map-selection', fingerprint: stale.fingerprint, ids: [node.id] });
  await write('analysis.json', { components: [{ component_id: 'imported', name: 'Imported component' }] });
  const importReady = once(events, 'snapshot');
  await receive({ type: 'import' });
  const [{ snapshot: imported, revealImport }] = await importReady;
  assert.equal(revealImport, true);
  assert.equal(imported.intent, undefined);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await fs.stat(selection).then(() => false, error => error.code === 'ENOENT')) break;
    await delay(10);
  }
  await receive({ type: 'map-selection', fingerprint: imported.fingerprint, ids: [imported.nodes[0].id] });
  await assert.rejects(fs.stat(selection), { code: 'ENOENT' });
  await write('analysis.json', analysis);
  const unifiedImport = once(events, 'unified');
  await receive({ type: 'import' });
  const [unified] = await unifiedImport;
  assert.equal(unified.model.description, analysis.description);
  assert.equal(unified.reveal, true);
  assert.equal(unified.imported, true);
  assert.deepEqual(errors, []);

  await t.test('Import map reports the field-specific error for an unsupported version', async () => {
    await write('analysis.json', { ...analysis, metadata: { ...analysis.metadata, format_version: 'v2' } });
    await receive({ type: 'import' });
    assert.match(errors.at(-1), /metadata\.format_version must be "v1"/);
  });

  await t.test('analysis reveals the Architecture tab or opens it from the completion action', async () => {
    const analyze = commands.get('architectureAssessment.analyzeCodeBoarding');
    await receive({ type: 'local' });
    const original = panel;
    const architecture = once(events, 'unified');
    await analyze();
    assert.equal(panel, original);
    assert.equal(panelReveals, 1);
    const [message] = await architecture;
    assert.equal(message.reveal, true);
    assert.equal(message.model.description, analysis.description);
    assert.deepEqual(notices, ['Fix prompt copied']);

    disposePanel();
    informationAction = 'Open map';
    await analyze();
    assert.equal(notices.at(-1), 'Structure analysis complete.');
    assert.notEqual(panel, original);
    assert.match(panel.webview.html, /data-start-view="architecture"/);
  });
});
