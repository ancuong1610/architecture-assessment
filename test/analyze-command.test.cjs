'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MODEL_PATH } = require('../src/system-model.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');

const ANALYSIS = '.codeboarding/analysis.json';

async function host(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'analyze-command-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const commands = new Map();
  const state = { runs: [], errors: [], notices: [], warnings: [], titles: [], progress: [], logs: [], answer: 'Replace', fail: undefined };
  const disposable = { dispose() {} };
  const vscode = {
    ProgressLocation: { Notification: 15 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
      getConfiguration: () => ({ get: (_name, fallback) => fallback }),
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable
    },
    commands: { registerCommand: (id, command) => commands.set(id, command), executeCommand() {} },
    window: {
      showErrorMessage(message, action) { state.errors.push(message); return action; },
      showInformationMessage(message, action) { state.notices.push([message, action]); },
      showWarningMessage(message, options, ...buttons) { state.warnings.push({ message, options, buttons }); return state.answer; },
      withProgress(options, task) {
        state.titles.push(options.title);
        assert.equal(options.cancellable, true);
        return task({ report: update => state.progress.push(update.message) }, { onCancellationRequested: () => disposable });
      },
      createOutputChannel: () => ({ appendLine: line => state.logs.push(line), show() {}, dispose() {} })
    }
  };
  const load = Module._load;
  Module._load = function (id, parent, isMain) {
    if (id === 'vscode') return vscode;
    if (id === './engine/index.cjs') return { GENERATOR: 'alpha-native@9.9.9', runNativeEngine: async (directory, options) => {
      state.runs.push([directory, typeof options.signal?.aborted]);
      options.onProgress('Reading code');
      if (state.fail) throw new Error(state.fail);
      await fs.mkdir(path.join(directory, '.codeboarding'), { recursive: true });
      await fs.writeFile(path.join(directory, ANALYSIS), JSON.stringify({ ...analysis, metadata: { ...analysis.metadata, generator: 'alpha-native@9.9.9' } }));
    } };
    return load.call(this, id, parent, isMain);
  };
  try {
    const extension = require.resolve('../src/extension.cjs');
    delete require.cache[extension];
    require(extension).activate({ subscriptions: [], workspaceState: { get() {}, update: async () => {} }, globalState: { get: () => true, update: async () => {} }, extensionUri: { fsPath: path.resolve(__dirname, '..') }, globalStorageUri: { fsPath: root } });
  } finally {
    Module._load = load;
  }
  return { root, state, commands, analyze: () => commands.get('architectureAssessment.analyzeCodeBoarding')() };
}

test('analyze runs the native engine with a local no-AI progress title and builds the running-system layer once', async t => {
  const { root, state, analyze } = await host(t);
  await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"react":"1"}}');
  await fs.writeFile(path.join(root, 'compose.yaml'), 'services:\n  project:\n    build: .\n');
  await analyze();
  assert.deepEqual(state.runs, [[root, 'boolean']]);
  assert.deepEqual(state.titles, ['Analyzing structure (local, no AI)']);
  assert.deepEqual(state.progress.slice(0, 2), ['Reading code', 'Building the running-system layer']);
  assert.equal(state.warnings.length, 0, 'no prompt when there is nothing to replace');
  assert.deepEqual(state.notices, [['Structure analysis complete.', 'Open map']]);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, MODEL_PATH), 'utf8')).meta.runtimeDetected, true);

  // An analysis that is already native is re-run without asking, and an existing model file keeps its bytes.
  await fs.writeFile(path.join(root, MODEL_PATH), 'preserve this existing model file');
  await analyze();
  assert.equal(state.runs.length, 2);
  assert.equal(state.warnings.length, 0);
  assert.equal(await fs.readFile(path.join(root, MODEL_PATH), 'utf8'), 'preserve this existing model file');
});

test('an existing CodeBoarding analysis is replaced only after the user confirms', async t => {
  const { root, state, analyze } = await host(t);
  await fs.mkdir(path.join(root, '.codeboarding'));
  const official = JSON.stringify(analysis);
  await fs.writeFile(path.join(root, ANALYSIS), official);
  state.answer = undefined;
  await analyze();
  assert.equal(state.warnings.length, 1);
  assert.equal(state.warnings[0].message, "Replace the existing CodeBoarding analysis with Alpha's native analysis?");
  assert.equal(state.warnings[0].options.modal, true);
  assert.deepEqual(state.warnings[0].buttons, ['Replace']);
  assert.equal(state.runs.length, 0);
  assert.equal(await fs.readFile(path.join(root, ANALYSIS), 'utf8'), official);
  state.answer = 'Replace';
  await analyze();
  assert.equal(state.runs.length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, ANALYSIS), 'utf8')).metadata.generator, 'alpha-native@9.9.9');
});

test('a failed native run is shown and logged without a completion notice', async t => {
  const { state, analyze } = await host(t);
  state.fail = 'Engine failed';
  await analyze();
  assert.equal(state.errors.at(-1), 'Engine failed');
  assert.match(state.logs.at(-1), /Engine failed/);
  assert.deepEqual(state.notices, []);
});
