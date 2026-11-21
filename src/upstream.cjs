const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readJson } = require('./snapshot.cjs');

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

// Never forward provider output: even ordinary progress can contain credentials,
// source excerpts, or provider responses. The UI receives only fixed messages.
function progress(callback, message) {
  try { callback?.(message); } catch { /* A view closing must not orphan a child. */ }
}

async function privateDirectory(root) {
  for (const base of [os.tmpdir(), os.homedir()]) {
    const realBase = await fs.realpath(base);
    if (inside(root, realBase)) continue;
    const directory = await fs.mkdtemp(path.join(realBase, 'architecture-codeboarding-'));
    await fs.chmod(directory, 0o700);
    return directory;
  }
  throw failure('UPSTREAM_WORKSPACE', 'Select a project folder that permits temporary analysis outside the workspace.');
}

function execute(executable, args, cwd, signal, timeoutMs, onOutput, env) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure('UPSTREAM_CANCELLED', 'CodeBoarding analysis was cancelled.'));
    const grouped = process.platform !== 'win32';
    let child;
    let diagnostic = '';
    let stopped;
    let escalation;
    let timer;
    let pipeDeadline;
    let settled = false;
    const kill = force => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
        else child.kill(force ? 'SIGKILL' : 'SIGTERM');
      } catch { /* Process may already have exited. */ }
    };
    const stop = reason => {
      if (stopped) return;
      stopped = reason;
      kill(false);
      escalation = setTimeout(() => {
        kill(true);
        closePipes();
        finish(null);
      }, 1000);
    };
    const abort = () => stop('UPSTREAM_CANCELLED');
    try {
      child = spawn(executable, args, {
        cwd, shell: false, detached: grouped, windowsHide: true,
        env: { ...env, CODEBOARDING_TELEMETRY: 'false', DO_NOT_TRACK: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch {
      return reject(failure('UPSTREAM_EXECUTABLE', 'Cannot start CodeBoarding. Check the configured CLI executable.'));
    }
    const collect = bytes => { diagnostic = (diagnostic + bytes.toString('utf8')).slice(-65536); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    let launchError;
    function closePipes() {
      child.stdout.destroy();
      child.stderr.destroy();
    }
    child.on('error', error => { launchError = error.code; });
    child.once('exit', code => {
      if (grouped) kill(true);
      clearTimeout(timer);
      // Give buffered diagnostics time to arrive. A detached child can keep
      // pipes open after the direct CLI exits, outside its process group.
      pipeDeadline = setTimeout(() => {
        closePipes();
        finish(code);
      }, 100);
    });
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => stop('UPSTREAM_TIMEOUT'), timeoutMs);
    if (signal?.aborted) abort();
    function finish(code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      clearTimeout(pipeDeadline);
      signal?.removeEventListener('abort', abort);
      if (stopped) return reject(failure(stopped, stopped === 'UPSTREAM_CANCELLED'
        ? 'CodeBoarding analysis was cancelled.' : 'CodeBoarding analysis exceeded its time limit.'));
      if (launchError) return reject(failure(launchError === 'ENOENT' ? 'UPSTREAM_MISSING_CLI' : 'UPSTREAM_EXECUTABLE',
        'CodeBoarding CLI is unavailable. Install the official CodeBoarding CLI and configure its executable.'));
      if (code !== 0) {
        if (/No LLM provider selected|Multiple LLM providers selected|LLMConfigError|requires [A-Z_]+(?:KEY|TOKEN)/i.test(diagnostic)) {
          return reject(failure('UPSTREAM_PROVIDER_CONFIG', 'Configure one CodeBoarding model provider in your environment or ~/.codeboarding/config.toml. Local Ollama endpoints are supported.'));
        }
        if (code === 2 && /auth|key|credential|unauthorized|forbidden/i.test(diagnostic)) {
          return reject(failure('UPSTREAM_PROVIDER_AUTH', 'The model provider rejected authentication. Check your CodeBoarding provider configuration.'));
        }
        if (code === 3 || /quota|rate.limit|insufficient.credit/i.test(diagnostic)) {
          return reject(failure('UPSTREAM_PROVIDER_QUOTA', 'The model provider reported a quota or rate limit. Check its availability and retry.'));
        }
        return reject(failure('UPSTREAM_EXIT', 'CodeBoarding did not complete. Check the CLI, language tools, and model provider configuration.'));
      }
      progress(onOutput, 'CodeBoarding analysis completed. Validating its output.');
      resolve();
    }
    child.once('close', finish);
  });
}

/** Run the configured official CLI without installing it or changing provider selection. */
async function runUpstream(directory, { executable = 'codeboarding', signal, onOutput, localModel, depthCap, timeoutMs = 15 * 60 * 1000 } = {}) {
  if (typeof executable !== 'string' || !executable || executable.includes('\0') ||
      (!path.isAbsolute(executable) && /[/\\]/.test(executable))) {
    throw failure('UPSTREAM_EXECUTABLE', 'Use a CLI command name or an absolute executable path.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60 * 60 * 1000) {
    throw failure('UPSTREAM_TIMEOUT', 'The analysis time limit must be between 1 millisecond and 1 hour.');
  }
  if (depthCap !== undefined && (!Number.isSafeInteger(depthCap) || depthCap < 1 || depthCap > 8)) {
    throw failure('UPSTREAM_DEPTH', 'CodeBoarding depth must be between 1 and 8.');
  }
  if (localModel !== undefined && (typeof localModel !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,100}$/.test(localModel))) {
    throw failure('UPSTREAM_PROVIDER_CONFIG', 'Select a valid local Ollama model name.');
  }
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw failure('UPSTREAM_WORKSPACE', 'Select a project directory.');
  if (signal?.aborted) throw failure('UPSTREAM_CANCELLED', 'CodeBoarding analysis was cancelled.');
  const temp = await privateDirectory(root);
  try {
    let env = process.env;
    if (localModel !== undefined) {
      // Isolate HOME as well: upstream reloads provider secrets from config.toml
      // whenever an environment value is empty. Merely clearing keys is unsafe.
      const home = path.join(temp, 'home');
      await fs.mkdir(home, { mode: 0o700 });
      env = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SYSTEMROOT', 'WINDIR',
        'COMSPEC', 'PATHEXT'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
      Object.assign(env, { HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp,
        AGENT_MODEL: localModel, OLLAMA_BASE_URL: 'http://127.0.0.1:11434' });
    }
    progress(onOutput, 'Running CodeBoarding with your configured model provider.');
    const args = ['full', '--local', root, '--output-dir', temp, '--project-name', path.basename(root)];
    if (depthCap !== undefined) args.push('--depth-cap', String(depthCap));
    await execute(executable, args, temp, signal, timeoutMs, onOutput, env);
    if (signal?.aborted) throw failure('UPSTREAM_CANCELLED', 'CodeBoarding analysis was cancelled.');
    try {
      const file = path.join(temp, 'analysis.json');
      if (await fs.realpath(file) !== file) throw new Error('Linked output.');
      const analysis = await readJson(file);
      // Reuse the importer limits and supported legacy/v1 schema checks before
      // handing the artifact to a UI or caller.
      require('./codeboarding.cjs').importCodeBoarding(analysis, path.basename(root));
      return { analysis, origin: 'CodeBoarding provider analysis' };
    } catch {
      throw failure('UPSTREAM_INVALID_OUTPUT', 'CodeBoarding did not produce a valid supported analysis.json within the size and graph limits.');
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

module.exports = { runUpstream };
