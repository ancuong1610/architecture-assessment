'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ensureEngine, ENGINE_COMMIT } = require('../scripts/baseline/engine-setup.cjs');
const { findTool, selectEngine } = require('../src/engine-select.cjs');

const PYPROJECT = '[project]\nname = "codeboarding"\nversion = "0.0.0"\n';

async function sandbox(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'aa-engine-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const storage = path.join(base, 'storage');
  await fs.mkdir(storage);
  return { base, storage, managed: path.join(storage, 'codeboarding-engine'), context: { globalStorageUri: { fsPath: storage } } };
}

async function installEngine(dir, { venv = true } = {}) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'pyproject.toml'), PYPROJECT);
  if (venv) await fs.mkdir(path.join(dir, '.venv'));
}

// Scripted VS Code: answers are consumed in order per call kind.
function fakeVscode({ configured = '', info = [], errors = [], dialog = [] } = {}) {
  const state = { setting: configured, updates: [], infos: [], errors: [], terminals: [], logShown: false };
  const channel = { lines: [], appendLine(line) { this.lines.push(line); }, show() { state.logShown = true; } };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    ProgressLocation: { Notification: 15 },
    workspace: { getConfiguration: () => ({
      get: (key, fallback) => (key === 'codeboardingEngine' ? state.setting : fallback),
      update: async (key, value, target) => { state.updates.push({ key, value, target }); state.setting = value; }
    }) },
    window: {
      showInformationMessage: async (message, ...rest) => { state.infos.push({ message, rest }); return info.shift(); },
      showErrorMessage: async (message, ...rest) => { state.errors.push({ message, rest }); return errors.shift(); },
      showWarningMessage: async () => undefined,
      showOpenDialog: async () => dialog.shift(),
      createTerminal: options => {
        const terminal = { options, sent: [], shown: false, show() { this.shown = true; }, sendText(text, execute) { this.sent.push({ text, execute }); } };
        state.terminals.push(terminal);
        return terminal;
      },
      withProgress: async (_options, task) => {
        const listeners = [];
        const token = { isCancellationRequested: false, onCancellationRequested: fn => { listeners.push(fn); return { dispose() {} }; } };
        state.cancel = () => { token.isCancellationRequested = true; listeners.forEach(fn => fn()); };
        return task({ report() {} }, token);
      }
    }
  };
  return { vscode, state, channel };
}

// Fake command runner that mimics git clone, git checkout, rev-parse and uv sync on the filesystem.
function fakeRun({ head = ENGINE_COMMIT, failOn, onCall } = {}) {
  const calls = [];
  const run = async (command, args, { cwd, signal } = {}) => {
    calls.push({ command, args, cwd });
    await onCall?.({ command, args, cwd, signal });
    if (failOn?.(command, args)) throw new Error('boom');
    if (args[0] === 'clone') await installEngine(args.at(-1), { venv: false });
    if (args.includes('rev-parse')) return { stdout: head + '\n' };
    if (args[0] === 'sync') await fs.mkdir(path.join(cwd, '.venv'), { recursive: true });
    return { stdout: '' };
  };
  return { run, calls };
}

const tools = (map = { git: '/bin/git', uv: '/bin/uv' }) => async name => map[name];

test('a configured, valid engine is returned without prompting', async t => {
  const box = await sandbox(t);
  const engine = path.join(box.base, 'checkout');
  await installEngine(engine, { venv: false });
  const { vscode, state, channel } = fakeVscode({ configured: engine });
  const result = await ensureEngine(vscode, box.context, { output: channel, run: fakeRun().run, find: tools() });
  assert.equal(result, await fs.realpath(engine));
  assert.equal(state.infos.length, 0);
});

test('a valid managed install is adopted into the global setting without prompting', async t => {
  const box = await sandbox(t);
  await installEngine(box.managed);
  const { vscode, state, channel } = fakeVscode();
  const { run } = fakeRun();
  assert.equal(await ensureEngine(vscode, box.context, { output: channel, run, find: tools() }), box.managed);
  assert.deepEqual(state.updates, [{ key: 'codeboardingEngine', value: box.managed, target: 1 }]);
  assert.equal(state.infos.length, 0);
});

test('no engine: the modal explains the download, then Set up clones the pinned commit, syncs and swaps it in', async t => {
  const box = await sandbox(t);
  const { vscode, state, channel } = fakeVscode({ info: ['Set up'] });
  const { run, calls } = fakeRun();
  const result = await ensureEngine(vscode, box.context, { output: channel, run, find: tools() });
  assert.equal(result, box.managed);
  assert.match(state.infos[0].message, /2–4 minutes/);
  assert.match(state.infos[0].message, /2fbae6b/);
  assert.match(state.infos[0].message, /Nothing from your repository is sent anywhere/);
  assert.deepEqual(state.infos[0].rest, [{ modal: true }, 'Set up', 'Use an existing checkout…']);
  const clone = calls.find(call => call.args[0] === 'clone');
  assert.deepEqual(clone.args.slice(0, 4), ['clone', '--branch', 'research-nollm', '--single-branch']);
  assert.match(clone.args[4], /ancuong1610\/CodeBoarding\.git$/);
  assert.notEqual(clone.args.at(-1), box.managed, 'clones into a temp sibling first');
  assert.equal(path.dirname(clone.args.at(-1)), box.storage);
  assert.ok(calls.some(call => call.args.includes('--detach') && call.args.includes(ENGINE_COMMIT)));
  assert.ok(calls.some(call => call.args[0] === 'sync' && call.args.join(' ').includes('--python 3.12')));
  assert.deepEqual(state.updates.at(-1), { key: 'codeboardingEngine', value: box.managed, target: 1 });
  assert.deepEqual((await fs.readdir(box.storage)).sort(), ['codeboarding-engine']);
  await fs.stat(path.join(box.managed, '.venv'));
});

test('missing git shows the install hint with Retry and continues once git appears', async t => {
  const box = await sandbox(t);
  const { vscode, state, channel } = fakeVscode({ info: ['Set up'], errors: ['Retry'] });
  let probes = 0;
  const find = async name => (name === 'git' ? (++probes > 1 ? '/bin/git' : undefined) : '/bin/uv');
  await ensureEngine(vscode, box.context, { output: channel, run: fakeRun().run, find });
  assert.match(state.errors[0].message, /Git is required.*xcode-select --install.*git-scm\.com.*Retry/);
  assert.deepEqual(state.errors[0].rest, ['Retry']);
});

test('missing uv opens a terminal with the installer typed but never executed', async t => {
  const box = await sandbox(t);
  const { vscode, state, channel } = fakeVscode({ info: ['Set up', 'Open terminal', 'Retry'] });
  let probes = 0;
  const find = async name => (name === 'uv' ? (++probes > 1 ? '/bin/uv' : undefined) : '/bin/git');
  await ensureEngine(vscode, box.context, { output: channel, run: fakeRun().run, find });
  assert.match(state.infos[1].message, /needs uv/);
  assert.deepEqual(state.infos[1].rest, [{ modal: true }, 'Open terminal']);
  assert.equal(state.terminals.length, 1);
  assert.equal(state.terminals[0].sent.length, 1);
  assert.equal(state.terminals[0].sent[0].execute, false);
  assert.match(state.terminals[0].sent[0].text, /astral\.sh\/uv\/install/);
  assert.match(state.infos[2].message, /Press Enter in the terminal to install uv, then click Retry/);
});

test('declining the uv terminal cancels without cloning', async t => {
  const box = await sandbox(t);
  const { vscode, state, channel } = fakeVscode({ info: ['Set up', undefined] });
  const { run, calls } = fakeRun();
  await assert.rejects(ensureEngine(vscode, box.context, { output: channel, run, find: tools({ git: '/bin/git' }) }), { code: 'ENGINE_CANCELLED' });
  assert.equal(calls.length, 0);
  assert.equal(state.terminals.length, 0);
});

test('cancelling during setup removes the temp directory and keeps the existing install untouched', async t => {
  const box = await sandbox(t);
  await installEngine(box.managed);
  await fs.writeFile(path.join(box.managed, 'marker'), 'old');
  const { vscode, state, channel } = fakeVscode({ info: ['Set up'] });
  // The install is stale (wrong commit), so the prompt shows. Cancel while uv sync runs.
  const { run } = fakeRun({ head: 'f'.repeat(40), onCall: ({ args }) => { if (args[0] === 'sync') state.cancel(); } });
  await assert.rejects(ensureEngine(vscode, box.context, { output: channel, run, find: tools() }), { code: 'ENGINE_CANCELLED' });
  assert.deepEqual((await fs.readdir(box.storage)).sort(), ['codeboarding-engine']);
  assert.equal(await fs.readFile(path.join(box.managed, 'marker'), 'utf8'), 'old');
  assert.equal(state.errors.length, 0, 'a cancel is not reported as a failure');
});

test('a failed install cleans up, offers Show log and reports the failure', async t => {
  const box = await sandbox(t);
  const { vscode, state, channel } = fakeVscode({ info: ['Set up'], errors: ['Show log'] });
  const { run } = fakeRun({ failOn: (_c, args) => args[0] === 'sync' });
  await assert.rejects(ensureEngine(vscode, box.context, { output: channel, run, find: tools() }), { code: 'ENGINE_SETUP', reported: true });
  assert.deepEqual(state.errors[0].rest, ['Show log']);
  assert.equal(state.logShown, true);
  assert.deepEqual(await fs.readdir(box.storage), []);
});

test('a managed install on a different commit triggers the setup prompt again', async t => {
  const box = await sandbox(t);
  await installEngine(box.managed);
  const { vscode, state, channel } = fakeVscode();
  const { run } = fakeRun({ head: 'a'.repeat(40) });
  await assert.rejects(ensureEngine(vscode, box.context, { output: channel, run, find: tools() }), { code: 'ENGINE_CANCELLED' });
  assert.match(state.infos[0].message, /Set up the analysis engine\?/);
  assert.equal(state.updates.length, 0);
});

test('Use an existing checkout validates the folder and sets the setting', async t => {
  const box = await sandbox(t);
  const checkout = path.join(box.base, 'mine');
  await installEngine(checkout, { venv: false });
  const { vscode, state, channel } = fakeVscode({ info: ['Use an existing checkout…'], dialog: [[{ fsPath: checkout }]] });
  const result = await ensureEngine(vscode, box.context, { output: channel, run: fakeRun().run, find: tools() });
  assert.equal(result, await fs.realpath(checkout));
  assert.deepEqual(state.updates, [{ key: 'codeboardingEngine', value: await fs.realpath(checkout), target: 1 }]);
  const bad = fakeVscode({ info: ['Use an existing checkout…'], dialog: [[{ fsPath: box.base }]] });
  await assert.rejects(ensureEngine(bad.vscode, box.context, { output: bad.channel, run: fakeRun().run, find: tools() }), { code: 'ENGINE_PATH' });
});

test('findTool checks PATH first, then the common install directories', async () => {
  const present = new Set(['/custom/bin/uv', '/home/me/.local/bin/uv', '/opt/homebrew/bin/git']);
  const check = async file => present.has(file);
  const base = { platform: 'darwin', home: '/home/me', check };
  assert.equal(await findTool('uv', { ...base, env: { PATH: '/custom/bin:/usr/bin' } }), '/custom/bin/uv');
  assert.equal(await findTool('uv', { ...base, env: { PATH: '/usr/bin' } }), '/home/me/.local/bin/uv');
  assert.equal(await findTool('git', { ...base, env: { PATH: '' } }), '/opt/homebrew/bin/git');
  assert.equal(await findTool('codex', { ...base, env: { PATH: '/usr/bin' } }), undefined);
  assert.equal(await findTool('../git', { ...base, env: { PATH: '/usr/bin' } }), undefined);
});

test('findTool on Windows looks in the user and Git directories and honours PATHEXT', async () => {
  const wanted = path.win32.resolve('C:\\Users\\me\\.local\\bin', 'uv.exe');
  const seen = [];
  const check = async file => { seen.push(file); return file.toLowerCase() === wanted.toLowerCase(); };
  const found = await findTool('uv', { platform: 'win32', home: 'C:\\Users\\me', env: { PATH: '', USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', PATHEXT: '.EXE' }, check });
  assert.equal(found.toLowerCase(), wanted.toLowerCase());
  const git = await findTool('git', { platform: 'win32', home: 'C:\\Users\\me', env: { PATH: '', USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ProgramFiles: 'C:\\Program Files' }, check: async file => /Git[\\/]cmd[\\/]git\.exe$/i.test(file) });
  assert.match(git, /Git[\\/]cmd[\\/]git\.exe$/i);
});

function configFor({ explicit, executables = {} } = {}) {
  return { workspace: { getConfiguration: () => ({
    get: (key, fallback) => (key === 'claimsEngine' ? explicit ?? 'claude' : executables[key] ?? fallback),
    inspect: () => ({ defaultValue: 'claude', globalValue: explicit })
  }) } };
}

test('selectEngine prefers Claude when the setting is unset and falls back to Codex', async () => {
  const both = async name => `/bin/${name}`;
  assert.deepEqual(await selectEngine(configFor(), undefined, both), { engine: 'claude', executable: '/bin/claude' });
  const onlyCodex = async name => (name === 'codex' ? '/bin/codex' : undefined);
  assert.deepEqual(await selectEngine(configFor(), undefined, onlyCodex), { engine: 'codex', executable: '/bin/codex' });
});

test('selectEngine keeps an explicit codex setting even when Claude is installed', async () => {
  const both = async name => `/bin/${name}`;
  assert.deepEqual(await selectEngine(configFor({ explicit: 'codex' }), undefined, both), { engine: 'codex', executable: '/bin/codex' });
  assert.deepEqual(await selectEngine(configFor({ explicit: 'claude' }), undefined, both), { engine: 'claude', executable: '/bin/claude' });
});
