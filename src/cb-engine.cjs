'use strict';

const { execFile, spawn } = require('node:child_process');
const { constants: { X_OK } } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { parseIntentToml } = require('./intent-text.cjs');

const TIMEOUT_MS = 60 * 60 * 1000;
const HOMEBREW_UV = '/opt/homebrew/bin/uv';
const MAX_LINE_LENGTH = 8192;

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
  throw failure('ENGINE_PATH', 'Set architectureAssessment.codeboardingEngine to the engine checkout.');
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
  for (const file of new Set([...candidates, HOMEBREW_UV])) {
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

function runProcess(uv, args, { root, env, outputDir, signal, onProgress, timeoutMs, spawnProcess, killProcess }) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const logLines = [];
    const home = os.homedir();
    let providerProblem = false;
    let child;
    let launchError;
    let stopped;
    let stopDeadline;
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
      const redacted = home ? line.replaceAll(home, '~') : line;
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
      stopDeadline = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, 1000);
      stopTree(child, killProcess);
    }
    const abort = () => stop('ENGINE_CANCELLED', 'CodeBoarding analysis was cancelled.');
    const timer = setTimeout(() => stop('ENGINE_TIMEOUT', 'CodeBoarding analysis exceeded its time limit.'), timeoutMs);

    function finish(exitCode) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stopDeadline);
      signal?.removeEventListener('abort', abort);
      flushStdout();
      flushStderr();
      const result = { outputDir, exitCode, durationMs: performance.now() - start, logLines };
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

async function runCodeBoarding(root, { engine, llm = 'none', outputDir = path.join(root, '.codeboarding'),
  env = process.env, signal, onProgress, binaryLocation, timeoutMs = TIMEOUT_MS, spawnProcess = spawn, killProcess = process.kill } = {}) {
  if (llm !== 'none' && llm !== 'configured') throw new TypeError('Invalid CodeBoarding LLM mode.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMEOUT_MS) {
    throw new RangeError('The CodeBoarding timeout must be between 1 millisecond and 60 minutes.');
  }
  const checkout = await validateEngine(engine);
  const uv = await findUv(env.PATH ?? '');
  if (signal?.aborted) throw failure('ENGINE_CANCELLED', 'CodeBoarding analysis was cancelled.');
  root = path.resolve(root);
  outputDir = path.resolve(outputDir);
  const args = ['run', '--directory', checkout, 'codeboarding', 'full', '--local', root, '--output-dir', outputDir];
  if (llm === 'none') args.push('--no-llm');
  if (binaryLocation !== undefined) {
    if (typeof binaryLocation !== 'string' || !binaryLocation.trim()) throw new TypeError('Invalid CodeBoarding binary location.');
    args.push('--binary-location', path.resolve(binaryLocation));
  }
  return runProcess(uv, args, { root, env: { ...env, DO_NOT_TRACK: '1', CODEBOARDING_TELEMETRY: 'false' },
    outputDir, signal, onProgress, timeoutMs, spawnProcess, killProcess });
}

module.exports = { findUv, runCodeBoarding, validateEngine };
