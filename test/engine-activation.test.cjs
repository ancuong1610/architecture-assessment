'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');
const { interpreter } = require('../src/polyglot.cjs');

test('interpreter order: configured, then PATH; a managed engine venv is no longer consulted', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aa-py-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  const engine = path.join(base, 'engine');
  const bin = path.join(base, 'pathbin');
  await fs.mkdir(root);
  await fs.mkdir(bin);
  const script = '#!/bin/sh\necho "Python 3.12.1"\n';
  const venvBin = process.platform === 'win32' ? path.join(engine, '.venv', 'Scripts') : path.join(engine, '.venv', 'bin');
  await fs.mkdir(venvBin, { recursive: true });
  const venvPython = path.join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python');
  const configured = path.join(base, 'configured-python');
  const onPath = path.join(bin, process.platform === 'win32' ? 'python3.exe' : 'python3');
  for (const file of [venvPython, configured, onPath]) await fs.writeFile(file, script, { mode: 0o755 });
  if (process.platform === 'win32') return; // The shell stubs only run on POSIX.
  const original = process.env.PATH;
  const originalEnvPython = process.env.ARCHITECTURE_ASSESSMENT_PYTHON;
  delete process.env.ARCHITECTURE_ASSESSMENT_PYTHON;
  process.env.PATH = bin;
  t.after(() => {
    process.env.PATH = original;
    if (originalEnvPython !== undefined) process.env.ARCHITECTURE_ASSESSMENT_PYTHON = originalEnvPython;
  });
  const real = file => fs.realpath(file);
  assert.equal((await interpreter(root, { pythonExecutable: configured, engine }, [], 10)).binary, await real(configured));
  assert.equal((await interpreter(root, { engine }, [], 10)).binary, await real(onPath));
  assert.equal((await interpreter(root, { engine: path.join(base, 'missing') }, [], 10)).binary, await real(onPath));
  assert.equal((await interpreter(root, {}, [], 10)).binary, await real(onPath));
});

function activateWith(vscode) {
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? vscode : load.call(this, id, ...args); };
  try {
    delete require.cache[require.resolve('../src/extension.cjs')];
    return require('../src/extension.cjs').activate;
  } finally {
    Module._load = load;
  }
}

test('Restricted Mode registers only a trust hint, and a trust grant activates fully without a reload', () => {
  const registered = [];
  const items = [];
  let onGrant;
  const make = () => ({ disposed: false, dispose() { this.disposed = true; } });
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    commands: { registerCommand: name => { const d = make(); d.name = name; registered.push(d); return d; }, executeCommand: async () => {} },
    workspace: {
      isTrusted: false,
      workspaceFolders: [],
      onDidGrantWorkspaceTrust: fn => { onGrant = fn; return make(); },
      registerTextDocumentContentProvider: make,
      onDidCloseTextDocument: make,
    },
    window: { createStatusBarItem: () => { const item = { ...make(), show() { this.shown = true; } }; items.push(item); return item; } },
  };
  const activate = activateWith(vscode);
  const context = { subscriptions: [] };
  activate(context);
  assert.equal(items.length, 1);
  assert.match(items[0].text, /\$\(shield\) Architecture: trust this folder/);
  assert.match(items[0].tooltip, /trusted folder/);
  assert.equal(items[0].command, 'workbench.trust.manage');
  assert.equal(items[0].shown, true);
  assert.ok(registered.length > 0 && registered.every(d => d.name.startsWith('architectureAssessment.')));
  const restricted = new Set(registered.map(d => d.name));
  assert.ok(restricted.has('architectureAssessment.open'));
  assert.ok(typeof onGrant === 'function');
  vscode.workspace.isTrusted = true;
  onGrant();
  assert.equal(items[0].disposed, true, 'the hint is removed');
  assert.ok(registered.filter(d => d.disposed).length >= restricted.size, 'restricted stubs are disposed before real registration');
  assert.equal(items.length, 2, 'full activation adds the Architecture entry');
  assert.equal(items[1].command, 'architectureAssessment.open');
  const full = registered.filter(d => !d.disposed).map(d => d.name);
  assert.ok(full.includes('architectureAssessment.analyzeCodeBoarding'));
  assert.ok(!full.includes('architectureAssessment.setUpEngine') && !full.includes('architectureAssessment.resetEngine'));
});

test('nothing in src or media refers to the CodeBoarding runner, and the manifest has no engine-setup commands', async () => {
  const root = path.join(__dirname, '..');
  for (const folder of ['src', 'media']) {
    for (const entry of await fs.readdir(path.join(root, folder), { recursive: true })) {
      if (!/\.(?:cjs|js)$/.test(entry)) continue;
      const text = await fs.readFile(path.join(root, folder, entry), 'utf8');
      assert.doesNotMatch(text, /cb-engine|engine-setup|runCodeBoarding/, `${folder}/${entry}`);
    }
  }
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(!commands.includes('architectureAssessment.setUpEngine') && !commands.includes('architectureAssessment.resetEngine'));
  const analyze = manifest.contributes.commands.find(command => command.command === 'architectureAssessment.analyzeCodeBoarding');
  assert.equal(analyze.title, 'Analyze Structure');
  const properties = manifest.contributes.configuration.properties;
  for (const key of ['codeboardingEngine', 'codeboardingLlm']) {
    assert.match(properties['architectureAssessment.' + key].deprecationMessage, /^Ignored since 0\.14: /);
  }
  const executable = properties['architectureAssessment.codeboardingExecutable'];
  assert.equal(executable.deprecationMessage, undefined);
  assert.match(executable.description, /Generate Map With CodeBoarding/);
});
