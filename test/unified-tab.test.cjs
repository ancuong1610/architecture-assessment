'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createUnifiedTab } = require('../src/unified-tab.cjs');
const { MODEL_PATH } = require('../src/system-model.cjs');
const { analysis, model } = require('./fixtures/unified-map.cjs');

const analysisPath = '.codeboarding/analysis.json';

async function fixture(t, onAnalyze) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unified-tab-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const messages = [];
  const opened = [];
  const shown = [];
  const watchers = new Map();
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }) },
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
        opened.push(uri.fsPath);
        return { uri, lineCount: (await fs.readFile(uri.fsPath, 'utf8')).split('\n').length };
      }
    },
    window: { async showTextDocument(document, options) { shown.push({ document, options }); } }
  };
  async function write(file, contents) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  const tab = createUnifiedTab({ vscode, root, post: message => messages.push(message), onAnalyze });
  t.after(() => tab.dispose());
  return {
    root, tab, messages, opened, shown, watchers, write,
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

async function waitForMessages(messages, count) {
  for (let attempt = 0; attempt < 100 && messages.length < count; attempt++) await delay(20);
  assert.equal(messages.length, count);
}
