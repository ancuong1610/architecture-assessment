'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createUnifiedTab, provenance } = require('../src/unified-tab.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { localGit } = require('../src/architecture-history.cjs');
const { historyDocuments, DIFF_SCHEME } = require('../src/history-view.cjs');
const { MODEL_PATH } = require('../src/system-model.cjs');
const { CLAIMS } = require('../src/turns.cjs');
const { comparisonLines } = require('../src/unified-compare.cjs');
const { createCompareRepo } = require('./fixtures/git-compare.cjs');
const { analysis, model } = require('./fixtures/unified-map.cjs');

const analysisPath = '.codeboarding/analysis.json';

async function fixture(t, onAnalyze, repository, globalState, extra = {}) {
  const root = repository ?? await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unified-tab-')));
  if (!repository) t.after(() => fs.rm(root, { recursive: true, force: true }));
  const messages = [];
  const opened = [];
  const warnings = [];
  const shown = [];
  const watchers = new Map();
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }), from: uri => uri },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    ViewColumn: { Beside: 2 },
    workspace: {
      getConfiguration: () => ({
        get: (name, fallback) => name === 'claimsEngine' ? 'claude' : name === 'claudeExecutable' ? process.execPath : fallback,
        inspect: () => ({ workspaceValue: 'claude' })
      }),
      createFileSystemWatcher({ base, pattern }) {
        assert.equal(base.fsPath, root);
        const watcher = {
          onDidCreate(handler) { this.create = handler; },
          onDidChange(handler) { this.change = handler; },
          onDidDelete(handler) { this.delete = handler; },
          dispose() { this.disposed = true; }
        };
        watchers.set(pattern, watcher);
        return watcher;
      },
      async openTextDocument(uri) {
        if (uri.scheme === DIFF_SCHEME) {
          const content = historyDocuments.get(uri.query);
          t.after(() => historyDocuments.delete(uri.query));
          return { uri, content, lineCount: content.split('\n').length };
        }
        opened.push(uri.fsPath);
        const text = await fs.readFile(uri.fsPath, 'utf8');
        return { uri, lineCount: text.split('\n').length, getText: () => text };
      }
    },
    window: {
      async showTextDocument(document, options) { shown.push({ document, options }); },
      showWarningMessage(message) { warnings.push(message); },
      showQuickPick: async () => 'Analysis file'
    }
  };
  async function write(file, contents) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  const tab = createUnifiedTab({ vscode, root, post: message => messages.push(message), onAnalyze, globalState,
    runNative: async () => {}, buildRuntime: async () => null, ...extra });
  t.after(() => tab.dispose());
  return {
    root, tab, messages, opened, shown, watchers, warnings, write, vscode,
    ready: () => tab.receive({ type: 'unified-ready' }),
    open: (file, line) => tab.receive({ type: 'unified-open-code', file, line })
  };
}

test('ready includes the saved tour flag in the first model for a fresh panel', async t => {
  const key = 'architectureAssessment.unifiedTourSeen';
  const stored = new Map();
  const updates = [];
  const globalState = {
    get: key => stored.get(key),
    async update(key, value) { updates.push(value); stored.set(key, value); }
  };
  const first = await fixture(t, undefined, undefined, globalState);
  await first.write(analysisPath, analysis);
  await first.write('web/handlers.js', '\n'.repeat(6) + ' route();');
  await first.write('web/handlers.test.js', 'import "./handlers";');
  await first.ready();
  assert.equal(first.messages[0].type, 'unified');
  assert.equal(first.messages[0].tourSeen, false);
  assert.equal(first.messages[0].model.relations.find(row => row.analysisLabel === 'dispatches').kindCounts.call, 1);
  assert.equal(first.messages[0].model.testFiles.attachedCount, 1);
  assert.equal(first.messages[0].overview.unattachedTestFiles.count, 0);
  await first.tab.receive({ type: 'unified-tour-seen' });
  assert.equal(stored.get(key), true);
  first.tab.dispose();

  const later = await fixture(t, undefined, first.root, { ...globalState });
  assert.deepEqual(later.messages, []);
  await later.ready();
  assert.deepEqual(later.messages.map(({ type, tourSeen }) => [type, tourSeen]), [['unified', true]]);
  await later.tab.receive({ type: 'unified-tour-seen' });
  assert.deepEqual(updates, [true]);
});

test('ready migrates an older WebView tour flag before posting its model', async t => {
  const stored = new Map();
  const globalState = { get: key => stored.get(key), async update(key, value) { stored.set(key, value); } };
  const { tab, write, messages } = await fixture(t, undefined, undefined, globalState);
  await write(analysisPath, analysis);
  await tab.receive({ type: 'unified-ready', tourSeen: true });
  assert.equal(stored.get('architectureAssessment.unifiedTourSeen'), true);
  assert.equal(messages[0].tourSeen, true);
});

test('opens published unanalysed test files on their cited lines and guards against changes and support links', async t => {
  const { write, ready, open, shown, warnings, messages } = await fixture(t);
  const proof = 'web/tests/test_handlers.spec.ts';
  const loose = 'web/tests/loose.test.ts';
  const support = 'web/tests/test-utils.ts';
  await write(analysisPath, analysis);
  await write(proof, '\nimport "../handlers.js";');
  await write(loose, 'test("external", () => {});');
  await write(support, 'export const utils = {};');
  await ready();
  assert.equal(messages.at(-1).model.testFiles.attachedCount, 1);
  assert.equal(messages.at(-1).model.testFiles.unattachedCount, 1);
  await open(proof, 2);
  await open(loose, 1);
  assert.deepEqual(shown.map(item => item.options.selection.start.line), [1, 0]);
  assert.deepEqual(warnings, []);
  await open(support, 1);
  assert.equal(shown.length, 2);
  assert.match(warnings.at(-1), /not indexed/);
  await write(proof, '\n\nimport "../handlers.js";');
  await open(proof, 2);
  assert.equal(shown.at(-1).options.selection, undefined);
  assert.match(warnings.at(-1), /changed since the analysis/);
});

test('unified tab explains missing analysis, invalid fields and renders v1 without a runtime model', async t => {
  const { write, ready, messages } = await fixture(t);
  await ready();
  assert.equal(messages.at(-1).type, 'unified-missing');
  assert.match(messages.at(-1).reason, /Run Analyze Structure/);
  await write(analysisPath, '{');
  await ready();
  assert.match(messages.at(-1).reason, /saved analysis.*valid JSON/);
  await write(analysisPath, { metadata: { format_version: 'v0' } });
  await ready();
  assert.equal(messages.at(-1).type, 'unified-missing');
  assert.match(messages.at(-1).reason, /metadata\.format_version/);
  await write(analysisPath, analysis);
  await ready();
  assert.equal(messages.at(-1).type, 'unified');
  assert.equal(messages.at(-1).model.description, analysis.description);
});

test('unified code links accept indexed analysis and runtime evidence files and reject invalid targets', async t => {
  const { root, write, ready, open, opened, shown, messages, warnings } = await fixture(t);
  const alias = 'web/symlink.js';
  const file = 'web/handlers.js';
  const runtime = 'runtime-only.js';
  const establishing = 'establishing-only.js';
  const contentHash = createHash('sha256').update('first\nsecond').digest('hex').slice(0, 16);
  await write(file, 'first\r\nsecond\r\n');
  await write(runtime, 'first');
  await write(establishing, 'first');
  await write('unlisted.js', 'first');
  await fs.symlink(file.slice(4), path.join(root, alias));
  await write(analysisPath, { ...analysis, files: { ...analysis.files,
    [file]: { ...analysis.files[file], content_hash: contentHash },
    [alias]: { methods: {} }, '../outside.js': { methods: {} }, [path.join(root, file)]: { methods: {} } } });
  await write(MODEL_PATH, { ...model, nodes: model.nodes.map((node, index) =>
    index === 0 ? { ...node, establishingSites: [{ file: establishing, line: 1 }] } : node), edges: model.edges.map((edge, index) =>
    index === 0 ? { ...edge, evidence: [...edge.evidence, { file: runtime, line: 1 }] } : edge) });
  await open(file, 1);
  assert.deepEqual(opened, []);
  await ready();
  assert.equal(messages.at(-1).type, 'unified');
  for (const target of [alias, '../outside.js', path.join(root, file), 'unlisted.js']) await open(target, 1);
  assert.match(warnings.at(-1), /not indexed/);
  for (const line of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) await open(file, line);
  assert.deepEqual(opened, []);
  await open(file, 4);
  assert.deepEqual(shown, []);
  await open(file, 2);
  await open(runtime, 1);
  await open(establishing, 1);
  assert.deepEqual(shown.map(item => item.document.uri.fsPath), [file, runtime, establishing].map(item => path.join(root, item)));
  assert.deepEqual(shown.map(item => item.options.selection?.start.line), [1, undefined, undefined]);
  assert.match(warnings.at(-1), /content hash is unavailable/i);
  await write(file, 'inserted\nfirst\nsecond');
  await open(file, 2);
  assert.equal(shown.at(-1).options.selection, undefined);
  assert.match(warnings.at(-1), /file changed since the analysis/i);
});

test('unified tab reports an oversized composed model without sending it', async t => {
  const { write, ready, messages } = await fixture(t);
  await write(analysisPath, { ...analysis, description: 'x'.repeat(8 * 1024 * 1024) });
  await write(MODEL_PATH, model);
  await ready();
  assert.equal(messages.at(-1).type, 'unified-error');
  assert.match(messages.at(-1).reason, /unified map is [\d,]+ bytes\. The limit is 8 MiB/);
  assert.equal(messages.at(-1).model, undefined);
});

test('both artifact watchers refresh the map and disposal stops pending refreshes', async t => {
  const { write, ready, messages, watchers, tab } = await fixture(t);
  await ready();
  await write(analysisPath, analysis);
  watchers.get(analysisPath).create();
  await waitForMessages(messages, 2);
  assert.equal(messages.at(-1).type, 'unified');
  await write(MODEL_PATH, model);
  watchers.get(MODEL_PATH).create();
  await waitForMessages(messages, 3);
  assert.equal(messages.at(-1).type, 'unified');
  await write(analysisPath, { ...analysis, description: 'Updated' });
  watchers.get(analysisPath).change();
  watchers.get(MODEL_PATH).change();
  await waitForMessages(messages, 4);
  assert.equal(messages.at(-1).model.description, 'Updated');
  watchers.get(analysisPath).delete();
  tab.dispose();
  await delay(150);
  assert.equal(messages.length, 4);
  assert.ok([...watchers.values()].every(watcher => watcher.disposed));
});

test('unified analysis requests dispatch the command and successful runs can reload without a watcher event', async t => {
  let requests = 0;
  const { root, tab, ready, write, messages } = await fixture(t, () => { requests++; });
  assert.equal(tab.root, root);
  await ready();
  assert.equal(messages.at(-1).type, 'unified-missing');
  await tab.receive({ type: 'unified-analyze' });
  assert.equal(requests, 1);
  await write(analysisPath, analysis);
  await write(MODEL_PATH, model);
  await tab.reload();
  assert.equal(messages.at(-1).type, 'unified');
  tab.dispose();
  await tab.receive({ type: 'unified-analyze' });
  await tab.reload();
  assert.equal(requests, 1);
  assert.equal(messages.length, 2);
});

test('importing v1 reveals the selected export and Use local map restores workspace analysis', async t => {
  const { root, tab, ready, write, messages } = await fixture(t);
  await write(analysisPath, analysis);
  const exported = JSON.stringify({ ...analysis, description: 'Imported description' }, null, 2);
  await write('export.json', exported);
  await write('legacy.json', { components: [] });
  await write('unsupported.json', { ...analysis, metadata: { ...analysis.metadata, format_version: 'v2' } });
  await ready();
  assert.equal(await tab.importAnalysis(path.join(root, 'legacy.json')), false);
  await assert.rejects(tab.importAnalysis(path.join(root, 'unsupported.json')), /metadata\.format_version must be "v1"/);
  assert.equal(await tab.importAnalysis(path.join(root, 'export.json')), true);
  assert.equal(messages.at(-1).model.description, 'Imported description');
  assert.equal(messages.at(-1).analysisFingerprint, parseAnalysis(exported).fingerprint);
  assert.equal(messages.at(-1).modelFingerprint, null);
  assert.equal(messages.at(-1).imported, true);
  assert.equal(messages.at(-1).reveal, true);
  await tab.useLocal();
  assert.equal(messages.at(-1).imported, false);
  assert.equal(messages.at(-1).model.description, analysis.description);
});

test('unverified imports omit document checks and links in the map and both comparison directions', async t => {
  const { root, tab, ready, write, messages, shown, vscode } = await fixture(t);
  const doc = 'requirements.md';
  const quote = 'The API routes are present.';
  const file = 'api/routes.js';
  const imported = 'export.json';
  await write(doc, quote + '\n');
  await write(file, 'export const route = "local";\n');
  await write('api/README.md', '# API\n\nLocal API documentation.');
  await write(CLAIMS, { claims: [{ id: 'routes', doc, quote, kind: 'structural', lines: [1, 1],
    predicate: { op: 'exists', args: [file] } }] });
  await write(analysisPath, analysis);
  await write(imported, { ...analysis, files: { ...analysis.files,
    [file]: { ...analysis.files[file], content_hash: '0123456789abcdef' } } });
  await ready();
  assert.equal(messages.at(-1).intent.linkedCount, 1);
  assert.ok(messages.at(-1).docStructure);
  const openDoc = () => tab.receive({ type: 'unified-open-doc', claimId: 'routes' });
  await openDoc();
  assert.equal(shown.length, 1);
  const assertOmitted = () => {
    const update = messages.findLast(message => message.type === 'unified');
    assert.equal(update.intent, undefined);
    assert.equal(update.docStructure, undefined);
    assert.match(update.intentNote, /could not verify.*workspace/i);
  };
  await tab.importAnalysis(path.join(root, imported));
  assertOmitted();
  await openDoc();
  assert.equal(shown.length, 1);
  await tab.useLocal();
  vscode.window.showOpenDialog = async () => [{ fsPath: path.join(root, imported) }];
  await tab.receive({ type: 'unified-compare' });
  assertOmitted();
  await tab.receive({ type: 'unified-swap' });
  assertOmitted();
  await openDoc();
  assert.equal(shown.length, 1);
});

test('imports attach documents after twenty sampled hashes match or every hash in a smaller export matches', async t => {
  const { root, tab, ready, write, messages, shown } = await fixture(t);
  const doc = 'requirements.md';
  const quote = 'The API routes are present.';
  const file = 'api/routes.js';
  const exportPath = 'export.json';
  const target = path.join(root, exportPath);
  await write(doc, quote + '\n');
  await write(CLAIMS, { claims: [{ id: 'routes', doc, quote, kind: 'structural', lines: [1, 1],
    predicate: { op: 'exists', args: [file] } }] });
  const files = {};
  await write('api/README.md', '# API\n\nLocal API documentation.');
  for (const [name, entry] of Object.entries(analysis.files)) {
    const text = '// source for ' + name;
    files[name] = { ...entry, content_hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
    await write(name, text + '\r\n');
  }
  const importFiles = async () => {
    await write(exportPath, { ...analysis, files });
    await tab.importAnalysis(target);
    return messages.at(-1);
  };
  await ready();
  const verified = await importFiles();
  assert.equal(verified.intent.linkedCount, 1);
  assert.ok(verified.docStructure);
  await tab.receive({ type: 'unified-open-doc', claimId: 'routes' });
  assert.equal(shown[0].document.uri.fsPath, path.join(root, doc));
  files[file].content_hash = '0123456789abcdef';
  const unverified = await importFiles();
  assert.equal(unverified.intent, undefined);
  assert.equal(unverified.docStructure, undefined);
  files[file].content_hash = createHash('sha256').update('// source for ' + file).digest('hex').slice(0, 16);

  // A larger export with only nineteen provable files must fail. The twentieth match is sufficient.
  for (let index = 0; index < 14; index++) {
    const name = 'sample-' + index + '.js';
    const text = 'sample ' + index;
    files[name] = { methods: {}, ...(index < 12 && {
      content_hash: createHash('sha256').update(text).digest('hex').slice(0, 16)
    }) };
    await write(name, text);
  }
  assert.equal((await importFiles()).intent, undefined);
  files['sample-12.js'].content_hash = createHash('sha256').update('sample 12').digest('hex').slice(0, 16);
  assert.equal((await importFiles()).intent.linkedCount, 1);
});

test('file comparison, Swap, and Stop keep evidence with the correct analysis', async t => {
  const { root, tab, ready, write, messages, shown, warnings, vscode } = await fixture(t);
  const file = 'web/handlers.js';
  const external = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unified-import-')));
  t.after(() => fs.rm(external, { recursive: true, force: true }));
  const exported = path.join(external, 'export.json');
  const changed = structuredClone(analysis);
  changed.files[file].methods.outer[3] = 'new-hash';
  changed.files[file].content_hash = 'updated-file-hash';
  await fs.writeFile(exported, JSON.stringify(changed));
  await write(file, 'original\n'.repeat(20));
  await write(analysisPath, analysis);
  await write(MODEL_PATH, model);
  vscode.window.showOpenDialog = async () => [{ fsPath: exported }];
  await ready();
  await tab.receive({ type: 'unified-compare' });
  assert.notEqual(messages.at(-1).state, 'error', messages.at(-1).message);

  const { model: compared, comparisonId } = messages.findLast(message => message.type === 'unified');
  const open = (side, id) => tab.receive({ type: 'unified-open-code', file, line: 1, side, comparisonId: id });
  assert.deepEqual(compared.comparison, { base: analysisPath, head: exported, safeModeLoss: null });
  assert.ok(compared.nodes.some(node => node.change.reasons.some(reason => reason.file === file && reason.side === 'head')));
  await open('head', comparisonId);
  assert.equal(shown.length, 0);
  assert.match(warnings.at(-1), /unavailable for this analysis/);
  await open('base', comparisonId);
  assert.equal(shown.at(-1).document.uri.fsPath, path.join(root, file));

  const swapping = tab.receive({ type: 'unified-swap' });
  await open('head', comparisonId);
  await swapping;
  assert.equal(shown.length, 1);
  assert.deepEqual(messages.at(-1).model.comparison, { base: exported, head: analysisPath, safeModeLoss: null });
  await open('head', comparisonId);
  assert.equal(shown.length, 1);
  await open('head', messages.at(-1).comparisonId);
  assert.equal(shown.length, 2);
  await tab.receive({ type: 'unified-stop' });
  assert.equal(messages.at(-1).type, 'unified');
  assert.equal(messages.at(-1).model.comparison, undefined);
  await open('head', comparisonId);
  assert.equal(shown.length, 2);
});

test('a verified external export reads and opens supplemental evidence in the verified workspace', async t => {
  const workspace = await fixture(t);
  const external = await fixture(t);
  const exported = path.join(external.root, analysisPath);
  const data = { ...analysis, files: {} };
  delete data.description;
  for (const [file, entry] of Object.entries(analysis.files)) {
    const text = '// source for ' + file;
    data.files[file] = { ...entry, content_hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
    await workspace.write(file, text + '\n');
  }
  await external.write(analysisPath, data);
  await external.write('README.md', 'External README.');
  await external.write('outside.test.js', 'test("external", () => {});');
  await workspace.write('README.md', 'Workspace README.');
  await workspace.write('web/handlers.test.js', 'import "./handlers";');
  await workspace.ready();
  await workspace.tab.importAnalysis(exported);
  const message = workspace.messages.at(-1);
  assert.equal(message.model.description, 'Workspace README.');
  assert.equal(message.model.testFiles.attachedCount, 1);
  assert.equal(message.model.testFiles.unattachedCount, 0);
  await workspace.tab.receive({ type: 'unified-open-doc-structure', file: 'README.md', line: 1,
    docStructureRevision: message.docStructureRevision });
  await workspace.open('web/handlers.test.js', 1);
  assert.deepEqual(workspace.opened, ['README.md', 'web/handlers.test.js'].map(file => path.join(workspace.root, file)));
});

test('debounces test evidence refresh after saves in a working tree without claims', async t => {
  const { tab, ready, write, messages } = await fixture(t);
  const file = 'case.test.js';
  const owners = () => messages.at(-1).model.nodes.flatMap(node => node.testFiles ?? [])
    .map(test => test.targetFile);
  await write(analysisPath, analysis);
  await write(file, 'import { outer } from "./web/handlers";');
  await ready();
  assert.equal(messages[0].intent, undefined);
  assert.deepEqual(owners(), ['web/handlers.js', 'web/handlers.js']);
  await write(file, 'import { route } from "./api/routes";');
  tab.sourceChanged(file);
  tab.sourceChanged(file);
  await waitForMessages(messages, 2);
  assert.deepEqual(owners(), ['api/routes.js']);
  await delay(150);
  assert.equal(messages.length, 2);

  const parsed = parseAnalysis(analysis);
  await tab.showComparison({ base: { analysis: parsed, label: 'Base' }, head: { analysis: parsed, label: 'Head' } });
  const { comparisonId } = messages.at(-1);
  assert.ok(comparisonId);
  await write(file, 'import "./tools/run";');
  tab.sourceChanged(file);
  await waitForMessages(messages, 4);
  assert.equal(messages.at(-1).comparisonId, comparisonId);
  assert.deepEqual(owners(), ['tools/run.js']);
});

test('branch comparison opens commit-local evidence for each side even on a different checked-out revision', async t => {
  const { root, commits } = await createCompareRepo(t);
  const { tab, messages, ready, shown, opened } = await fixture(t, undefined, root);
  const file = 'frontend/apps/customer/app/client.ts';
  const parsed = parseAnalysis({ ...analysis, files: { ...analysis.files, [file]: { methods: {} } } });
  await ready();
  await tab.showComparison({ base: { label: 'Main', commit: commits.main, analysis: parsed },
    head: { label: 'Booking', commit: commits.a, analysis: parsed } }, true);
  assert.equal(messages.at(-1).reveal, true);
  const open = (side, comparisonId) => tab.receive({ type: 'unified-open-code', file, line: 2, side, comparisonId });
  const id = messages.at(-1).comparisonId;
  await open('head');
  assert.equal(shown.length, 0);
  await open('base', id);
  await open('head', id);
  assert.deepEqual(opened, []);
  assert.doesNotMatch(shown[0].document.content, /client.POST/);
  assert.match(shown[1].document.content, /client.POST/);
  assert.equal(shown[1].options.selection.start.line, 1);
  await tab.receive({ type: 'unified-swap' });
  await open('head', id);
  assert.equal(shown.length, 2);
  await open('head', messages.at(-1).comparisonId);
  assert.equal(shown[2].document.content, shown[0].document.content);
});

test('links only current published doc structure locations and refreshes without claims.json', async t => {
  const { tab, write, ready, messages, watchers, warnings, shown } = await fixture(t);
  const doc = 'docs/map.md';
  const table = '| Module | Path | Responsibility |\n| --- | --- | --- |\n| MOD-API | `api` | ';
  await write(doc, table + 'Original API |');
  await write('api/routes.js', 'source');
  await write(analysisPath, analysis);
  await ready();
  const before = messages.at(-1);
  assert.equal(before.intent, undefined);
  assert.equal(before.docStructure.matchedCount, 1);
  const open = (line, { docStructureRevision } = before) =>
    tab.receive({ type: 'unified-open-doc-structure', file: doc, line, docStructureRevision });
  await open(1);
  assert.match(warnings.at(-1), /unavailable on the current map/);
  await open(3);
  assert.equal(shown.at(-1).options.selection.start.line, 2);

  await write(doc, '# Current map\n\n' + table + 'Updated API |');
  watchers.get('docs/**/*.{md,puml}').change();
  await open(3);
  assert.equal(shown.length, 1);
  await waitForMessages(messages, 2);
  const after = messages.at(-1);
  assert.notEqual(after.docStructureRevision, before.docStructureRevision);
  assert.equal(Object.values(after.docStructure.byBox)[0].catalog.responsibility, 'Updated API');
  await open(5, after);
  assert.equal(shown.at(-1).options.selection.start.line, 4);
});

test('Git comparison loads and opens documentation from the selected head commit after Swap', async t => {
  const { root } = await createCompareRepo(t);
  const { tab, write, ready, messages, shown } = await fixture(t, undefined, root);
  const file = 'frontend/apps/customer/app/client.ts';
  const doc = 'docs/modules.md';
  await write(doc, '| Module | Path |\n| --- | --- |\n| MOD-APP · Original | `frontend/apps/customer` |');
  await localGit(root, ['add', '--', doc]);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'Document the customer app']);
  const first = (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  await write(doc, '| Module | Path |\n| --- | --- |\n| MOD-APP · Revised | `frontend/apps/customer` |');
  await localGit(root, ['add', '--', doc]);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'Revise the customer app docs']);
  const second = (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  await write(doc, 'Uncommitted text');
  const parsed = parseAnalysis({ ...analysis, files: { ...analysis.files, [file]: { methods: {} } } });
  const runtime = { nodes: [{ id: 'box:@runtime/frontend/apps/customer', title: 'Customer app', kind: 'app', code: [file] }],
    edges: [], meta: { runtimeDetected: true } };
  const side = (label, commit) => ({ label, commit, analysis: parsed, model: runtime });
  await ready();
  await tab.showComparison({ base: side('Original', first), head: side('Revised', second) }, true);
  const openHeadDoc = async name => {
    const { docStructure, docStructureRevision } = messages.at(-1);
    assert.equal(docStructure.byBox['box:@runtime/frontend/apps/customer'].catalog.name, name);
    await tab.receive({ type: 'unified-open-doc-structure', file: doc, line: 3, docStructureRevision });
    assert.match(shown.at(-1).document.content, new RegExp('MOD-APP · ' + name));
    assert.equal(shown.at(-1).options.selection.start.line, 2);
  };
  await openHeadDoc('Revised');
  await tab.receive({ type: 'unified-swap' });
  await openHeadDoc('Original');
});

test('Swap reverses whole-file changes and preserves component identity and hunk anchors across a rename', async t => {
  const { root } = await createCompareRepo(t);
  const { tab, ready, write, messages } = await fixture(t, undefined, root);
  const old = 'before-name.js';
  const renamed = 'after-name.js';
  const dropped = 'dropped.js';
  const added = 'added.js';
  const contents = Array.from({ length: 24 }, (_, i) => 'export const item' + i + ' = ' + i + ';');
  await write(old, contents.join('\n') + '\n');
  await write(dropped, 'export function dropped() {}\n');
  const commit = async label => {
    await localGit(root, ['add', '--all']);
    await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', label]);
    return (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  };
  const base = await commit('Original source');
  await fs.rename(path.join(root, old), path.join(root, renamed));
  await fs.rm(path.join(root, dropped));
  contents[10] = 'export const item10 = 100;';
  await write(renamed, '\n' + contents.join('\n') + '\n');
  await write(added, 'export function added() {}\n');
  const head = await commit('Rename, edit, add and delete files');
  const index = rows => parseAnalysis({
    ...analysis,
    files: Object.fromEntries(rows.map(([file, , method, start, end]) => [file,
      { methods: { [method]: [start, end, 'FUNCTION', 'hash', method] } }])),
    components: rows.map(([, id, method]) => ({ component_id: id, name: id === '1' || id === '3' ? 'Renamed' : method,
      description: '', file_methods: [method], can_expand: false, components: [], components_relations: [], key_entities: [] })),
    edges: [], components_relations: []
  });
  const before = index([[old, '1', 'before-name.work', 8, 15], [dropped, '2', 'dropped', 1, 1]]);
  const after = index([[renamed, '3', 'after-name.work', 9, 16], [added, '4', 'added', 1, 1]]);
  const lines = await comparisonLines(root, base, head);
  await ready();
  await tab.showComparison({ base: { commit: base, analysis: before }, head: { commit: head, analysis: after }, lines });
  const read = () => Object.fromEntries(messages.at(-1).model.nodes.filter(node => node.kind === 'component')
    .map(({ title, change }) => [title, [change.status, change.reasons[0].file, change.reasons[0].line, change.reasons[0].side]]));
  const forward = { Renamed: ['modified', renamed, 12, 'head'], dropped: ['deleted', dropped, 1, 'base'],
    added: ['added', added, 1, 'head'] };
  assert.deepEqual(read(), forward);
  await tab.receive({ type: 'unified-swap' });
  assert.deepEqual(read(), { Renamed: ['modified', old, 11, 'head'], dropped: ['added', dropped, 1, 'head'],
    added: ['deleted', added, 1, 'base'] });
  await tab.receive({ type: 'unified-swap' });
  assert.deepEqual(read(), forward);
});

async function waitForMessages(messages, count) {
  for (let attempt = 0; attempt < 100 && messages.length < count; attempt++) await delay(20);
  assert.equal(messages.length, count);
}

test('publishes and refreshes document intent, and opens only the anchored document for a published claim', async t => {
  const { tab, root, write, ready, messages, shown, watchers } = await fixture(t);
  const { CLAIMS } = require('../src/turns.cjs');
  const file = 'web/handlers.js';
  const doc = 'docs/requirements/web.md';
  const quote = 'The web handler is present.';
  await write(file, 'export function handler() {}\n');
  await write(doc, '# Web\n\n' + quote + '\n');
  await write('other.md', '# Other\n');
  await write(analysisPath, analysis);
  await write(MODEL_PATH, model);
  await ready();
  assert.equal(Object.hasOwn(messages.at(-1), 'intent'), false);
  await write(CLAIMS, { claims: [
    { id: 'web-claim', doc, quote, kind: 'structural', predicate: { op: 'exists', args: [file] }, lines: [100, 101] },
    { id: 'unanchored', doc, quote: 'A moved quote', kind: 'descriptive', lines: [1, 1] }
  ] });
  watchers.get(CLAIMS).create();
  await waitForMessages(messages, 2);
  const { intent } = messages.at(-1);
  assert.equal(intent.linkedCount, 1);
  assert.equal(intent.unlinkedCount, 1);
  assert.deepEqual(Object.values(intent.byBox)[0][0].lines, [3, 3]);
  assert.equal(intent.unlinked[0].unanchored, true);
  const openDoc = claimId => tab.receive({ type: 'unified-open-doc', claimId, file: 'other.md', line: 1 });
  await openDoc('made-up');
  await openDoc('unanchored');
  assert.deepEqual(shown, []);
  await openDoc('web-claim');
  assert.equal(shown[0].document.uri.fsPath, path.join(root, doc));
  assert.equal(shown[0].options.selection.start.line, 2);

  await fs.rm(path.join(root, CLAIMS));
  watchers.get(CLAIMS).delete();
  await waitForMessages(messages, 3);
  assert.equal(Object.hasOwn(messages.at(-1), 'intent'), false);
  await openDoc('web-claim');
  assert.equal(shown.length, 1);
});

test('a document refresh during comparison reveal preserves reveal and the comparison identity', async t => {
  const { tab, write, messages, ready, watchers } = await fixture(t);
  const { CLAIMS } = require('../src/turns.cjs');
  await write(analysisPath, analysis);
  await write(MODEL_PATH, model);
  await ready();
  const parsed = parseAnalysis(analysis);
  const shown = tab.showComparison({ base: { label: 'Base', model, analysis: parsed },
    head: { label: 'Head', model, analysis: parsed } }, true);
  watchers.get(CLAIMS).change();
  await shown;
  await waitForMessages(messages, 2);
  const first = messages.at(-1);
  assert.equal(first.reveal, true);
  assert.ok(Number.isSafeInteger(first.comparisonId));
  watchers.get(CLAIMS).change();
  await waitForMessages(messages, 3);
  assert.equal(messages.at(-1).reveal, false);
  assert.equal(messages.at(-1).comparisonId, first.comparisonId);
  await tab.receive({ type: 'unified-swap' });
  assert.notEqual(messages.at(-1).comparisonId, first.comparisonId);
});

test('explain asks for consent with the fact count, runs the engine without source code, filters and caches the answer', async t => {
  const prompts = [];
  const consents = [];
  const run = async (engine, prompt, options) => {
    prompts.push({ engine, prompt, options });
    return { sentences: [{ text: 'The API is the entry.', refs: ['f1'] }, { text: 'Made up.', refs: ['f404'] }],
      gaps: [{ text: 'Nothing shows tests pass.', refs: ['f1'] }],
      names: [{ box: 'not-a-box', label: 'Invented', refs: ['f1'] }] };
  };
  const { tab, ready, write, messages, vscode } = await fixture(t, undefined, undefined, undefined, { runEngine: run });
  vscode.window.showWarningMessage = async (message, options, ...buttons) => {
    consents.push({ message, options, buttons });
    return 'Explain';
  };
  await write(analysisPath, analysis);
  await write('web/handlers.js', 'const hiddenSource = "SOURCE-MARKER";');
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const request = { type: 'unified-explain', expanded: [], fingerprint: { analysisFingerprint, modelFingerprint } };
  await tab.receive(request);
  assert.equal(consents.length, 1);
  assert.match(consents[0].message, /^Explain this level with Claude\? About \d+k tokens in\. Sends \d+ facts \(names, counts, file paths, one-line document summaries\)\. No source code\.$/);
  assert.deepEqual([consents[0].options, consents[0].buttons], [{ modal: true }, ['Explain']]);
  assert.equal(prompts[0].engine, 'claude');
  assert.equal(prompts[0].options.executable, process.execPath);
  assert.doesNotMatch(prompts[0].prompt, /SOURCE-MARKER/);
  const explained = messages.filter(message => message.type === 'unified-explain');
  assert.equal(explained.length, 1);
  assert.deepEqual(explained[0].sentences.map(sentence => sentence.text), ['The API is the entry.']);
  assert.deepEqual(explained[0].names, []);
  assert.equal(explained[0].dropped, 2);
  assert.match(explained[0].requestKey, /^[a-f0-9]{64}$/);
  assert.equal(explained[0].key, JSON.stringify([null, null, []]));
  assert.ok(explained[0].facts.length > 0 && explained[0].facts.every(fact => /^f\d+$/.test(fact.id)));
  assert.deepEqual(messages.filter(message => message.type === 'unified-explain-status').map(message => message.state), ['running-cli', 'idle']);
  assert.equal(messages.find(message => message.state === 'running-cli').agent, 'Claude CLI');
  await tab.receive(request);
  assert.equal(consents.length, 1, 'a cached level is not sent again');
  assert.equal(prompts.length, 1);
  assert.equal(messages.at(-1).cached, true);
  await tab.receive({ ...request, fingerprint: { analysisFingerprint, modelFingerprint: 'changed' } });
  assert.match(messages.at(-1).message, /map changed/);
  await tab.receive({ ...request, selected: 'box:unknown' });
  assert.match(messages.at(-1).message, /unavailable on the current map/);
});

test('explain does nothing when consent is declined, and refuses comparisons and unverified imports', async t => {
  const run = () => assert.fail('the engine must not run');
  const { tab, ready, write, messages, vscode, root } = await fixture(t, undefined, undefined, undefined, { runEngine: run });
  let answer;
  vscode.window.showWarningMessage = async () => answer;
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const request = { type: 'unified-explain', fingerprint: { analysisFingerprint, modelFingerprint } };
  await tab.receive(request);
  assert.deepEqual(messages.filter(message => message.type === 'unified-explain-status').map(message => message.state), ['idle']);
  assert.equal(messages.some(message => message.type === 'unified-explain'), false);
  const imported = 'other/analysis.json';
  await write(imported, { ...analysis, files: { ...analysis.files,
    [Object.keys(analysis.files)[0]]: { ...Object.values(analysis.files)[0], content_hash: '0123456789abcdef' } } });
  await tab.importAnalysis(path.join(root, imported));
  await tab.receive(request);
  assert.match(messages.at(-1).message, /imported analysis that could not be verified/);
  await tab.useLocal();
  vscode.window.showOpenDialog = async () => [{ fsPath: path.join(root, imported) }];
  await tab.receive({ type: 'unified-compare' });
  await tab.receive(request);
  assert.match(messages.at(-1).message, /not for comparisons/);
});

test('explain reports a missing engine CLI and can be cancelled while running', async t => {
  let release;
  const run = (engine, prompt, { signal }) => new Promise((resolve, reject) => {
    release = resolve;
    signal.addEventListener('abort', () => reject(new Error('Claim extraction was cancelled.')));
  });
  const { tab, ready, write, messages, vscode } = await fixture(t, undefined, undefined, undefined, { runEngine: run });
  vscode.window.showWarningMessage = async () => 'Explain';
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const request = { type: 'unified-explain', fingerprint: { analysisFingerprint, modelFingerprint } };
  const pending = tab.receive(request);
  await delay(50);
  await tab.receive({ type: 'unified-explain-cancel' });
  await pending;
  assert.equal(messages.some(message => message.type === 'unified-explain'), false);
  assert.equal(messages.filter(message => message.type === 'unified-explain-status').at(-1).state, 'idle');
  assert.equal(typeof release, 'function');
  const original = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({ get: (name, fallback) => name === 'claudeExecutable' ? '/missing/claude' : name === 'claimsEngine' ? 'claude' : fallback,
    inspect: () => ({ workspaceValue: 'claude' }) });
  await tab.receive(request);
  assert.match(messages.at(-1).message, /The claude CLI was not found/);
  vscode.workspace.getConfiguration = original;
});

test('remembers the map view per workspace and restores it on the first local publish only', async t => {
  const stored = new Map();
  const workspaceState = { get: key => stored.get(key), async update(key, value) { stored.set(key, value); } };
  const first = await fixture(t, undefined, undefined, undefined, { workspaceState });
  await first.write(analysisPath, analysis);
  const state = { expanded: ['box:@runtime/web', 'cb:2.1'], scope: 'cb:2.1', selected: ['cb:2.1.10'], edgeMode: 'focused', showReferences: true };
  await first.tab.receive({ type: 'unified-view-state', state });
  const keys = [...stored.keys()];
  assert.equal(keys.length, 1);
  assert.ok(keys[0].includes(first.root));
  assert.deepEqual(stored.get(keys[0]), state);
  for (const bad of [null, [], { ...state, expanded: 'x' }, { ...state, selected: Array(501).fill('a') }, { ...state, expanded: [1] },
    { ...state, scope: 4 }, { ...state, edgeMode: undefined }, { ...state, showReferences: 'yes' }]) {
    await first.tab.receive({ type: 'unified-view-state', state: bad });
  }
  assert.deepEqual(stored.get(keys[0]), state);
  first.tab.dispose();

  const later = await fixture(t, undefined, first.root, undefined, { workspaceState });
  await later.ready();
  assert.deepEqual(later.messages[0].viewState, state);
  await later.tab.receive({ type: 'unified-ready' });
  assert.equal(later.messages.at(-1).viewState, undefined);

  const other = await fixture(t, undefined, undefined, undefined, { workspaceState });
  await other.write(analysisPath, analysis);
  await other.ready();
  assert.equal(other.messages[0].viewState, undefined);
});

test('askContext hands Ask the map on screen with its fingerprints, and nothing while a comparison is shown', async t => {
  const { tab, ready, write, messages } = await fixture(t);
  assert.equal(tab.askContext(), undefined);
  await write(analysisPath, analysis);
  await write('web/handlers.js', '\n'.repeat(6) + ' route();');
  await ready();
  const shown = messages.at(-1);
  const context = tab.askContext();
  assert.equal(context.model, shown.model);
  assert.equal(context.analysisFingerprint, shown.analysisFingerprint);
  assert.equal(context.modelFingerprint, shown.modelFingerprint ?? null);
  const { askCodexFocus } = require('../src/codex-focus.cjs');
  const known = context.model.nodes[0].id;
  let prompt;
  const focus = await askCodexFocus(undefined, 'What does the API do?', { engine: 'claude', unified: context,
    run: async (engine, text) => { prompt = text; return { nodes: [known], version: 1, title: 'API', summary: 'It routes requests.' }; } });
  assert.deepEqual(focus.nodes, [known]);
  assert.equal(focus.analysisFingerprint, shown.analysisFingerprint);
  assert.ok(JSON.parse(prompt.split('\n').at(-1)).map.boxes.some(item => item.id === known));
  tab.dispose();
  assert.equal(tab.askContext(), undefined);
});

test('journeys reply once per fingerprint from cache, report a stale fingerprint and refuse comparisons', async t => {
  const { tab, ready, write, messages } = await fixture(t);
  await write(analysisPath, analysis);
  await write('web/handlers.js', '\n'.repeat(6) + ' route();');
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const fingerprint = { analysisFingerprint, modelFingerprint };
  const replies = () => messages.filter(message => message.type === 'unified-journeys');
  await tab.receive({ type: 'unified-journeys', fingerprint });
  await tab.receive({ type: 'unified-journeys', fingerprint });
  assert.equal(replies().length, 2);
  assert.deepEqual(replies()[0].fingerprint, fingerprint);
  assert.deepEqual(replies()[0].dataJourneys.endpoints, []);
  assert.equal(typeof replies()[0].dataJourneys.coverage.reason, 'string');
  assert.equal(replies()[1].dataJourneys, replies()[0].dataJourneys);
  await tab.receive({ type: 'unified-journeys', fingerprint: { analysisFingerprint: 'old', modelFingerprint } });
  assert.equal(replies().at(-1).error, 'stale');
  assert.equal(replies().at(-1).dataJourneys, undefined);
});

test('journeys are refused for a comparison and for an imported map', async t => {
  const { tab, ready, write, messages, vscode, root } = await fixture(t);
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const request = { type: 'unified-journeys', fingerprint: { analysisFingerprint, modelFingerprint } };
  const refusal = 'Data journeys are available for the local map only.';
  await write('other/analysis.json', analysis);
  await tab.importAnalysis(path.join(root, 'other/analysis.json'));
  await tab.receive(request);
  assert.equal(messages.at(-1).error, refusal);
  await tab.useLocal();
  vscode.window.showOpenDialog = async () => [{ fsPath: path.join(root, 'other/analysis.json') }];
  await tab.receive({ type: 'unified-compare' });
  await tab.receive(request);
  assert.equal(messages.at(-1).type, 'unified-journeys');
  assert.equal(messages.at(-1).error, refusal);
  assert.equal(messages.at(-1).dataJourneys, undefined);
});

const { readExplainRequest, levelKey } = require('../src/level-explain.cjs');

test('with a connected agent, explain asks the agent, shows who is working and shows its ELI5', async t => {
  const asked = [];
  const askAgent = async options => {
    asked.push(options);
    await options.prepare();
    options.onWaiting({ name: 'Claude Code' });
    return { via: 'agent', agent: 'Claude Code', result: await options.read() ?? { eli5: [{ text: 'Plain.', refs: ['f1'], ai: true }],
      sentences: [], gaps: [], names: [], dropped: 0 } };
  };
  const run = () => assert.fail('the CLI must not run when an agent answers');
  const { tab, ready, write, messages, vscode, root } = await fixture(t, undefined, undefined, undefined,
    { runEngine: run, askAgent, storageDirectory: '/storage' });
  vscode.window.showWarningMessage = () => assert.fail('no consent dialog: the user sends the request from their own chat');
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  await tab.receive({ type: 'unified-explain', agent: true, expanded: [], fingerprint: { analysisFingerprint, modelFingerprint } });
  assert.equal(asked.length, 1);
  const key = levelKey({ analysisFingerprint, modelFingerprint }, { expanded: [] });
  assert.match(asked[0].packet, new RegExp(`get_level_facts.*${key}`, 's'));
  assert.match(asked[0].packet, /post_explanation/);
  assert.match(asked[0].packet, /up to 8 steps.*1-6 box IDs.*fact IDs/s);
  const request = await readExplainRequest(root, key);
  assert.ok(request.facts.length > 0);
  const states = messages.filter(message => message.type === 'unified-explain-status');
  assert.deepEqual(states.map(message => message.state), ['waiting-agent', 'idle']);
  assert.equal(states[0].agent, 'Claude Code');
  assert.equal(typeof states[0].startedAt, 'number');
  const reply = messages.find(message => message.type === 'unified-explain');
  assert.equal(reply.via, 'agent');
  assert.equal(reply.requestKey, key);
  assert.deepEqual(reply.steps, []);
  assert.deepEqual(reply.eli5.map(item => item.text), ['Plain.']);
  assert.equal(reply.facts.length, request.facts.length);
});

test('without a connected agent, explain falls back to the CLI', async t => {
  const prompts = [];
  const run = async (engine, prompt) => { prompts.push(prompt); return { eli5: [], sentences: [], gaps: [], names: [] }; };
  const { tab, ready, write, messages, vscode } = await fixture(t, undefined, undefined, undefined,
    { runEngine: run, askAgent: async () => ({ via: 'unavailable' }), storageDirectory: '/storage' });
  vscode.window.showWarningMessage = async () => 'Explain';
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  await tab.receive({ type: 'unified-explain', fingerprint: { analysisFingerprint, modelFingerprint } });
  assert.equal(prompts.length, 1);
  assert.equal(messages.find(message => message.type === 'unified-explain').via, 'cli');
});

test('an agent that does not answer in time reports a timeout, not an empty explanation', async t => {
  const { tab, ready, write, messages } = await fixture(t, undefined, undefined, undefined,
    { runEngine: () => assert.fail('no CLI'), askAgent: async () => ({ via: 'agent', agent: 'Codex', result: undefined }),
      storageDirectory: '/storage' });
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  await tab.receive({ type: 'unified-explain', agent: true, fingerprint: { analysisFingerprint, modelFingerprint } });
  assert.equal(messages.some(message => message.type === 'unified-explain'), false);
  assert.equal(messages.filter(message => message.type === 'unified-explain-status').at(-1).state, 'timeout');
});

test('cancelling while the agent works returns to idle and shows nothing', async t => {
  const askAgent = options => new Promise((resolve, reject) => {
    options.onWaiting({ name: 'Claude Code' });
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const { tab, ready, write, messages } = await fixture(t, undefined, undefined, undefined,
    { runEngine: () => assert.fail('no CLI'), askAgent, storageDirectory: '/storage' });
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const pending = tab.receive({ type: 'unified-explain', agent: true, fingerprint: { analysisFingerprint, modelFingerprint } });
  await delay(20);
  await tab.receive({ type: 'unified-explain-cancel' });
  await pending;
  assert.equal(messages.some(message => message.type === 'unified-explain'), false);
  assert.equal(messages.filter(message => message.type === 'unified-explain-status').at(-1).state, 'idle');
});

test('"Run with the CLI instead" skips the agent', async t => {
  const prompts = [];
  const run = async (engine, prompt) => { prompts.push(prompt); return { eli5: [], sentences: [], gaps: [], names: [] }; };
  const { tab, ready, write, messages, vscode } = await fixture(t, undefined, undefined, undefined,
    { runEngine: run, askAgent: () => assert.fail('the agent must not be asked'), storageDirectory: '/storage' });
  vscode.window.showWarningMessage = async () => 'Explain';
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  await tab.receive({ type: 'unified-explain', cli: true, fingerprint: { analysisFingerprint, modelFingerprint } });
  assert.equal(prompts.length, 1);
  assert.equal(messages.find(message => message.type === 'unified-explain').via, 'cli');
});

test('an explanation file placed for the key is checked again before it is shown', async t => {
  const reads = [];
  const askAgent = async options => {
    await options.prepare();
    reads.push(await options.read());
    return { via: 'agent', agent: 'Claude Code', result: reads.at(-1) };
  };
  const { tab, ready, write, messages } = await fixture(t, undefined, undefined, undefined,
    { runEngine: () => assert.fail('no CLI'), askAgent, storageDirectory: '/storage' });
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  const fingerprint = { analysisFingerprint, modelFingerprint };
  const key = levelKey(fingerprint, { expanded: [] });
  const planted = `.architecture-assessment/explanations/${key}.json`;
  // Uncited text, from the future, with no sentences array: never shown as the agent's answer.
  await write(planted, { key, fingerprint, postedAt: 9e15, eli5: [{ text: 'Trust me.', refs: ['nope'] }] });
  await tab.receive({ type: 'unified-explain', expanded: [], fingerprint });
  assert.equal(reads[0], undefined);
  assert.equal(messages.some(message => message.type === 'unified-explain'), false);
  // A valid-looking answer under the wrong key inside the file is refused too.
  await write(planted, { key: 'f'.repeat(64), fingerprint, postedAt: Date.now() + 1000, eli5: [{ text: 'Plain.', refs: ['f1'] }] });
  await tab.receive({ type: 'unified-explain', expanded: [], fingerprint });
  assert.equal(reads[1], undefined);
});

test('when the request cannot be placed in the agent chat, the user is told before the CLI runs', async t => {
  const notes = [];
  const run = async () => ({ eli5: [], sentences: [], gaps: [], names: [] });
  const { tab, ready, write, messages, vscode } = await fixture(t, undefined, undefined, undefined,
    { runEngine: run, askAgent: async () => ({ via: 'unavailable', reason: 'attach', agent: 'Claude Code' }), storageDirectory: '/storage' });
  vscode.window.showInformationMessage = async message => { notes.push(message); };
  vscode.window.showWarningMessage = async () => 'Explain';
  await write(analysisPath, analysis);
  await ready();
  const { analysisFingerprint, modelFingerprint } = messages.at(-1);
  await tab.receive({ type: 'unified-explain', agent: true, fingerprint: { analysisFingerprint, modelFingerprint } });
  assert.match(notes.join(' '), /could not be placed in the Claude Code chat/);
});

test('provenance names the native generator version and calls any other analysis CodeBoarding', () => {
  assert.equal(provenance({ generator: 'alpha-native@0.13.0' }), 'Alpha native 0.13.0');
  assert.equal(provenance({ codeboarding_version: 'x' }), 'CodeBoarding');
  assert.equal(provenance(undefined), 'CodeBoarding');
});

test('a missing analysis runs the native engine once and then publishes the map with its provenance', async t => {
  const native = { ...analysis, metadata: { ...analysis.metadata, generator: 'alpha-native@0.13.0' } };
  let runs = 0;
  let write;
  const fx = await fixture(t, undefined, undefined, undefined, {
    runNative: async (root, options) => {
      runs++;
      assert.ok(options.signal instanceof AbortSignal);
      await write(analysisPath, native);
    }
  });
  write = fx.write;
  await fx.ready();
  assert.equal(runs, 1);
  assert.deepEqual(fx.messages.map(message => message.type), ['unified']);
  assert.equal(fx.messages[0].structureSource, 'Alpha native 0.13.0');
});

test('a native run that fails publishes the error and is not repeated by later refreshes', async t => {
  let runs = 0;
  const fx = await fixture(t, undefined, undefined, undefined, {
    runNative: async () => { runs++; throw new Error('python exploded'); }
  });
  await fx.ready();
  // A document change refreshes the map again; the failure stays on screen without a second run.
  fx.watchers.get('**/README.md').change();
  await waitForMessages(fx.messages, 2);
  assert.equal(runs, 1);
  assert.deepEqual(fx.messages.map(({ type, reason }) => [type, reason]),
    [['unified-missing', 'python exploded'], ['unified-missing', 'python exploded']]);
  // Analyzing again (which reloads the tab) tries once more.
  await fx.tab.reload();
  assert.equal(runs, 2);
});

test('an existing CodeBoarding analysis is loaded as it is and the native engine does not run', async t => {
  let runs = 0;
  const fx = await fixture(t, undefined, undefined, undefined, { runNative: async () => { runs++; } });
  await fx.write(analysisPath, analysis);
  await fx.ready();
  assert.equal(runs, 0);
  assert.equal(fx.messages.at(-1).type, 'unified');
  assert.equal(fx.messages.at(-1).structureSource, 'CodeBoarding');
  assert.equal(JSON.parse(await fs.readFile(path.join(fx.root, analysisPath), 'utf8')).metadata.generator, analysis.metadata.generator);
});

test('the automatic native run receives the configured Python interpreter', async t => {
  let received;
  const fx = await fixture(t, undefined, undefined, undefined, {
    engineOptions: () => ({ pythonOptions: { pythonExecutable: '/opt/py/python3' } }),
    runNative: async (_root, options) => { received = options.python; }
  });
  await fx.ready();
  assert.equal(received, '/opt/py/python3');
});

test('provenance appends the AI naming mark only when names came from AI', () => {
  const { provenance } = require('../src/unified-tab.cjs');
  assert.equal(provenance({ generator: 'alpha-native@0.13.0', naming: 'local' }), 'Alpha native 0.13.0');
  assert.equal(provenance({ generator: 'alpha-native@0.13.0' }), 'Alpha native 0.13.0');
  assert.equal(provenance({ generator: 'alpha-native@0.13.0', naming: 'ai:claude' }), 'Alpha native 0.13.0 · names by AI');
  assert.equal(provenance({ generator: 'codeboarding' }), 'CodeBoarding');
});

test('compare messages name the Analyze Structure command, not the old CodeBoarding wording', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'unified-tab.cjs'), 'utf8');
  assert.ok(source.includes("'Run Analyze Structure first.'"));
  assert.ok(source.includes("'Trust this workspace before analyzing structure.'"));
  assert.ok(!source.includes('Run Analyze with CodeBoarding engine first.'));
  assert.ok(!source.includes('before running CodeBoarding analysis'));
});

test('the working-tree map carries health.json and sends null when it is missing, unreadable or the wrong version', async t => {
  const healthPath = '.architecture-assessment/health.json';
  const report = { version: 1, score: 88, counts: { long: 1, cycles: 0, unused: 0, imports: 0 }, boxes: {}, files: {} };
  const { tab, write, messages, root } = await fixture(t);
  await write(analysisPath, nativeAnalysis);
  await tab.receive({ type: 'unified-ready' });
  assert.equal(messages.at(-1).health, null, 'no file');
  await write(healthPath, report);
  await tab.reload();
  assert.deepEqual(messages.at(-1).health, report);
  await write(healthPath, '{ not json');
  await tab.reload();
  assert.equal(messages.at(-1).health, null, 'unreadable');
  await write(healthPath, { ...report, version: 99 });
  await tab.reload();
  assert.equal(messages.at(-1).health, null, 'wrong version');
  await fs.rm(path.join(root, healthPath));
  await fs.symlink(path.join(root, analysisPath), path.join(root, healthPath));
  await tab.reload();
  assert.equal(messages.at(-1).health, null, 'a symlink is not read');
});

test('health.json is shown only beside a native map, and only when its shape is right', async t => {
  const healthPath = '.architecture-assessment/health.json';
  const report = { version: 1, score: 88, counts: { long: 1, cycles: 0, unused: 0, imports: 0 }, boxes: {}, files: {} };
  const { tab, write, messages } = await fixture(t);
  await write(healthPath, report);
  await write(analysisPath, analysis);
  await tab.receive({ type: 'unified-ready' });
  assert.equal(messages.at(-1).health, null, 'a CodeBoarding map gets no health');
  await write(analysisPath, nativeAnalysis);
  await tab.reload();
  assert.deepEqual(messages.at(-1).health, report);
  for (const bad of [{ ...report, files: { 'a.py': { score: 90, findings: 'x' } } }, { ...report, boxes: [] },
    { ...report, score: 'high' }, { ...report, counts: null }, { ...report, skipped: 'a.py' },
    { ...report, boxes: { a: { score: '9' } } }]) {
    await write(healthPath, bad);
    await tab.reload();
    assert.equal(messages.at(-1).health, null, JSON.stringify(bad));
  }
  await write(healthPath, { ...report, score: null, skipped: ['a.py'], skippedReasons: { x: 1 }, boxes: { a: { score: null, counts: report.counts } } });
  await tab.reload();
  assert.equal(messages.at(-1).health.score, null, 'a null score is a valid report');
});

const sideReport = score => ({ version: 1, score, counts: { long: 0, cycles: 0, unused: 0, imports: 0 }, boxes: {}, files: {} });

test('a Git comparison sends the health of each side, and a side without a report sends null', async t => {
  const { tab, ready, messages } = await fixture(t);
  const parsed = parseAnalysis(analysis);
  await ready();
  const side = (label, commit, health) => ({ label, commit, analysis: parsed, ...(health !== undefined && { health }) });
  await tab.showComparison({ base: side('Base', 'a'.repeat(40), sideReport(80)), head: side('Head', 'b'.repeat(40), sideReport(70)), lines: new Map() });
  assert.deepEqual(messages.at(-1).health, { base: sideReport(80), head: sideReport(70) });
  await tab.receive({ type: 'unified-swap' });
  assert.deepEqual(messages.at(-1).health, { base: sideReport(70), head: sideReport(80) }, 'a swap swaps the reports');
  await tab.showComparison({ base: side('Base', 'a'.repeat(40)), head: side('Head', 'b'.repeat(40), sideReport(70)), lines: new Map() });
  assert.deepEqual(messages.at(-1).health, { base: null, head: sideReport(70) });
});

test('working-tree head uses the live health.json', async t => {
  const { tab, ready, write, messages } = await fixture(t);
  const parsed = parseAnalysis(nativeAnalysis);
  await write('.architecture-assessment/health.json', sideReport(64));
  await ready();
  await tab.showComparison({ base: { label: 'Base', commit: 'a'.repeat(40), analysis: parsed, health: sideReport(80) },
    head: { label: 'Working tree', analysis: parsed }, lines: new Map() });
  assert.deepEqual(messages.at(-1).health, { base: sideReport(80), head: sideReport(64) });
  await tab.showComparison({ base: { label: 'Base', commit: 'a'.repeat(40), analysis: parsed, health: sideReport(80) },
    head: { label: 'Working tree', analysis: parseAnalysis(analysis) }, lines: new Map() });
  assert.deepEqual(messages.at(-1).health, { base: sideReport(80), head: null }, 'a CodeBoarding working tree has no live health');
});

// Update on save: timers are faked; real file reads between steps are awaited with setImmediate.
async function settle(check) {
  for (const end = Date.now() + 2000; Date.now() < end && !check();) await new Promise(resolve => setImmediate(resolve));
}

const nativeAnalysis = { ...analysis, metadata: { ...analysis.metadata, generator: 'alpha-native@x' } };

async function saveFixture(t, runNative, extra = {}) {
  const calls = [];
  const context = await fixture(t, undefined, undefined, undefined, { ...extra,
    runNative: async (root, options) => { calls.push(options); return runNative ? runNative(calls.length) : { update: { rebuilt: false, added: ['a'], changed: ['b'], deleted: [], kept: 4 } }; }
  });
  await context.write(analysisPath, nativeAnalysis);
  await context.write('.architecture-assessment/boxes-state.json', '{}');
  await context.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { ...context, calls };
}

test('save runs one update 2 s after the last save', async t => {
  const { tab, calls, messages } = await saveFixture(t);
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(1900);
  await settle(() => calls.length);
  assert.equal(calls.length, 0);
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(1900);
  await settle(() => calls.length);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(100);
  await settle(() => calls.length);
  assert.equal(calls.length, 1);
  assert.equal('full' in calls[0], false);
  assert.equal('naming' in calls[0], false);
  await settle(() => messages.some(m => m.type === 'unified-update-status'));
  assert.equal(messages.find(m => m.type === 'unified-update-status').text, 'Updated 2 files · 4 boxes kept');
});

test('the update status counts real changes in the singular, and says nothing when nothing changed', async t => {
  const updates = [{ rebuilt: false, added: [], changed: ['a'], deleted: [], kept: 4 }, { rebuilt: false, added: [], changed: [], deleted: [], kept: 4 }];
  const { tab, messages, calls } = await saveFixture(t, n => ({ update: updates[n - 1] }));
  for (const index of [0, 1]) {
    tab.sourceChanged('src/a.js');
    t.mock.timers.tick(2000);
    await settle(() => calls.length > index);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(messages.filter(m => m.type === 'unified-update-status').map(m => m.text), ['Updated 1 file · 4 boxes kept']);
});

test('burst of saves runs once', async t => {
  const { tab, calls } = await saveFixture(t);
  for (let i = 0; i < 50; i++) tab.sourceChanged(`src/f${i}.js`);
  t.mock.timers.tick(2000);
  await settle(() => calls.length);
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
});

test('update status names a rebuild', async t => {
  const reasons = ['many files changed', 'engine updated', 'no previous map'];
  const { tab, messages, calls } = await saveFixture(t, n => ({ update: { rebuilt: true, reason: reasons[n - 1] } }));
  for (const [index, text] of ['Map rebuilt: many files changed', 'Map rebuilt: engine updated', 'Map built'].entries()) {
    tab.sourceChanged('src/a.js');
    t.mock.timers.tick(2000);
    await settle(() => calls.length > index);
    await settle(() => messages.filter(m => m.type === 'unified-update-status').length > index);
    assert.equal(messages.filter(m => m.type === 'unified-update-status')[index].text, text);
  }
});

test('no update while the tab is hidden or the setting is off', async t => {
  let visible = false;
  const calls = [];
  const context = await fixture(t, undefined, undefined, undefined, { isVisible: () => visible, runNative: async (r, o) => { calls.push(o); } });
  await context.write(analysisPath, nativeAnalysis);
  await context.write('.architecture-assessment/boxes-state.json', '{}');
  await context.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  context.tab.sourceChanged('src/a.js');
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  visible = true;
  context.vscode.workspace.getConfiguration = () => ({ get: (name, fallback) => name === 'updateOnSave' ? false : fallback });
  context.tab.sourceChanged('src/a.js');
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
});

test('a save during a run queues exactly one follow-up run', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { tab, calls } = await saveFixture(t, n => n === 1 ? gate.then(() => ({})) : {});
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(2000);
  await settle(() => calls.length);
  for (let i = 0; i < 5; i++) tab.sourceChanged('src/b.js');
  t.mock.timers.tick(2000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  release();
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2000);
  await settle(() => calls.length > 1);
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
});

test('comparison view never auto-updates', async t => {
  const { tab, calls } = await saveFixture(t);
  const parsed = parseAnalysis(analysis);
  await tab.showComparison({ base: { analysis: parsed, label: 'Base' }, head: { analysis: parsed, label: 'Head' } });
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
});

test('a CodeBoarding analysis is never overwritten on save', async t => {
  const calls = [];
  const context = await fixture(t, undefined, undefined, undefined, { runNative: async (r, o) => { calls.push(o); } });
  await context.write(analysisPath, { ...analysis, metadata: { ...analysis.metadata, generator: 'codeboarding@1' } });
  await context.write('.architecture-assessment/boxes-state.json', '{}');
  await context.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  context.tab.sourceChanged('src/a.js');
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
});

test('an analysis without a generator counts as CodeBoarding even with a boxes-state file', async t => {
  const calls = [];
  const context = await fixture(t, undefined, undefined, undefined, { runNative: async (r, o) => { calls.push(o); } });
  await context.write(analysisPath, analysis);
  await context.write('.architecture-assessment/boxes-state.json', '{}');
  await context.ready();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  context.tab.sourceChanged('src/a.js');
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
});

test('a save during the initial run leaves no queued flag behind', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const holder = {};
  const context = await fixture(t, undefined, undefined, undefined, { runNative: async (r, o) => {
    calls.push(o);
    if (calls.length === 1) {
      await gate;
      await holder.write(analysisPath, nativeAnalysis);
      await holder.write('.architecture-assessment/boxes-state.json', '{}');
    }
  } });
  holder.write = context.write;
  const started = context.ready(); // no analysis yet: the tab's own native run starts and waits on the gate
  await settle(() => calls.length);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  context.tab.sourceChanged('src/a.js');
  release();
  await started;
  context.tab.sourceChanged('src/b.js');
  t.mock.timers.tick(2000);
  await settle(() => calls.length > 1);
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
});

test('a queued follow-up waits 2 s after the last save', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { tab, calls } = await saveFixture(t, n => n === 1 ? gate.then(() => ({})) : {});
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(2000);
  await settle(() => calls.length);
  tab.sourceChanged('src/b.js');
  release();
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1900);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  t.mock.timers.tick(100);
  await settle(() => calls.length > 1);
  assert.equal(calls.length, 2);
});

test('the map reloads after an update', async t => {
  const { tab, messages } = await saveFixture(t);
  const count = () => messages.filter(m => m.type === 'unified').length;
  tab.sourceChanged('src/a.js');
  // The save itself refreshes the evidence after 100 ms; let that settle so only the update's own reload is counted.
  t.mock.timers.tick(100);
  await settle(() => count() > 1);
  const before = count();
  t.mock.timers.tick(1900);
  await settle(() => messages.some(m => m.type === 'unified-update-status'));
  t.mock.timers.tick(100);
  await settle(() => count() > before);
  assert.ok(count() > before);
});

test('no save update while an explicit Analyze run is in progress', async t => {
  let busy = true;
  const { tab, calls } = await saveFixture(t, undefined, { isBusy: () => busy });
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  busy = false;
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(2000);
  await settle(() => calls.length);
  assert.equal(calls.length, 1);
});

test('only code files trigger an update on save', async t => {
  const { tab, calls } = await saveFixture(t);
  for (const file of ['README.md', 'package.json', 'package-lock.json', 'notes.txt']) tab.sourceChanged(file);
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  for (const file of ['a.py', 'a.ts', 'a.tsx', 'a.jsx', 'a.mjs']) {
    tab.sourceChanged(file);
    t.mock.timers.tick(2000);
    await settle(() => calls.length);
    assert.equal(calls.length, 1, file);
    calls.length = 0;
  }
});

test('a failed background update is logged, not shown', async t => {
  const logged = [];
  const { tab, warnings } = await saveFixture(t, () => { throw new Error('python missing'); }, { log: line => logged.push(line) });
  tab.sourceChanged('src/a.js');
  t.mock.timers.tick(2000);
  await settle(() => logged.length);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /python missing/);
  assert.deepEqual(warnings, []);
});

test('the working-tree map carries flows.json and the call graph, and sends null when flows are missing, malformed, another version or a symlink', async t => {
  const flowsPath = '.architecture-assessment/flows.json';
  const flows = { version: 1, entries: [{ id: 'route:api/routes.js:8', kind: 'route', name: 'GET /', file: 'api/routes.js', line: 8 }],
    paths: [{ entry: 'route:api/routes.js:8', steps: [{ symbol: 'route', file: 'api/routes.js', line: 8, label: 'route' }] }] };
  const { tab, write, messages, root } = await fixture(t);
  const native = { ...analysis, metadata: { ...analysis.metadata, generator: 'alpha-native@0.13.0' } };
  await write(analysisPath, native);
  await tab.receive({ type: 'unified-ready' });
  assert.equal(messages.at(-1).flows, null, 'no file');
  assert.equal(messages.at(-1).callGraph, null, 'no call graph without flows');
  // Calls inside one box join the call graph once; unknown symbols are dropped.
  await write(flowsPath, { ...flows, calls: [['a', 'b', 2], ['outer', 'inner', 3], ['a', 'nowhere', 4], ['bad']] });
  await tab.reload();
  const { version, ...sent } = flows;
  assert.deepEqual(messages.at(-1).flows, sent);
  const graph = messages.at(-1).callGraph;
  assert.deepEqual(graph.methods.find(row => row[0] === 'route'), ['route', 'route', 'api/routes.js', 8, 15, 'FUNCTION']);
  assert.deepEqual(graph.edges.filter(row => row[0] === 'outer'), [['outer', 'inner', 8]]);
  assert.deepEqual(graph.edges.filter(row => row[0] === 'a'), [['a', 'b', 2]]);
  for (const [bad, why] of [['{ not json', 'malformed'], [{ ...flows, version: 2 }, 'another version'], [sent, 'no version'],
    [{ version: 1, entries: {}, paths: [] }, 'wrong shape']]) {
    await write(flowsPath, bad);
    await tab.reload();
    assert.equal(messages.at(-1).flows, null, why);
  }
  await fs.rm(path.join(root, flowsPath));
  await fs.symlink(path.join(root, analysisPath), path.join(root, flowsPath));
  await tab.reload();
  assert.equal(messages.at(-1).flows, null, 'a symlink is not read');
  // A structure from another generator (CodeBoarding) never uses flows.json, even a valid one left from a native run.
  await fs.rm(path.join(root, flowsPath));
  await write(flowsPath, flows);
  await write(analysisPath, analysis);
  await tab.reload();
  assert.equal(messages.at(-1).flows, null, 'not a native analysis');
  assert.equal(messages.at(-1).callGraph, null);
});

test('by default the tab runs the engine (first map and update on save) in a worker thread', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'unified-tab.cjs'), 'utf8');
  assert.match(source, /runNative = runNativeEngineInWorker\b/);
  assert.match(source, /require\('\.\/engine\/worker-run\.cjs'\)/);
});

test('a workspace with no runtime model builds one without AI so Level 0 shows the running system', async t => {
  const calls = [];
  const runtime = { version: 1, meta: { runtimeDetected: false }, nodes: [], edges: [] };
  const fx = await fixture(t, undefined, undefined, undefined, {
    buildRuntime: async root => { calls.push(root); return runtime; } });
  await fx.write(analysisPath, analysis);
  await fx.ready();
  assert.deepEqual(calls, [fx.root]);
  assert.equal(fx.messages.at(-1).type, 'unified');
  await fx.tab.receive({ type: 'unified-ready' });
  assert.equal(calls.length, 1, 'built once, not on every refresh');
  assert.equal(fx.messages.at(-1).type, 'unified', 'later refreshes keep the built model');
});

test('an existing runtime model is used as is', async t => {
  let calls = 0;
  const fx = await fixture(t, undefined, undefined, undefined, { buildRuntime: async () => { calls++; return null; } });
  await fx.write(analysisPath, analysis);
  await fx.write('.architecture-assessment/model.json', { version: 1, meta: { runtimeDetected: false }, nodes: [], edges: [] });
  await fx.ready();
  assert.equal(calls, 0);
});

test('a refresh that starts while the runtime model is being built waits for it', async t => {
  let release;
  let calls = 0;
  const runtime = { version: 1, meta: { runtimeDetected: false }, nodes: [], edges: [] };
  const gate = new Promise(resolve => { release = resolve; });
  const fx = await fixture(t, undefined, undefined, undefined, {
    buildRuntime: async () => { calls++; await gate; return runtime; } });
  await fx.write(analysisPath, analysis);
  const first = fx.ready();
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = fx.tab.receive({ type: 'unified-ready' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fx.messages.filter(m => m.type === 'unified').length, 0, 'nothing rendered before the build finished');
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.ok(fx.messages.some(m => m.type === 'unified'));
});

test('the working-tree map carries readiness.json and computes it live when missing, unreadable, wrong version or symlink', async t => {
  const readinessPath = '.architecture-assessment/readiness.json';
  const report = {
    version: 1,
    layers: [
      { id: 'code', label: 'Code + docstrings', status: 'ok', evidence: { sourceFiles: 2, documentedFiles: 2, ratio: 1, examples: [] }, hint: 'h1' },
      { id: 'docs', label: 'Docs + git', status: 'missing', evidence: { intentDocs: 0, harness: [], commits: 0, examples: [] }, hint: 'h2' },
      { id: 'tests', label: 'Tests', status: 'thin', evidence: { testFiles: 1, sourceFiles: 10, ratio: 0.1, examples: [] }, hint: 'h3' }
    ],
    outcome: 'poor',
    readingOrder: []
  };
  const { tab, write, messages, root } = await fixture(t);
  await write(analysisPath, nativeAnalysis);
  await tab.receive({ type: 'unified-ready' });
  assert.equal(messages.at(-1).readiness?.version, 1, 'no file'); assert.equal(messages.at(-1).readiness.layers.length, 3, 'no file');
  await write(readinessPath, report);
  await tab.reload();
  assert.deepEqual(messages.at(-1).readiness, report);
  await write(readinessPath, '{ not json');
  await tab.reload();
  assert.equal(messages.at(-1).readiness?.version, 1, 'unreadable'); assert.equal(messages.at(-1).readiness.layers.length, 3, 'unreadable');
  await write(readinessPath, { ...report, version: 99 });
  await tab.reload();
  assert.equal(messages.at(-1).readiness?.version, 1, 'wrong version'); assert.equal(messages.at(-1).readiness.layers.length, 3, 'wrong version');
  await fs.rm(path.join(root, readinessPath));
  await fs.symlink(path.join(root, analysisPath), path.join(root, readinessPath));
  await tab.reload();
  assert.equal(messages.at(-1).readiness?.version, 1, 'a symlink is not read'); assert.equal(messages.at(-1).readiness.layers.length, 3, 'a symlink is not read');
});

test('the working-tree map includes the structural model with docstrings and persists perspective view state', async t => {
  const store = new Map();
  const workspaceState = { get: key => store.get(key), update: (key, value) => { store.set(key, value); } };
  const fx = await fixture(t, undefined, undefined, undefined, { workspaceState });
  await fx.write(analysisPath, nativeAnalysis);
  await fx.write('api/routes.js', '/**\n * HTTP route handlers.\n *\n * Extra details.\n */\nexport function handle() {}\n');
  await fx.ready();
  const msg = fx.messages.at(-1);
  assert.equal(msg.type, 'unified');
  assert.ok(msg.structural && Array.isArray(msg.structural.nodes) && Array.isArray(msg.structural.edges));
  assert.ok(msg.structural.nodes.some(n => n.kind === 'folder' && n.id === 'dir:api'));
  const routesNode = msg.structural.nodes.find(n => n.kind === 'file' && n.path === 'api/routes.js');
  assert.ok(routesNode);
  assert.equal(routesNode.docstring, 'HTTP route handlers.');

  const saved = {
    expanded: [], scope: null, selected: [], edgeMode: 'focused', showReferences: false,
    perspective: 'structural', structuralExpanded: ['dir:api']
  };
  await fx.tab.receive({ type: 'unified-view-state', state: saved });
  const later = await fixture(t, undefined, fx.root, undefined, { workspaceState });
  await later.ready();
  assert.deepEqual(later.messages[0].viewState, saved);
});

test('the working-tree map includes discovered runtime features', async t => {
  const fx = await fixture(t);
  await fx.write(analysisPath, nativeAnalysis);
  await fx.write('api/routes.js', '\n\n\n\n/**\n * Handle incoming HTTP requests.\n */\nexport function route() {}\n');
  await fx.write('example/demo.js', 'import { route } from "../api/routes.js";\nroute();\n');
  await fx.ready();
  const msg = fx.messages.at(-1);
  assert.equal(msg.type, 'unified');
  assert.ok(Array.isArray(msg.features), 'message should carry features array');
  const found = msg.features.find(f => f.qualifiedName === 'route');
  assert.ok(found, 'should include example-used function route');
  assert.equal(found.name, 'Handle incoming HTTP requests');
  assert.deepEqual(found.usedInExamples, ['example/demo.js']);
});

test('a published view.json target is forwarded to the webview as agent-focus', async t => {
  const { write, ready, messages, watchers } = await fixture(t);
  await write(analysisPath, analysis);
  await ready();
  const view = '.architecture-assessment/view.json';
  const watcher = watchers.get(view);
  assert.ok(watcher, 'view.json is watched');
  const count = messages.length;
  await write(view, { version: 1, title: 'Feature: x', nodes: [], notes: ['Start here.'], target: { kind: 'feature', key: 'feature:abc' } });
  watcher.change();
  await waitForMessages(messages, count + 1);
  assert.deepEqual(messages.at(-1), { type: 'agent-focus', target: { kind: 'feature', key: 'feature:abc' }, note: 'Start here.' });
  await write(view, { version: 1, title: 'File: y', nodes: [], target: { kind: 'file', file: 'web/handlers.js' } });
  watcher.change();
  await waitForMessages(messages, count + 2);
  assert.deepEqual(messages.at(-1), { type: 'agent-focus', target: { kind: 'file', file: 'web/handlers.js' }, note: undefined });
  await write(view, { version: 1, title: 'Focus', nodes: ['cb:2.1'] });
  watcher.change();
  await write(view, { version: 1, title: 'Bad', nodes: [], target: { kind: 'other' } });
  watcher.change();
  await delay(150);
  assert.equal(messages.length, count + 2);
});

test('the unified payload carries insights and layers', async t => {
  const { write, ready, messages } = await fixture(t);
  await write(analysisPath, analysis);
  await ready();
  const payload = messages.find(message => message.type === 'unified');
  assert.ok(Array.isArray(payload.insights));
  assert.ok(payload.insights.length <= 20);
  assert.ok(payload.layers === null || Array.isArray(payload.layers.bands));
});

test('reveal-in-explorer reveals an analysed workspace file without taking focus from the map', async t => {
  const commands = [];
  let refocused = 0;
  const { write, ready, tab, vscode, warnings } = await fixture(t, undefined, undefined, undefined, { revealPanel: () => { refocused++; } });
  vscode.commands = { executeCommand: async (...args) => { commands.push(args); } };
  await write(analysisPath, analysis);
  await write('web/handlers.js', 'x');
  await ready();
  await tab.receive({ type: 'reveal-in-explorer', path: 'web/handlers.js' });
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], 'revealInExplorer');
  assert.match(commands[0][1].fsPath, /web\/handlers\.js$/);
  assert.equal(refocused, 1);
  await tab.receive({ type: 'reveal-in-explorer', path: '../outside.txt' });
  await tab.receive({ type: 'reveal-in-explorer', path: '/etc/passwd' });
  await tab.receive({ type: 'reveal-in-explorer', path: 'web/missing.js' });
  await tab.receive({ type: 'reveal-in-explorer' });
  assert.equal(commands.length, 1);
  assert.equal(refocused, 1);
  assert.equal(warnings.length, 0);
});

test('the unified payload carries cached folder one-liners, a lead sentence, and per-file bases and imports', async t => {
  const { write, ready, messages } = await fixture(t);
  const raw = structuredClone(analysis);
  const [file] = Object.keys(raw.files);
  raw.files[file].imports = { internal: [], external: ['bleak'], external_stdlib: ['asyncio'] };
  raw.files[file].bases = { Hub: ['Base'] };
  await write(analysisPath, raw);
  await write('.architecture-assessment/explanations/project-tree.json', {
    folders: { api: { text: 'The HTTP layer.', hash: 'x', sources: [] } },
    glance: { conclusion: 'A small app that controls a hub.', points: [], sources: [] }
  });
  await ready();
  const payload = messages.find(message => message.type === 'unified');
  assert.equal(payload.descriptions.api, 'The HTTP layer.');
  assert.equal(payload.lead, 'A small app that controls a hub.');
  assert.deepEqual(payload.anatomy[file], { imports: { internal: [], external: ['bleak'], external_stdlib: ['asyncio'] }, bases: { Hub: ['Base'] } });
});

test('the structural roles read the raw per-file imports: a file built on a third-party library is transport', async t => {
  const { write, ready, messages } = await fixture(t);
  const raw = structuredClone(analysis);
  const [file] = Object.keys(raw.files);
  raw.files[file].imports = { internal: [], external: ['bleak'], external_stdlib: [] };
  await write(analysisPath, raw);
  await ready();
  const payload = messages.find(message => message.type === 'unified');
  assert.equal(payload.structural.nodes.find(node => node.kind === 'file' && node.path === file).role, 'transport');
});

test('the lead falls back to the first README paragraph, and is empty without either', async t => {
  const readme = await fixture(t);
  await readme.write(analysisPath, analysis);
  await readme.write('README.md', '# Title\n\n![badge](x.svg)\n\nSampleLib talks to the hub\nover Bluetooth.\n\nSecond paragraph.\n');
  await readme.ready();
  assert.equal(readme.messages.find(m => m.type === 'unified').lead, 'SampleLib talks to the hub over Bluetooth.');
  const bare = await fixture(t);
  await bare.write(analysisPath, analysis);
  await bare.ready();
  const payload = bare.messages.find(m => m.type === 'unified');
  assert.equal(payload.lead, null);
  assert.deepEqual(payload.descriptions, {});
});

test('Inside a file: symbol docs are read from the workspace file and posted back', async t => {
  const { write, tab, messages } = await fixture(t);
  await write('src/hub.py', 'class Hub:\n    """Controls trains."""\n');
  await tab.receive({ type: 'unified-anatomy-docs', file: 'src/hub.py' });
  assert.deepEqual(messages.find(message => message.type === 'unified-anatomy-docs'),
    { type: 'unified-anatomy-docs', file: 'src/hub.py', docs: { Hub: 'Controls trains.' } });
  await tab.receive({ type: 'unified-anatomy-docs', file: 'src/missing.py' });
  await tab.receive({ type: 'unified-anatomy-docs', file: 42 });
  assert.equal(messages.filter(message => message.type === 'unified-anatomy-docs').length, 1, 'missing files and non-strings are skipped');
});

test('meaningData does not report external-library names as docs over-promise when imports come from the raw analysis', async t => {
  const { meaningData } = require('../src/unified-tab.cjs');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'meaning-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  await fs.writeFile(path.join(root, 'docs', 'modules.md'), 'The transport wraps `bleak.BleakClient` and calls `missing_helper`.\n');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'transport.py'), 'from bleak import BleakClient\n');
  const analysis = { files: new Map([['src/transport.py', { methods: { 'src.transport': [1, 1, 'MODULE', '', 'm1'] } }]]), methods: new Map() };
  const anatomy = { 'src/transport.py': { imports: { internal: [], external: ['bleak'], external_stdlib: [] } } };
  const { insights } = await meaningData({ root, analysis, features: [], sources: new Map(), anatomy });
  const titles = insights.map(i => i.title);
  assert.ok(!titles.some(title => title.includes('bleak')), titles.join(' | '));
  assert.ok(titles.some(title => title.includes('missing_helper')), titles.join(' | '));
});
