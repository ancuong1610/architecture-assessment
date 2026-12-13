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
  const state = { runs: [], errors: [], notices: [], warnings: [], titles: [], progress: [], logs: [], answer: 'Replace', fail: undefined,
    picks: [], pick: 'Local names (no AI)', consent: 'Name boxes', agent: 0, cli: [], naming: [], hookWarnings: [], full: [] };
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
      showQuickPick(items, options) { state.picks.push({ items, options }); return items.find(item => item.label === state.pick); },
      showErrorMessage(message, action) { state.errors.push(message); return action; },
      showInformationMessage(message, action) { state.notices.push([message, action]); },
      showWarningMessage(message, options, ...buttons) {
        state.warnings.push({ message, options, buttons });
        return buttons.includes('Name boxes') ? state.consent : state.answer;
      },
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
    if (id === './engine-select.cjs') return { selectEngine: async () => ({ engine: 'claude', executable: '/bin/claude' }) };
    if (id.endsWith('agent-request.cjs')) return { AGENT_TIMEOUT: 1, askAgent: async () => { state.agent++; return { via: 'unavailable' }; } };
    if (id.endsWith('extract.cjs')) {
      return { ...load.call(this, id, parent, isMain), runEngine: async (...args) => {
        state.cli.push(args);
        return { names: [{ id: 'a', name: 'AI named box', description: 'Named.' }] };
      } };
    }
    if (id === './engine/index.cjs') return { GENERATOR: 'alpha-native@9.9.9', runNativeEngine: async (directory, options) => {
      state.runs.push([directory, typeof options.signal?.aborted, typeof options.naming]);
      state.full.push(options.full);
      options.onProgress('Reading code');
      if (state.fail) throw new Error(state.fail);
      let override;
      if (options.naming) {
        try {
          override = await options.naming([[{ id: 'a', parent: null, files: ['a.py'], name: 'Alpha', keyEntities: [], entries: [], relations: [] }]]);
          state.naming.push(override);
        } catch (error) { state.hookWarnings.push(error.message); }
      }
      await fs.mkdir(path.join(directory, '.codeboarding'), { recursive: true });
      await fs.writeFile(path.join(directory, ANALYSIS), JSON.stringify({ ...analysis, metadata: { ...analysis.metadata, generator: 'alpha-native@9.9.9' } }));
      return { warnings: state.hookWarnings };
    } };
    return load.call(this, id, parent, isMain);
  };
  try {
    const extension = require.resolve('../src/extension.cjs');
    delete require.cache[extension];
    delete require.cache[require.resolve('../src/engine/ai-names.cjs')];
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
  assert.deepEqual(state.runs, [[root, 'boolean', 'undefined']]);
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

test('the Analyze picker offers local names first and local names never ask or send anything', async t => {
  const { state, analyze } = await host(t);
  await analyze();
  assert.deepEqual(state.picks[0].items.map(item => item.label), ['Local names (no AI)', 'Name boxes with AI']);
  assert.equal(state.runs[0][2], 'undefined', 'no naming hook without the AI choice');
  assert.equal(state.warnings.length, 0);
  assert.equal(state.agent + state.cli.length, 0);
});

test('closing the picker cancels the analysis', async t => {
  const { state, analyze } = await host(t);
  state.pick = undefined;
  await analyze();
  assert.equal(state.runs.length, 0);
});

test('choosing AI names shows the consent modal before any request; accepting runs the CLI when no agent is linked', async t => {
  const { state, analyze } = await host(t);
  state.pick = 'Name boxes with AI';
  await analyze();
  assert.equal(state.runs[0][2], 'function');
  assert.equal(state.warnings.length, 1);
  assert.equal(state.warnings[0].message, 'Name boxes with Claude? Sends 1 facts (box, file and function names, entry points, arrow labels). No source code.');
  assert.equal(state.warnings[0].options.modal, true);
  assert.deepEqual(state.warnings[0].buttons, ['Name boxes']);
  assert.equal(state.agent, 1, 'the agent link is tried first');
  assert.equal(state.cli.length, 1);
  assert.equal(state.naming[0].via, 'cli');
  assert.equal(state.naming[0].source, 'ai:claude');
  assert.deepEqual(state.titles, ['Analyzing structure']);
});

test('declining the AI consent falls back to local names with nothing sent', async t => {
  const { state, analyze } = await host(t);
  state.pick = 'Name boxes with AI';
  state.consent = undefined;
  await analyze();
  assert.equal(state.warnings.length, 1);
  assert.equal(state.agent, 0);
  assert.equal(state.cli.length, 0);
  assert.equal(state.naming[0], undefined);
  assert.deepEqual(state.notices, [['Structure analysis complete.', 'Open map']]);
});

test('an explicit Analyze is a full run, so the naming choice applies to every box (AI or local)', async t => {
  const { root, state, analyze } = await host(t);
  await fs.mkdir(path.join(root, '.architecture-assessment'), { recursive: true });
  await fs.writeFile(path.join(root, '.architecture-assessment', 'boxes-state.json'), '{"version":1}');
  await analyze();
  state.pick = 'Name boxes with AI';
  await analyze();
  assert.deepEqual(state.full, [true, true]);
  assert.equal(state.naming.length, 1, 'the namer was called on the AI run');
});
