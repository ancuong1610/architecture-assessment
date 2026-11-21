const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { codexEnvironment } = require('./codex-focus.cjs');

const LIMIT = 30;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 8_000;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

function abortError() {
  return Object.assign(new Error('Codex session lookup was canceled.'), { name: 'AbortError' });
}

function supportsAccountScopedList(userAgent) {
  if (typeof userAgent !== 'string') return false;
  const version = /^[^/\r\n]+\/(\d+)\.(\d+)\.(\d+)(?:\+[^\s()]+)?(?=[\s(]|$)/.exec(userAgent);
  if (!version) return false;
  const [major, minor, patch] = version.slice(1).map(Number);
  return major > 0 || minor > 169 || (minor === 169 && patch >= 1);
}

function requestThreadList(executable, cwd, signal) {
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== 'win32';
    let child;
    try {
      child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
        cwd, env: codexEnvironment(), detached: processGroup, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch {
      reject(new Error('Could not start the Codex CLI.'));
      return;
    }

    const decoder = new StringDecoder('utf8');
    let pending = '';
    let bytes = 0;
    let initialized = false;
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Codex session lookup timed out.')), TIMEOUT_MS);
    const cancel = () => finish(abortError());
    const unavailable = () => finish(new Error('Could not start or communicate with the Codex CLI.'));
    const invalid = () => finish(new Error('The Codex CLI returned an invalid session list response.'));

    function finish(error, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid) {
        try {
          // Some CLI installations launch the binary from a Node wrapper.
          if (processGroup) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {}
      }
      if (error) reject(error);
      else resolve(data);
    }

    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }

    function receive(line) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        invalid();
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        invalid();
        return;
      }
      if (message.method !== undefined) return;
      if (message.id === 1 && !initialized) {
        if (message.error || !message.result || typeof message.result !== 'object') {
          finish(new Error('The Codex CLI could not initialize session discovery.'));
          return;
        }
        if (!supportsAccountScopedList(message.result.userAgent)) {
          finish(new Error('Codex session discovery requires Codex CLI 0.169.1 or later.'));
          return;
        }
        initialized = true;
        send({ method: 'initialized' });
        send({ id: 2, method: 'thread/list', params: {
          cwd, currentAccountOnly: true, archived: false, limit: LIMIT, sortKey: 'updated_at',
          sourceKinds: ['cli', 'vscode', 'appServer', 'exec'], useStateDbOnly: true
        } });
      } else if (message.id === 2 && initialized) {
        if (message.error) finish(new Error('The Codex CLI could not list sessions for this workspace.'));
        else if (!Array.isArray(message.result?.data)) invalid();
        else finish(null, message.result.data.slice(0, LIMIT));
      }
    }

    child.on('error', unavailable);
    child.on('close', unavailable);
    child.stdin.on('error', unavailable);
    child.stdout.on('error', unavailable);
    child.stdout.on('data', chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        finish(new Error('The Codex CLI session list exceeded its size limit.'));
        return;
      }
      pending += decoder.write(chunk);
      let newline = pending.indexOf('\n');
      while (newline !== -1 && !settled) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) receive(line);
        newline = pending.indexOf('\n');
      }
    });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    else send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'architecture-assessment', version: '1' },
      capabilities: { explicitGatewayOauth: true }
    } });
  });
}

async function workspaceSession(thread, cwd) {
  if (typeof thread?.id !== 'string' || !UUID.test(thread.id) ||
      thread.ephemeral === true || thread.status?.type === 'active' ||
      typeof thread.cwd !== 'string' || !path.isAbsolute(thread.cwd) ||
      !Number.isSafeInteger(thread.updatedAt) || thread.updatedAt < 0 || thread.updatedAt > 8.64e12) return;
  if (await fs.realpath(thread.cwd).catch(() => null) !== cwd) return;
  const name = typeof thread.name === 'string'
    ? thread.name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim().slice(0, 160)
    : '';
  return { id: thread.id, ...(name ? { name } : {}), updatedAt: thread.updatedAt };
}

async function listCodexSessions(root, { executable = 'codex', signal } = {}) {
  if (signal?.aborted) throw abortError();
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Open a local workspace to list Codex sessions.');
  if (typeof executable !== 'string' || !executable.trim() || executable.includes('\0') ||
      (!path.isAbsolute(executable) && /[/\\]/.test(executable))) {
    throw new Error('Configure Codex CLI with a command name or an absolute executable path.');
  }
  const cwd = await fs.realpath(root).catch(() => null);
  if (signal?.aborted) throw abortError();
  if (!cwd) throw new Error('Open a local workspace to list Codex sessions.');

  const threads = await requestThreadList(executable, cwd, signal);
  const sessions = await Promise.all(threads.map(thread => workspaceSession(thread, cwd)));
  if (signal?.aborted) throw abortError();

  const seen = new Set();
  return sessions.filter(session => {
    if (!session || seen.has(session.id.toLowerCase())) return false;
    seen.add(session.id.toLowerCase());
    return true;
  });
}

module.exports = { listCodexSessions };
