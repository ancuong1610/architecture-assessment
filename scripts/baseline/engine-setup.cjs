'use strict';

// One-time, user-approved setup of the CodeBoarding analysis engine inside VS Code's global storage.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { validateEngine } = require('./cb-engine.cjs');
const { findTool, toolDirectories } = require('../../src/engine-select.cjs');

const ENGINE_REPOSITORY = 'https://github.com/ancuong1610/CodeBoarding.git';
const ENGINE_BRANCH = 'research-nollm';
const ENGINE_COMMIT = '2fbae6b7659e5fa4520d834554e12b28d0616a56';
const SETUP_PROMPT = 'Set up the analysis engine? This happens once and takes about 2–4 minutes. It downloads the CodeBoarding engine ' +
  `(github.com/ancuong1610/CodeBoarding, commit ${ENGINE_COMMIT.slice(0, 7)}) and its Python packages with uv. ` +
  'Nothing from your repository is sent anywhere.';
const GIT_MISSING = 'Git is required. Install it (macOS: run `xcode-select --install`; Windows: git-scm.com), then click Retry.';
const UV_PROMPT = 'The engine needs uv (the Python package manager). Open a terminal with the official install command?';
const UV_UNIX = 'curl -LsSf https://astral.sh/uv/install.sh | sh';
const UV_WINDOWS = 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"';

let inflight;

function failure(code, message, details) {
  return Object.assign(new Error(message), { code }, details);
}

const managedEngineDirectory = context => path.join(context.globalStorageUri.fsPath, 'codeboarding-engine');
const venvPython = (engine, platform = process.platform) => platform === 'win32'
  ? path.join(engine, '.venv', 'Scripts', 'python.exe') : path.join(engine, '.venv', 'bin', 'python');

function toolEnvironment() {
  const extra = toolDirectories();
  const current = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return { ...process.env, PATH: [...new Set([...current, ...extra])].join(path.delimiter), GIT_TERMINAL_PROMPT: '0' };
}

// Runs one command without a shell. Resolves { stdout }; rejects with the last output lines on failure.
function defaultRun(command, args, { cwd, signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure('ENGINE_CANCELLED', 'Engine setup was cancelled.'));
    const child = spawn(command, args, { cwd, env: toolEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stdout = '';
    const tail = [];
    const feed = capture => chunk => {
      const text = chunk.toString();
      if (capture && stdout.length < 65536) stdout += text;
      for (const line of text.split(/\r?\n|\r/).filter(Boolean)) {
        tail.push(line);
        if (tail.length > 20) tail.shift();
        onLine?.(line);
      }
    };
    child.stdout.on('data', feed(true));
    child.stderr.on('data', feed(false));
    child.once('error', error => reject(signal?.aborted ? failure('ENGINE_CANCELLED', 'Engine setup was cancelled.') : error));
    child.once('close', code => code === 0 ? resolve({ stdout })
      : reject(failure('ENGINE_COMMAND', `${path.basename(command)} ${args[0] ?? ''} failed (exit ${code}). ${tail.slice(-3).join(' ')}`.trim())));
  });
}

async function exists(file, fsApi) {
  return fsApi.stat(file).then(() => true, () => false);
}

async function managedIsValid(dir, { validate, run, find, signal, fsApi }) {
  try {
    if (!await exists(dir, fsApi)) return false;
    await validate(dir);
    if (!await exists(path.join(dir, '.venv'), fsApi)) return false;
    const git = await find('git');
    if (!git) return true; // Without git the pin cannot be checked, and nothing else can be repaired either.
    const { stdout } = await run(git, ['-C', dir, 'rev-parse', '--verify', 'HEAD'], { signal });
    return stdout.trim() === ENGINE_COMMIT;
  } catch {
    return false;
  }
}

async function setEngineSetting(vscode, value) {
  await vscode.workspace.getConfiguration('architectureAssessment').update('codeboardingEngine', value, vscode.ConfigurationTarget.Global);
}

async function requireGit(vscode, find) {
  for (;;) {
    const git = await find('git');
    if (git) return git;
    if (await vscode.window.showErrorMessage(GIT_MISSING, 'Retry') !== 'Retry') throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.');
  }
}

async function requireUv(vscode, find) {
  for (;;) {
    const uv = await find('uv');
    if (uv) return uv;
    if (await vscode.window.showInformationMessage(UV_PROMPT, { modal: true }, 'Open terminal') !== 'Open terminal') {
      throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.');
    }
    const terminal = vscode.window.createTerminal({ name: 'Install uv' });
    terminal.show();
    // The user presses Enter. The installer is never run for them.
    terminal.sendText(process.platform === 'win32' ? UV_WINDOWS : UV_UNIX, false);
    if (await vscode.window.showInformationMessage('Press Enter in the terminal to install uv, then click Retry.', 'Retry') !== 'Retry') {
      throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.');
    }
  }
}

async function install(vscode, context, { dir, git, uv, channel, signal, run, validate, fsApi }) {
  const temp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  const old = `${dir}.old-${process.pid}-${Date.now()}`;
  const onLine = line => channel().appendLine(line);
  const cancelled = () => { if (signal.aborted) throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.'); };
  await fsApi.mkdir(path.dirname(dir), { recursive: true });
  try {
    channel().appendLine(`Cloning ${ENGINE_REPOSITORY} (${ENGINE_BRANCH})`);
    await run(git, ['clone', '--branch', ENGINE_BRANCH, '--single-branch', ENGINE_REPOSITORY, temp], { signal, onLine });
    await run(git, ['-C', temp, 'checkout', '--detach', ENGINE_COMMIT], { signal, onLine });
    cancelled();
  } catch (error) {
    await fsApi.rm(temp, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  // Move the checkout into place before uv builds its environment: a virtual environment records absolute paths,
  // so it must be created where it will live. Any earlier install is kept aside until the new one works.
  const hadOld = await exists(dir, fsApi);
  if (hadOld) await fsApi.rename(dir, old);
  try {
    await fsApi.rename(temp, dir);
    channel().appendLine('Installing Python packages with uv');
    await run(uv, ['sync', '--python', '3.12'], { cwd: dir, signal, onLine });
    await validate(dir);
    cancelled();
  } catch (error) {
    await fsApi.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fsApi.rm(temp, { recursive: true, force: true }).catch(() => {});
    if (hadOld) await fsApi.rename(old, dir).catch(() => {});
    throw error;
  }
  if (hadOld) await fsApi.rm(old, { recursive: true, force: true }).catch(() => {});
  await setEngineSetting(vscode, dir);
}

async function useExistingCheckout(vscode, validate) {
  const [picked] = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: 'Use this checkout', title: 'Select the CodeBoarding engine checkout' }) ?? [];
  if (!picked) throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.');
  let checkout;
  try {
    checkout = await validate(picked.fsPath);
  } catch {
    throw failure('ENGINE_PATH', 'That folder is not a CodeBoarding engine checkout (pyproject.toml with project name "codeboarding").');
  }
  await setEngineSetting(vscode, checkout);
  return checkout;
}

async function setUp(vscode, context, options) {
  const { output, signal: outer, run = defaultRun, find = findTool, validate = validateEngine, fsApi = fs } = options;
  const channel = typeof output === 'function' ? output : () => output;
  const config = vscode.workspace.getConfiguration('architectureAssessment');
  const configured = config.get('codeboardingEngine', '');
  if (configured) {
    try {
      return await validate(configured);
    } catch { /* The configured path is stale. Fall through to the managed install. */ }
  }
  const dir = managedEngineDirectory(context);
  if (await managedIsValid(dir, { validate, run, find, signal: outer, fsApi })) {
    await setEngineSetting(vscode, dir);
    return dir;
  }
  const choice = await vscode.window.showInformationMessage(SETUP_PROMPT, { modal: true }, 'Set up', 'Use an existing checkout…');
  if (choice === 'Use an existing checkout…') return useExistingCheckout(vscode, validate);
  if (choice !== 'Set up') throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.');
  const git = await requireGit(vscode, find);
  const uv = await requireUv(vscode, find);
  const controller = new AbortController();
  outer?.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title: 'Setting up the analysis engine', cancellable: true
    }, async (progress, token) => {
      const registration = token?.onCancellationRequested?.(() => controller.abort());
      try {
        if (token?.isCancellationRequested) controller.abort();
        progress.report({ message: 'Downloading and installing. This takes a few minutes.' });
        await install(vscode, context, { dir, git, uv, channel, signal: controller.signal, run, validate, fsApi });
      } finally {
        registration?.dispose?.();
      }
    });
  } catch (error) {
    if (controller.signal.aborted || error.code === 'ENGINE_CANCELLED') throw failure('ENGINE_CANCELLED', 'Engine setup was cancelled.');
    channel().appendLine(`Engine setup failed: ${error.message}`);
    if (await vscode.window.showErrorMessage(`Engine setup failed. ${error.message}`, 'Show log') === 'Show log') channel().show(true);
    throw failure('ENGINE_SETUP', `Engine setup failed. ${error.message}`, { reported: true });
  }
  return dir;
}

// Returns a valid engine checkout, setting it up after approval when needed. Throws ENGINE_CANCELLED when the user declines.
function ensureEngine(vscode, context, options = {}) {
  inflight ??= setUp(vscode, context, options).finally(() => { inflight = undefined; });
  return inflight;
}

async function resetEngine(vscode, context, { fsApi = fs } = {}) {
  const dir = managedEngineDirectory(context);
  if (await vscode.window.showWarningMessage('Remove the analysis engine installed by Alpha Architecture? It can be set up again later.',
    { modal: true }, 'Remove') !== 'Remove') return false;
  await fsApi.rm(dir, { recursive: true, force: true });
  const config = vscode.workspace.getConfiguration('architectureAssessment');
  if (path.resolve(config.get('codeboardingEngine', '') || '.') === path.resolve(dir)) await setEngineSetting(vscode, '');
  return true;
}

module.exports = { ENGINE_COMMIT, ensureEngine, managedEngineDirectory, resetEngine, venvPython };
