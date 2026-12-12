'use strict';

const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { constants: { X_OK } } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { promisify } = require('node:util');
const { parseAnalysis, readAnalysisText } = require('../../src/cb-analysis.cjs');
const { parseIntentToml } = require('../../src/intent-text.cjs');
const { toolDirectories } = require('../../src/engine-select.cjs');

const TIMEOUT_MS = 60 * 60 * 1000;
const HOMEBREW_UV = '/opt/homebrew/bin/uv';
const MAX_LINE_LENGTH = 8192;
const exec = promisify(execFile);
const FLAGS = ['--no-llm', '--safe-static'];

function failure(code, message, details) {
  return Object.assign(new Error(message), { code }, details);
}

async function validateEngine(engine) {
  if (typeof engine === 'string' && engine.trim()) {
    try {
      const checkout = await fs.realpath(engine);
      const manifest = path.join(checkout, 'pyproject.toml');
      const stat = await fs.lstat(manifest);
      if (stat.isFile() && stat.size <= 1024 * 1024) {
        const project = parseIntentToml(await fs.readFile(manifest, 'utf8')).entries.get('project');
        if (project?.entries?.get('name')?.text === 'codeboarding') return checkout;
      }
    } catch { /* Missing, inaccessible or invalid engine manifest. */ }
  }
  throw failure('ENGINE_PATH', 'Set architectureAssessment.codeboardingEngine to the engine checkout, or run "Alpha Architecture: Set Up Analysis Engine".');
}

// Lets the extension set the engine up on first use. Without a resolver a missing engine is a plain ENGINE_PATH error.
let engineResolver;
function setEngineResolver(resolver) {
  engineResolver = resolver;
}

async function resolveEngine(engine, { signal } = {}) {
  try {
    return await validateEngine(engine);
  } catch (error) {
    if (error.code !== 'ENGINE_PATH' || !engineResolver) throw error;
    return validateEngine(await engineResolver({ signal }));
  }
}

async function engineRevision(engine, { signal } = {}) {
  const checkout = await resolveEngine(engine, { signal });
  const { stdout } = await exec('git', ['-C', checkout, 'rev-parse', '--verify', 'HEAD'],
    { signal, timeout: 10000, maxBuffer: 4096, env: { PATH: process.env.PATH } });
  return stdout.trim();
}

const isWithin = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

function scrubStaging(message, ...staging) {
  const home = os.homedir();
  for (const directory of new Set([...staging, os.tmpdir()])) {
    if (!directory || directory === path.parse(directory).root) continue;
    const paths = [directory, directory.replace(/^\/private(?=\/)/, '')];
    for (const prefix of new Set(paths)) message = message.replaceAll(prefix, '<staging>');
  }
  return home ? message.replaceAll(home, '~') : message;
}

function progressMessage(line) {
  return line.replace(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[,.]\d+)?\s+[A-Z]+\s+\[[^\]\r\n]+:\d+\]\s*/, '');
}

function runEnvironment(env, llm, stage, searchPath, home) {
  return { PATH: searchPath, HOME: home, LANG: env.LANG || 'C.UTF-8', TMPDIR: stage,
    UV_CACHE_DIR: path.join(stage, 'uv-cache'), UV_PYTHON_DOWNLOADS: 'never',
    DO_NOT_TRACK: '1', CODEBOARDING_TELEMETRY: 'false',
    ...(llm === 'configured' ? { CODEBOARDING_CONFIG_PATH: path.join(home, '.codeboarding', 'config.toml') } : {}) };
}

async function isExecutable(file) {
  try {
    await fs.access(file, X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function findUv(searchPath = process.env.PATH ?? '', executable = isExecutable) {
  const name = process.platform === 'win32' ? 'uv.exe' : 'uv';
  const candidates = searchPath.split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, name));
  const fallbacks = toolDirectories().map(dir => path.resolve(dir, name));
  for (const file of new Set([...candidates, HOMEBREW_UV, ...fallbacks])) {
    if (await executable(file)) return file;
  }
  throw failure('ENGINE_UV', 'Install uv to run the CodeBoarding engine.');
}

function stopTree(child, killProcess) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
      if (error) child.kill('SIGKILL');
    });
    return;
  }
  try { killProcess(-child.pid, 'SIGKILL'); } catch { /* The process group may have already exited. */ }
}

function collectLines(stream, onLine) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    const lines = chunk.split(/[\r\n]/);
    if (lines.length === 1) {
      pending = (pending + chunk).slice(-MAX_LINE_LENGTH);
      return;
    }
    onLine((pending + lines[0]).slice(-MAX_LINE_LENGTH));
    for (const line of lines.slice(1, -1)) onLine(line.slice(-MAX_LINE_LENGTH));
    pending = lines.at(-1).slice(-MAX_LINE_LENGTH);
  });
  return () => onLine(pending);
}

function runProcess(uv, args, { root, env, outputDir, signal, onProgress, timeoutMs, spawnProcess, killProcess, staging, probe }) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const logLines = [];
    const flags = new Set();
    let providerProblem = false;
    let child;
    let launchError;
    let stopped;
    let settled = false;
    try {
      child = spawnProcess(uv, args, { cwd: root, env, shell: false, detached: process.platform !== 'win32',
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      reject(failure('ENGINE_START', 'Could not start uv. Check the uv installation.',
        { exitCode: null, durationMs: performance.now() - start, logLines }));
      return;
    }

    function record(line, stderr) {
      if (!line.trim()) return;
      providerProblem ||= /LLM provider not configured|No LLM provider selected|Multiple LLM providers selected|requires [A-Z_]+(?:KEY|TOKEN)|Check your LLM provider API key/i.test(line);
      if (probe && !stderr) {
        for (const flag of FLAGS) {
          if (new RegExp(`(?:^|[\\s,])${flag}(?=[\\s,=]|$)`).test(line)) flags.add(flag);
        }
      }
      const redacted = scrubStaging(line, ...staging);
      logLines.push(redacted);
      if (logLines.length > 20) logLines.shift();
      if (stderr) {
        try { onProgress?.(redacted); } catch { /* A progress callback must not interrupt the process. */ }
      }
    }
    const flushStdout = collectLines(child.stdout, line => record(line, false));
    const flushStderr = collectLines(child.stderr, line => record(line, true));
    function stop(code, message) {
      if (stopped) return;
      stopped = { code, message };
      stopTree(child, killProcess);
    }
    const abort = () => stop('ENGINE_CANCELLED', 'CodeBoarding analysis was cancelled.');
    const timer = setTimeout(() => stop('ENGINE_TIMEOUT', 'CodeBoarding analysis exceeded its time limit.'), timeoutMs);

    function finish(exitCode) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      flushStdout();
      flushStderr();
      const result = { outputDir, exitCode, durationMs: performance.now() - start, logLines, ...(probe ? { flags } : {}) };
      if (stopped) reject(failure(stopped.code, stopped.message, result));
      else if (launchError) reject(failure('ENGINE_START', 'Could not start uv. Check the uv installation.', result));
      else if (exitCode === 0) resolve(result);
      else if (providerProblem) reject(failure('ENGINE_PROVIDER',
        'Check the CodeBoarding LLM provider and API key in ~/.codeboarding/config.toml.', result));
      else reject(failure('ENGINE_EXIT', exitCode === null ? 'CodeBoarding analysis stopped unexpectedly.' :
        `CodeBoarding analysis exited with code ${exitCode}.`, result));
    }
    child.on('error', () => { launchError = true; });
    child.once('close', finish);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function checkedDestination(outputDir, create = false) {
  const parent = path.dirname(outputDir);
  if (await fs.realpath(parent) !== parent) {
    throw failure('ENGINE_OUTPUT', 'CodeBoarding output must be a regular directory without symlinks.');
  }
  if (create) {
    await fs.mkdir(outputDir, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const directory = await fs.lstat(outputDir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const target = path.join(outputDir, 'analysis.json');
  if (!directory) return { target };
  if (!directory.isDirectory() || await fs.realpath(outputDir) !== outputDir) {
    throw failure('ENGINE_OUTPUT', 'CodeBoarding output must be a regular directory without symlinks.');
  }
  const existing = await fs.lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && !existing.isFile()) {
    throw failure('ENGINE_OUTPUT', 'CodeBoarding analysis.json must be a regular file without symlinks.');
  }
  return { directory, target };
}

function checkCancelled(signal) {
  if (signal?.aborted) throw failure('ENGINE_CANCELLED', 'CodeBoarding analysis was cancelled.');
}

async function publishAnalysis(outputDir, content, signal) {
  checkCancelled(signal);
  const { target, directory } = await checkedDestination(outputDir, true);
  const pending = path.join(outputDir, `.analysis-${randomUUID()}.tmp`);
  let written = false;
  try {
    const handle = await fs.open(pending, 'wx', 0o600);
    written = true;
    try {
      await handle.writeFile(content, { signal });
    } finally {
      await handle.close();
    }
    const current = (await checkedDestination(outputDir)).directory;
    if (!current || current.ino !== directory.ino || current.dev !== directory.dev) {
      throw failure('ENGINE_OUTPUT', 'CodeBoarding output directory changed while preparing analysis.json.');
    }
    checkCancelled(signal);
    await fs.rename(pending, target);
    written = false;
  } finally {
    if (written) await fs.rm(pending, { force: true });
  }
}

async function runCodeBoarding(root, { engine, llm = 'none', outputDir = path.join(root, '.codeboarding'),
  env = process.env, signal, onProgress, binaryLocation, timeoutMs = TIMEOUT_MS, spawnProcess = spawn, killProcess = process.kill,
  safeStatic = true } = {}) {
  if (llm !== 'none' && llm !== 'configured') throw new TypeError('Invalid CodeBoarding LLM mode.');
  if (binaryLocation !== undefined) {
    throw failure('ENGINE_PATH', 'Safe CodeBoarding analysis uses the engine’s installed tools. Run codeboarding-setup in the engine checkout.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMEOUT_MS) {
    throw new RangeError('The CodeBoarding timeout must be between 1 millisecond and 60 minutes.');
  }
  checkCancelled(signal);
  const requestedRoot = path.resolve(root);
  root = await fs.realpath(root);
  outputDir = isWithin(requestedRoot, path.resolve(outputDir))
    ? path.join(root, path.relative(requestedRoot, path.resolve(outputDir))) : path.resolve(outputDir);
  const checkout = await resolveEngine(engine, { signal });
  if (isWithin(root, checkout)) throw failure('ENGINE_PATH', 'Set the CodeBoarding engine checkout outside the analyzed workspace.');
  const home = await fs.realpath(env.HOME || os.homedir()).catch(() => null);
  if (!home || isWithin(root, home)) {
    throw failure('ENGINE_OUTPUT', 'CodeBoarding needs a home directory outside the analyzed workspace.');
  }
  const pathEntries = (env.PATH ?? '').split(path.delimiter).filter(directory => path.isAbsolute(directory));
  const resolved = await Promise.all(pathEntries.map(directory => fs.realpath(directory).catch(() => null)));
  const searchPath = [...new Set(resolved.filter(directory => directory && !isWithin(root, directory)))].join(path.delimiter);
  const uv = await findUv(searchPath, async file => await isExecutable(file) && !isWithin(root, await fs.realpath(file)));
  const temp = await fs.realpath(os.tmpdir());
  if (isWithin(root, temp)) throw failure('ENGINE_OUTPUT', 'Set a temporary directory outside the CodeBoarding workspace.');
  await checkedDestination(outputDir);
  checkCancelled(signal);
  const stage = await fs.mkdtemp(path.join(temp, 'assessment-codeboarding-'));
  const staging = [root.includes('architecture-baseline-') ? root : undefined, stage, temp];
  try {
    const processOptions = { root: stage, env: runEnvironment(env, llm, stage, searchPath, home),
      outputDir, signal, onProgress, timeoutMs, spawnProcess, killProcess, staging };
    const command = ['run', '--project', checkout, '--no-sync', '--no-env-file', 'codeboarding', 'full'];
    const help = await runProcess(uv, [...command, '--help'], { ...processOptions, probe: true, onProgress: undefined,
      timeoutMs: Math.min(timeoutMs, 15000) }).catch(error => {
      if (['ENGINE_CANCELLED', 'ENGINE_START'].includes(error.code)) throw error;
      return error;
    });
    if (help.exitCode !== 0 || !FLAGS.every(flag => help.flags?.has(flag))) {
      throw failure('ENGINE_COMPATIBILITY', 'Set architectureAssessment.codeboardingEngine to the research-nollm branch with --safe-static and --no-llm, then run uv sync --python 3.12 in that checkout.', { logLines: help.logLines });
    }
    checkCancelled(signal);
    const stagedOutput = path.join(stage, 'output');
    await fs.mkdir(stagedOutput, { mode: 0o700 });
    // Safe static analysis never launches project-controlled tooling. Historical revisions always use it; the trusted
    // current workspace may opt out to resolve more TypeScript calls with the project's own TypeScript server.
    const args = [...command, '--local', root, '--output-dir', stagedOutput];
    if (safeStatic) args.push('--safe-static');
    if (llm === 'none') args.push('--no-llm');
    checkCancelled(signal);
    const result = await runProcess(uv, args, processOptions);
    await checkedDestination(stagedOutput);
    const content = await readAnalysisText(path.join(stagedOutput, 'analysis.json'));
    parseAnalysis(content);
    await publishAnalysis(outputDir, content, signal);
    return result;
  } catch (error) {
    if (error.code !== 'ENGINE_CANCELLED') checkCancelled(signal);
    error.message = scrubStaging(error.message, ...staging);
    throw error;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

module.exports = { engineRevision, findUv, progressMessage, runCodeBoarding, scrubStaging, setEngineResolver, validateEngine };
