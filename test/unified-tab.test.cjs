'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createUnifiedTab } = require('../src/unified-tab.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { historyDocuments, DIFF_SCHEME } = require('../src/history-view.cjs');
const { MODEL_PATH } = require('../src/system-model.cjs');
const { createCompareRepo } = require('./fixtures/git-compare.cjs');
const { analysis, model } = require('./fixtures/unified-map.cjs');

const analysisPath = '.codeboarding/analysis.json';

async function fixture(t, onAnalyze, repository) {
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
        return { uri, lineCount: (await fs.readFile(uri.fsPath, 'utf8')).split('\n').length };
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
  const tab = createUnifiedTab({ vscode, root, post: message => messages.push(message), onAnalyze });
  t.after(() => tab.dispose());
  return {
    root, tab, messages, opened, shown, watchers, warnings, write, vscode,
    ready: () => tab.receive({ type: 'unified-ready' }),
    open: (file, line) => tab.receive({ type: 'unified-open-code', file, line })
  };
}

test('unified tab explains missing analysis, invalid fields and a missing map', async t => {
  const { write, ready, messages } = await fixture(t);
  await ready();
  assert.equal(messages.at(-1).type, 'unified-missing');
  assert.match(messages.at(-1).reason, /Run Analyze with CodeBoarding engine/);
  await write(analysisPath, '{');
  await ready();
  assert.match(messages.at(-1).reason, /analysis\.json document.*valid JSON/);
  await write(analysisPath, { metadata: { format_version: 'v0' } });
  await ready();
  assert.equal(messages.at(-1).type, 'unified-missing');
  assert.match(messages.at(-1).reason, /metadata\.format_version/);
  await write(analysisPath, analysis);
  await ready();
  assert.deepEqual(messages.at(-1), { type: 'unified-error', reason: 'Build the map first.' });
});

test('unified code links accept indexed analysis and runtime evidence files and reject invalid targets', async t => {
  const { root, write, ready, open, opened, shown, messages } = await fixture(t);
  const alias = 'web/symlink.js';
  const file = 'web/handlers.js';
  const runtime = 'runtime-only.js';
  await write(file, 'first\nsecond');
  await write(runtime, 'first');
  await write('unlisted.js', 'first');
  await fs.symlink(file.slice(4), path.join(root, alias));
  await write(analysisPath, { ...analysis, files: { ...analysis.files,
    [alias]: { methods: {} }, '../outside.js': { methods: {} }, [path.join(root, file)]: { methods: {} } } });
  await write(MODEL_PATH, { ...model, edges: model.edges.map((edge, index) =>
    index === 0 ? { ...edge, evidence: [...edge.evidence, { file: runtime, line: 1 }] } : edge) });
  await open(file, 1);
  assert.deepEqual(opened, []);
  await ready();
  assert.equal(messages.at(-1).type, 'unified');
  for (const target of [alias, '../outside.js', path.join(root, file), 'unlisted.js']) await open(target, 1);
  for (const line of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) await open(file, line);
  assert.deepEqual(opened, []);
  await open(file, 3);
  assert.deepEqual(shown, []);
  await open(file, 2);
  await open(runtime, 1);
  assert.deepEqual(shown.map(item => item.document.uri.fsPath), [path.join(root, file), path.join(root, runtime)]);
  assert.deepEqual(shown.map(item => item.options.selection.start.line), [1, 0]);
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
  assert.equal(messages.at(-1).type, 'unified-error');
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

test('file comparison, Swap, and Stop keep evidence with the correct analysis', async t => {
  const { root, tab, ready, write, messages, shown, warnings, vscode } = await fixture(t);
  const file = 'web/handlers.js';
  const external = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unified-import-')));
  t.after(() => fs.rm(external, { recursive: true, force: true }));
  const exported = path.join(external, 'export.json');
  const changed = structuredClone(analysis);
  changed.files[file].methods.outer[3] = 'new-hash';
  await fs.writeFile(exported, JSON.stringify(changed));
  await write(file, 'original\n'.repeat(20));
  await write(analysisPath, analysis);
  await write(MODEL_PATH, model);
  vscode.window.showOpenDialog = async () => [{ fsPath: exported }];
  await ready();
  await tab.receive({ type: 'unified-compare' });
  const compared = messages.findLast(message => message.type === 'unified').model;
  assert.deepEqual(compared.comparison, { base: analysisPath, head: exported });
  assert.ok(compared.nodes.some(node => node.change.reasons.some(reason => reason.file === file && reason.side === 'head')));
  await tab.receive({ type: 'unified-open-code', file, line: 1, side: 'head' });
  assert.equal(shown.length, 0);
  assert.match(warnings.at(-1), /unavailable for this analysis/);
  await tab.receive({ type: 'unified-open-code', file, line: 1, side: 'base' });
  assert.equal(shown.at(-1).document.uri.fsPath, path.join(root, file));

  await tab.receive({ type: 'unified-swap' });
  assert.deepEqual(messages.at(-1).model.comparison, { base: exported, head: analysisPath });
  await tab.receive({ type: 'unified-open-code', file, line: 1, side: 'head' });
  assert.equal(shown.length, 2);
  await tab.receive({ type: 'unified-stop' });
  assert.equal(messages.at(-1).type, 'unified');
  assert.equal(messages.at(-1).model.comparison, undefined);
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
  await tab.receive({ type: 'unified-open-code', file, line: 2, side: 'base' });
  await tab.receive({ type: 'unified-open-code', file, line: 2, side: 'head' });
  assert.deepEqual(opened, []);
  assert.doesNotMatch(shown[0].document.content, /client.POST/);
  assert.match(shown[1].document.content, /client.POST/);
  assert.equal(shown[1].options.selection.start.line, 1);
  await tab.receive({ type: 'unified-swap' });
  await tab.receive({ type: 'unified-open-code', file, line: 2, side: 'head' });
  assert.equal(shown[2].document.content, shown[0].document.content);
});

async function waitForMessages(messages, count) {
  for (let attempt = 0; attempt < 100 && messages.length < count; attempt++) await delay(20);
  assert.equal(messages.length, count);
}
