'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { findUv, runCodeBoarding, validateEngine } = require('../src/cb-engine.cjs');

const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv';

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-cb-engine-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const engine = path.join(base, 'engine checkout');
  const root = path.join(base, 'workspace root');
  const bin = path.join(base, 'bin');
  await Promise.all([engine, root, bin].map(directory => fs.mkdir(directory)));
  await fs.writeFile(path.join(engine, 'pyproject.toml'), '[project]\nname = "codeboarding"\n');
  const uv = path.join(bin, uvName);
  await fs.writeFile(uv, '', { mode: 0o755 });
  return { base, engine, root, uv, env: { PATH: bin, DO_NOT_TRACK: '0', CODEBOARDING_TELEMETRY: 'true', EXAMPLE: 'inherited' } };
}

function childFixture() {
  const child = new EventEmitter();
  Object.assign(child, { pid: 1234, stdout: new PassThrough(), stderr: new PassThrough() });
  return child;
}

test('engine command uses argument arrays, output override and telemetry opt-outs in both modes', async t => {
  const { base, engine, root, uv, env } = await fixture(t);
  for (const llm of ['none', 'configured']) {
    const outputDir = llm === 'configured' ? path.join(base, 'scratch output') : undefined;
    const expectedOutput = outputDir ?? path.join(root, '.codeboarding');
    const result = await runCodeBoarding(root, { engine, llm, outputDir, env,
      spawnProcess(executable, args, options) {
        assert.equal(executable, uv);
        const expected = ['run', '--directory', engine, 'codeboarding', 'full', '--local', root,
          '--output-dir', expectedOutput];
        if (llm === 'none') expected.push('--no-llm');
        assert.deepEqual(args, expected);
        assert.equal(options.shell, false);
        assert.equal(options.cwd, root);
        assert.deepEqual(options.env, { ...env, DO_NOT_TRACK: '1', CODEBOARDING_TELEMETRY: 'false' });
        const child = childFixture();
        queueMicrotask(() => child.emit('close', 0));
        return child;
      }
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputDir, expectedOutput);
    assert.ok(result.durationMs >= 0);
  }
  assert.equal(env.DO_NOT_TRACK, '0');
});

test('explicit binary location uses the supported CLI flag without changing defaults', async t => {
  const { engine, root, env } = await fixture(t);
  const binaryLocation = path.join(root, 'existing binaries');
  await runCodeBoarding(root, { engine, env, binaryLocation,
    spawnProcess(executable, args) {
      assert.deepEqual(args.slice(-2), ['--binary-location', binaryLocation]);
      const child = childFixture();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }
  });
});

test('uv discovery tries PATH in order, then Homebrew, then provides an install message', async t => {
  const { base } = await fixture(t);
  const dirs = ['first', 'second', 'third'].map(name => path.join(base, name));
  const candidates = dirs.map(dir => path.join(dir, uvName));
  const searchPath = dirs.join(path.delimiter);
  const homebrew = '/opt/homebrew/bin/uv';
  const checked = [];
  const exists = expected => async file => {
    checked.push(file);
    return file === expected;
  };
  assert.equal(await findUv(searchPath, exists(candidates[1])), candidates[1]);
  assert.deepEqual(checked.splice(0), candidates.slice(0, 2));
  assert.equal(await findUv(searchPath, exists(homebrew)), homebrew);
  assert.deepEqual(checked.splice(0), [...candidates, homebrew]);
  await assert.rejects(findUv(searchPath, exists()), { code: 'ENGINE_UV', message: /Install uv/ });
  assert.deepEqual(checked, [...candidates, homebrew]);
});

test('engine validation requires the CodeBoarding project name in a regular pyproject.toml', async t => {
  const { base, engine, root } = await fixture(t);
  const manifest = path.join(engine, 'pyproject.toml');
  const invalid = { code: 'ENGINE_PATH', message: /Set architectureAssessment\.codeboardingEngine to the engine checkout/ };
  assert.equal(await validateEngine(engine), engine);
  for (const candidate of ['', ' ', root, path.join(base, 'missing')]) await assert.rejects(validateEngine(candidate), invalid);
  for (const content of [
    '[tool.example]\nname = "codeboarding"\n',
    '[build-system]\ndescription = """\n[project]\nname = "codeboarding"\n"""\n',
    '[project]\nname = "other"\n',
    '[project]\nname = "codeboarding"\nname = "other"\n'
  ]) {
    await fs.writeFile(manifest, content);
    await assert.rejects(validateEngine(engine), invalid);
  }
  await fs.unlink(manifest);
  await fs.mkdir(manifest);
  await assert.rejects(validateEngine(engine), invalid);
});

test('cancellation and timeout kill the process group', { skip: process.platform === 'win32' }, async t => {
  const { engine, root, env } = await fixture(t);
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const child = childFixture();
    const kills = [];
    const run = runCodeBoarding(root, { engine, env, signal: controller.signal, timeoutMs: cancel ? 1000 : 5,
      spawnProcess(_executable, _args, options) {
        assert.equal(options.detached, true);
        if (cancel) queueMicrotask(() => controller.abort());
        return child;
      },
      killProcess(pid, signal) {
        kills.push([pid, signal]);
        child.emit('close', null);
      }
    });
    await assert.rejects(run, { code: cancel ? 'ENGINE_CANCELLED' : 'ENGINE_TIMEOUT', exitCode: null });
    assert.deepEqual(kills, [[-child.pid, 'SIGKILL']]);
  }
  await assert.rejects(runCodeBoarding(root, { engine, env, signal: AbortSignal.abort(),
    spawnProcess: () => assert.fail('a cancelled run spawned uv') }), { code: 'ENGINE_CANCELLED' });
});

test('failure keeps the last 20 log lines and streams redacted stderr to progress', async t => {
  const { engine, root, env } = await fixture(t);
  const child = childFixture();
  const progress = [];
  const stdout = Array.from({ length: 22 }, (_, index) => `log ${index + 1}`);
  await assert.rejects(runCodeBoarding(root, { engine, env, llm: 'configured', onProgress: line => progress.push(line),
    spawnProcess() {
      queueMicrotask(() => {
        child.stdout.write(stdout.join('\n') + '\n');
        const home = os.homedir();
        child.stderr.write(home.slice(0, 5));
        child.stderr.write(home.slice(5) + '/foo\r\nNo LLM provider selected');
        child.emit('close', 1);
      });
      return child;
    }
  }), { code: 'ENGINE_PROVIDER', exitCode: 1, message: /provider and API key/,
    logLines: [...stdout.slice(-18), '~/foo', 'No LLM provider selected'] });
  assert.deepEqual(progress, ['~/foo', 'No LLM provider selected']);
});

test('extension command opens engine settings, gates configured mode and surfaces failure logs', async t => {
  const { engine, root } = await fixture(t);
  const commands = new Map();
  const errors = [];
  const actions = [];
  const warnings = [];
  const titles = [];
  const progress = [];
  const runs = [];
  const logs = [];
  const subscriptions = [];
  const disposable = { dispose() {} };
  const config = {};
  let approved;
  let shown = false;
  const vscode = {
    ProgressLocation: { Notification: 15 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
      getConfiguration: () => ({ get: (name, fallback) => config[name] ?? fallback }),
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable
    },
    commands: {
      registerCommand: (id, command) => commands.set(id, command),
      executeCommand: (...args) => actions.push(args)
    },
    window: {
      showErrorMessage(message, action) { errors.push(message); return action; },
      showWarningMessage(message, options, action) { warnings.push({ message, options, action }); return approved; },
      withProgress(options, task) {
        titles.push(options.title);
        assert.equal(options.cancellable, true);
        return task({ report: update => progress.push(update.message) }, { onCancellationRequested: () => disposable });
      },
      createOutputChannel(name) {
        assert.equal(name, 'Architecture Assessment: CodeBoarding');
        return { appendLine: line => logs.push(line), show: () => { shown = true; }, dispose() {} };
      }
    }
  };
  const load = Module._load;
  Module._load = function (id, parent, isMain) {
    if (id === 'vscode') return vscode;
    if (id === './cb-engine.cjs') return { validateEngine, runCodeBoarding: async (directory, options) => {
      runs.push([directory, options.engine, options.llm]);
      options.onProgress('Engine progress');
      if (options.llm === 'configured') throw Object.assign(new Error('Engine failed'), { logLines: ['last line'] });
    } };
    return load.call(this, id, parent, isMain);
  };
  try {
    require('../src/extension.cjs').activate({ subscriptions });
  } finally {
    Module._load = load;
  }

  const analyze = commands.get('architectureAssessment.analyzeCodeBoarding');
  await analyze();
  assert.match(errors.at(-1), /Set architectureAssessment\.codeboardingEngine/);
  assert.deepEqual(actions, [['workbench.action.openSettings', 'architectureAssessment.codeboardingEngine']]);
  assert.equal(runs.length, 0);

  config.codeboardingEngine = engine;
  await analyze();
  assert.deepEqual(runs, [[root, engine, 'none']]);
  assert.match(titles.at(-1), /without AI/);
  assert.equal(warnings.length, 0);
  assert.deepEqual(progress, ['Engine progress']);

  config.codeboardingLlm = 'configured';
  await analyze();
  assert.equal(runs.length, 1);
  assert.equal(warnings[0].options.modal, true);
  assert.match(warnings[0].options.detail, /Code excerpts.*~\/\.codeboarding\/config\.toml/);
  approved = warnings[0].action;
  await analyze();
  assert.deepEqual(runs.at(-1), [root, engine, 'configured']);
  assert.equal(errors.at(-1), 'Engine failed');
  assert.equal(logs.at(-1), 'last line');
  assert.equal(shown, true);
});
