'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { toolDirectories } = require('../src/engine-select.cjs');
const { findUv, progressMessage, runCodeBoarding, validateEngine } = require('../src/cb-engine.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');
const { MODEL_PATH } = require('../src/system-model.cjs');

const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv';

test('engine progress strips only the structured logging prefix', () => {
  assert.equal(progressMessage('2026-11-27 22:54:00 INFO [infra.install:698] Language servers needed: python, typescript'),
    'Language servers needed: python, typescript');
  assert.equal(progressMessage('2026-11-27 22:54:00,123 WARNING [repo:12] Scanning <staging>'), 'Scanning <staging>');
  assert.equal(progressMessage('Analyzing the merge base…'), 'Analyzing the merge base…');
});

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
  return { base, engine, root, uv, env: { PATH: bin, HOME: base, DO_NOT_TRACK: '0', CODEBOARDING_TELEMETRY: 'true',
    OPENAI_API_KEY: 'inherited', OPENAI_BASE_URL: 'inherited', ANTHROPIC_BASE_URL: 'inherited',
    CODEBOARDING_CONFIG_PATH: 'inherited', UV_ENV_FILE: 'inherited', EXAMPLE: 'inherited' } };
}

function childFixture() {
  const child = new EventEmitter();
  Object.assign(child, { pid: 1234, stdout: new PassThrough(), stderr: new PassThrough() });
  return child;
}

function helpResponse(args, help = '--no-llm --safe-static') {
  if (args.at(-1) !== '--help') return;
  const child = childFixture();
  queueMicrotask(() => {
    child.stdout.write(help + '\n');
    child.emit('close', 0);
  });
  return child;
}

test('validates engine flags before launching analysis', async t => {
  const { engine, root, env } = await fixture(t);
  await assert.rejects(runCodeBoarding(root, { engine, env,
    spawnProcess(_executable, args) {
      return helpResponse(args, '--no-llm') ?? assert.fail('an incompatible engine ran analysis');
    }
  }), { code: 'ENGINE_COMPATIBILITY', message: /research-nollm/ });
});

test('rejects repository-controlled HOME and symlinked publication destinations', async t => {
  const { base, root, engine, env } = await fixture(t);
  const alias = path.join(base, 'home alias');
  await fs.symlink(root, alias);
  const spawnProcess = () => assert.fail('uv started despite an unsafe location');
  await assert.rejects(runCodeBoarding(root, { engine, env: { ...env, HOME: alias }, spawnProcess }),
    { code: 'ENGINE_OUTPUT', message: /home directory.*outside/ });

  const output = path.join(base, 'output');
  await fs.mkdir(output);
  const linkedOutput = path.join(root, '.codeboarding');
  await fs.symlink(output, linkedOutput);
  await assert.rejects(runCodeBoarding(root, { engine, env, spawnProcess }), { code: 'ENGINE_OUTPUT', message: /symlinks/ });
  assert.deepEqual(await fs.readdir(output), []);
});

test('keeps the previous published file on invalid results, errors and cancellation', async t => {
  const { engine, root, env } = await fixture(t);
  const destination = path.join(root, '.codeboarding');
  const file = path.join(destination, 'analysis.json');
  await fs.mkdir(destination);
  await fs.writeFile(file, 'previous');
  for (const issue of ['invalid', 'engine exit', 'cancel']) {
    const controller = new AbortController();
    let stage;
    let childForCancellation;
    await assert.rejects(runCodeBoarding(root, { engine, env, signal: controller.signal,
      spawnProcess(_executable, args) {
        const help = helpResponse(args);
        if (help) return help;
        stage = args[args.indexOf('--output-dir') + 1];
        assert.notEqual(stage, destination);
        const child = childFixture();
        childForCancellation = child;
        fs.writeFile(path.join(stage, 'analysis.json'), issue === 'invalid' ? '{}' : JSON.stringify(analysis)).then(() => {
          if (issue === 'cancel') controller.abort();
          else child.emit('close', issue === 'invalid' ? 0 : 1);
        });
        return child;
      },
      killProcess() {
        childForCancellation.emit('close', null);
      }
    }));
    assert.equal(await fs.readFile(file, 'utf8'), 'previous');
    if (stage) await assert.rejects(fs.stat(stage), { code: 'ENOENT' });
  }
});

test('engine command uses argument arrays, output override and telemetry opt-outs in both modes', async t => {
  const { base, engine, root, uv, env } = await fixture(t);
  for (const llm of ['none', 'configured']) {
    const outputDir = llm === 'configured' ? path.join(base, 'scratch output') : undefined;
    const expectedOutput = outputDir ?? path.join(root, '.codeboarding');
    let staging;
    const result = await runCodeBoarding(root, { engine, llm, outputDir, env,
      spawnProcess(executable, args, options) {
        assert.equal(executable, uv);
        const help = helpResponse(args);
        if (help) return help;
        staging = options.cwd;
        const output = path.join(staging, 'output');
        const expected = ['run', '--project', engine, '--no-sync', '--no-env-file', 'codeboarding', 'full',
          '--local', root, '--output-dir', output, '--safe-static'];
        if (llm === 'none') expected.push('--no-llm');
        assert.deepEqual(args, expected);
        assert.equal(options.shell, false);
        assert.ok(!staging.startsWith(root + path.sep));
        assert.deepEqual(options.env, { PATH: env.PATH, HOME: base, LANG: 'C.UTF-8', TMPDIR: staging,
          UV_CACHE_DIR: path.join(staging, 'uv-cache'), UV_PYTHON_DOWNLOADS: 'never',
          DO_NOT_TRACK: '1', CODEBOARDING_TELEMETRY: 'false',
          ...(llm === 'configured' ? { CODEBOARDING_CONFIG_PATH: path.join(base, '.codeboarding/config.toml') } : {}) });
        const child = childFixture();
        fs.stat(staging).then(stat => assert.equal(stat.mode & 0o777, 0o700))
          .then(() => fs.writeFile(path.join(output, 'analysis.json'), JSON.stringify(analysis)))
          .then(() => child.emit('close', 0));
        return child;
      }
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputDir, expectedOutput);
    assert.ok(result.durationMs >= 0);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(expectedOutput, 'analysis.json'), 'utf8')), analysis);
    await assert.rejects(fs.stat(staging), { code: 'ENOENT' });
  }
  assert.equal(env.DO_NOT_TRACK, '0');
});

test('safe analysis uses installed tools and refuses a binary-directory override', async t => {
  const { engine, root, env } = await fixture(t);
  const binaryLocation = path.join(root, 'existing binaries');
  await assert.rejects(runCodeBoarding(root, { engine, env, binaryLocation,
    spawnProcess: () => assert.fail('uv started despite the unsafe tool override')
  }), /uses the engine’s installed tools/);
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
  const everywhere = [...new Set([...candidates, homebrew, ...toolDirectories().map(dir => path.resolve(dir, uvName))])];
  await assert.rejects(findUv(searchPath, exists()), { code: 'ENGINE_UV', message: /Install uv/ });
  assert.deepEqual(checked, everywhere, 'common user directories are searched after PATH and Homebrew');
});

test('engine validation requires the CodeBoarding project name in a regular pyproject.toml', async t => {
  const { base, engine, root } = await fixture(t);
  const manifest = path.join(engine, 'pyproject.toml');
  const invalid = { code: 'ENGINE_PATH', message: /architectureAssessment\.codeboardingEngine to the engine checkout/ };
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
        const help = helpResponse(_args);
        if (help) return help;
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
    spawnProcess(_executable, args, { cwd }) {
      const help = helpResponse(args);
      if (help) return help;
      queueMicrotask(() => {
        child.stdout.write(stdout.join('\n') + '\n');
        const home = os.homedir();
        child.stderr.write(home.slice(0, 5));
        child.stderr.write(home.slice(5) + '/foo\r\n' + cwd + '/src\nNo LLM provider selected');
        child.emit('close', 1);
      });
      return child;
    }
  }), { code: 'ENGINE_PROVIDER', exitCode: 1, message: /provider and API key/,
    logLines: [...stdout.slice(-17), '~/foo', '<staging>/src', 'No LLM provider selected'] });
  assert.deepEqual(progress, ['~/foo', '<staging>/src', 'No LLM provider selected']);
});

test('the analyze command builds a missing runtime model, preserves existing bytes and reports completion and failures', async t => {
  const { engine, root } = await fixture(t);
  const commands = new Map();
  const errors = [];
  const actions = [];
  const warnings = [];
  const notices = [];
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
      showInformationMessage(message, action) { notices.push([message, action]); },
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
    if (id === './cb-engine.cjs') return { progressMessage, validateEngine, setEngineResolver() {}, runCodeBoarding: async (directory, options) => {
      runs.push([directory, options.engine, options.llm]);
      options.onProgress('2026-11-27 22:54:00 INFO [infra.install:698] Engine progress');
      if (options.llm === 'configured') throw Object.assign(new Error('Engine failed'), { logLines: ['last line'] });
    } };
    return load.call(this, id, parent, isMain);
  };
  try {
    require('../src/extension.cjs').activate({ subscriptions, globalStorageUri: { fsPath: path.join(root, '..', 'engine-storage') } });
  } finally {
    Module._load = load;
  }

  const analyze = commands.get('architectureAssessment.analyzeCodeBoarding');
  await analyze();
  // No engine anywhere: the first-use setup prompt appears (declined here), and nothing runs or fails loudly.
  assert.match(notices.at(-1)[0], /^Set up the analysis engine\?/);
  assert.equal(errors.length, 0);
  assert.equal(runs.length, 0);
  notices.length = 0; // The prompt is not part of the completion notices counted below.

  config.codeboardingEngine = engine;
  await fs.mkdir(path.join(root, 'web'));
  await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"react":"1"}}');
  await fs.writeFile(path.join(root, 'web/View.tsx'), 'fetch("/api/status");\nexport const View = () => <main />;');
  await fs.mkdir(path.join(root, 'pages/api'), { recursive: true });
  await fs.writeFile(path.join(root, 'pages/api/status.ts'), 'export default function handler() {}');
  await fs.writeFile(path.join(root, 'compose.yaml'), 'services:\n  project:\n    build: .\n');
  await analyze();
  assert.deepEqual(runs, [[root, engine, 'none']]);
  assert.match(titles.at(-1), /without AI/);
  assert.equal(warnings.length, 0);
  assert.deepEqual(progress, ['Engine progress', 'Building the running-system layer']);
  assert.deepEqual(notices, [['CodeBoarding analysis complete.', 'Open map']]);
  const modelPath = path.join(root, MODEL_PATH);
  const built = JSON.parse(await fs.readFile(modelPath, 'utf8'));
  assert.equal(built.meta.runtimeDetected, true);
  assert.ok(built.nodes.some(node => node.level === 0 && node.kind === 'app'));

  const existing = 'preserve this existing model file';
  await fs.writeFile(modelPath, existing);
  await analyze();
  assert.equal(await fs.readFile(modelPath, 'utf8'), existing);

  await fs.rm(path.dirname(modelPath), { recursive: true });
  await fs.writeFile(path.dirname(modelPath), 'blocks the model cache directory');
  await analyze();
  assert.match(logs.at(-1), /Could not build the running-system layer/);
  assert.equal(notices.length, 3);
  assert.equal(errors.length, 0);
  config.codeboardingLlm = 'configured';
  await analyze();
  assert.equal(runs.length, 3);
  assert.equal(warnings[0].options.modal, true);
  assert.match(warnings[0].options.detail, /Code excerpts.*~\/\.codeboarding\/config\.toml/);
  approved = warnings[0].action;
  await analyze();
  assert.deepEqual(runs.at(-1), [root, engine, 'configured']);
  assert.equal(errors.at(-1), 'Engine failed');
  assert.equal(logs.at(-1), 'last line');
  assert.equal(shown, true);
});

test('the trusted current workspace can run without safe static mode; it stays on by default', async t => {
  const { engine, root, env } = await fixture(t);
  for (const safeStatic of [undefined, false]) {
    let analysisArgs;
    await runCodeBoarding(root, { engine, env, ...(safeStatic === undefined ? {} : { safeStatic }),
      spawnProcess(executable, args, options) {
        const help = helpResponse(args);
        if (help) return help;
        analysisArgs = args;
        const child = childFixture();
        fs.writeFile(path.join(options.cwd, 'output', 'analysis.json'), JSON.stringify(analysis))
          .then(() => child.emit('close', 0));
        return child;
      }
    });
    assert.equal(analysisArgs.includes('--safe-static'), safeStatic === undefined);
    assert.ok(analysisArgs.includes('--no-llm'));
  }
});
