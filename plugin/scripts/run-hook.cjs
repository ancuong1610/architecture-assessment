'use strict';

const fs = require('node:fs/promises');
const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = require('node:fs').constants;
const { fork } = require('node:child_process');
const path = require('node:path');

const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop']);
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const INPUT_LIMIT = 16 * 1024 * 1024;
const CONTEXT_LIMIT = 10000;
const WORK_TIMEOUT = 18500;
const EXIT_TIMEOUT = 19500;
const REPOSITORY_GIT_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
  'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR'
];

async function readPayload(event) {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > INPUT_LIMIT) throw new Error('Hook payload exceeds the size limit.');
    chunks.push(chunk);
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new Error('Invalid hook JSON.');
  }
  if (!EVENTS.has(event) || payload?.hook_event_name !== event ||
      typeof payload.session_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(payload.session_id)) {
    throw new Error('Invalid hook event or session ID.');
  }
  return payload;
}

async function selectionContext(root, selectionFile) {
  const { localFile, localPath, readJson } = require('../../src/snapshot.cjs');
  const file = await localFile(root, selectionFile);
  if (!file) return;
  const selection = await readJson(file, 128 * 1024).catch(() => { throw new Error('Could not read the selection JSON.'); });
  const nodes = selection?.nodes ?? selection?.selection;
  if (!Array.isArray(nodes)) return;

  const heading = "These nodes are the developer's current selection in the architecture view.";
  const omitted = '\nAdditional selected nodes omitted.';
  const lines = [];
  let length = heading.length;
  for (const entry of nodes) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (typeof id !== 'string' || !id) continue;
    const label = typeof entry.label === 'string' ? entry.label.slice(0, 500) : undefined;
    const file = localPath(entry.file) ? entry.file.slice(0, 1000) : undefined;
    const line = Number.isSafeInteger(entry.line) && entry.line > 0 ? entry.line : undefined;
    const anchor = file && line ? file + ':' + line : file;
    const summary = '\n' + JSON.stringify({ id: id.slice(0, 500), label, anchor });
    if (length + summary.length + omitted.length > CONTEXT_LIMIT) {
      lines.push(omitted);
      break;
    }
    lines.push(summary);
    length += summary.length;
  }
  if (lines.length) return heading + lines.join('');
}

async function handle(event, payload) {
  // Use the project checkout even when Claude was launched by a Git subprocess.
  for (const name of REPOSITORY_GIT_ENV) delete process.env[name];
  // Git may otherwise lazily fetch objects in a partial clone.
  Object.assign(process.env, { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' });
  const { SELECTION, stateDirectory, beginTurn, recordTouched, recordBashHint, endTurn } = require('../../src/turns.cjs');
  const root = await fs.realpath(process.cwd());
  const session = payload.session_id;
  switch (event) {
    case 'SessionStart':
      await stateDirectory(root, true);
      break;
    case 'UserPromptSubmit': {
      const id = payload.prompt_id;
      const promptId = typeof id === 'string' && id.length <= 128 ? id : undefined;
      await beginTurn(root, session, undefined, { newPrompt: true, promptId });
      const additionalContext = await selectionContext(root, SELECTION);
      if (additionalContext) return { hookSpecificOutput: { hookEventName: event, additionalContext } };
      break;
    }
    case 'PostToolUse': {
      const input = payload.tool_input;
      if (payload.tool_name === 'Bash') await recordBashHint(root, session, input?.command);
      if (FILE_TOOLS.has(payload.tool_name)) {
        const file = input?.file_path ?? (payload.tool_name === 'NotebookEdit' ? input?.notebook_path : undefined);
        if (typeof file !== 'string' || !file) throw new Error('Expected the tool to provide a file path.');
        await recordTouched(process.env.CLAUDE_PROJECT_DIR || root, session, undefined, path.resolve(root, file));
      }
      break;
    }
    case 'Stop':
      await endTurn(root, session);
      break;
  }
}

function describe(error) {
  return String(error?.message ?? 'Hook failed.').split(/[\r\n]/, 1)[0].slice(0, 500);
}

async function logError(directory, event, message) {
  try {
    const { stateDirectory } = require('../../src/turns.cjs');
    const state = await stateDirectory(await fs.realpath(directory), true);
    const log = await fs.open(path.join(state, 'hook.log'),
      O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600);
    try {
      if ((await log.stat()).isFile()) await log.appendFile(`${new Date().toISOString()} ${event}: ${message}\n`);
    } finally {
      await log.close();
    }
  } catch {
    // A missing, read-only or unsafe project directory must also leave the hook silent.
  }
}

function stopWorker(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    // On Unix the worker and its analyzer processes share an isolated process group.
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The worker may have just exited.
  }
}

async function run(event) {
  let root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let child;
  let expired = false;
  const hardDeadline = setTimeout(() => {
    stopWorker(child);
    process.exit(0);
  }, EXIT_TIMEOUT);
  const deadline = setTimeout(async () => {
    expired = true;
    stopWorker(child);
    process.stdin.destroy();
    await logError(root, event, 'Hook timed out.');
    process.exit(0);
  }, WORK_TIMEOUT);
  try {
    const payload = await readPayload(event);
    root = process.env.CLAUDE_PROJECT_DIR || payload.cwd || root;
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Expected an absolute project directory.');
    if (expired) return;
    child = fork(__filename, [event, '--worker'], {
      cwd: root,
      execArgv: [],
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    let result;
    const code = await new Promise((resolve, reject) => {
      child.on('message', message => { result = message; });
      child.once('error', reject);
      child.once('exit', resolve);
      const { session_id, prompt_id, tool_name, tool_input } = payload;
      child.send({ session_id, prompt_id, tool_name, tool_input: {
        file_path: tool_input?.file_path, notebook_path: tool_input?.notebook_path, command: tool_input?.command
      } }, error => { if (error) reject(error); });
    });
    if (expired) return;
    if (code !== 0 || !result) throw new Error('Hook worker stopped before producing a result.');
    if (result.error) throw new Error(result.error);
    if (result.output) process.stdout.write(JSON.stringify(result.output) + '\n');
  } catch (error) {
    stopWorker(child);
    if (!expired) await logError(root, event, describe(error));
  } finally {
    if (!expired) {
      clearTimeout(deadline);
      clearTimeout(hardDeadline);
    }
  }
}

const [event, mode] = process.argv.slice(2);
if (mode === '--worker' && process.send) {
  process.once('message', async payload => {
    let result;
    try {
      result = { output: await handle(event, payload) };
    } catch (error) {
      result = { error: describe(error) };
    }
    process.send(result, () => process.disconnect());
  });
} else {
  process.stdout.on('error', () => process.exit(0));
  void run(EVENTS.has(event) ? event : 'Unknown');
}
