'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { findTool } = require('./engine-select.cjs');

const SERVER = 'architecture';
const STATE_KEY = 'agentLink.cliPath';
const ENGINE_VARIABLE = 'ARCHITECTURE_ASSESSMENT_CODEBOARDING_ENGINE';
const AGENTS = ['claude', 'codex'];
const NAMES = { claude: 'Claude Code', codex: 'Codex' };
const HEARTBEAT_DIR = '.architecture-assessment/agents';
const LINK_FILE = '.architecture-assessment/agent-link.json';
const heartbeatFile = pid => `${HEARTBEAT_DIR}/${pid}.json`;

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

// Connected = a live MCP server process for this project (one heartbeat file per process, newest first), or a
// project linked with "Connect Coding Agent": Claude Code starts the server only with the first chat message.
async function agentConnected(root, { alive = processAlive } = {}) {
  const names = await fs.readdir(path.join(root, HEARTBEAT_DIR)).catch(() => []);
  const beats = (await Promise.all(names.filter(name => /^\d+\.json$/.test(name))
    .map(name => readJsonFile(path.join(root, HEARTBEAT_DIR, name)))))
    .filter(beat => Number.isInteger(beat?.pid) && beat.pid > 0)
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const live = beats.find(beat => alive(beat.pid));
  if (live) return { connected: true, client: typeof live.client === 'string' ? live.client : null };
  const link = await readJsonFile(path.join(root, LINK_FILE));
  const agents = Array.isArray(link?.agents) ? link.agents.filter(agent => AGENTS.includes(agent)) : [];
  if (!agents.length) return { connected: false, client: null };
  return { connected: true, client: agents.includes('claude') ? null : 'codex' };
}

// Inside VS Code the extension host runs on Electron; it behaves as Node only with this variable.
const electronEnv = () => process.versions.electron ? ['ELECTRON_RUN_AS_NODE=1'] : [];

function environment(engineEnv) {
  return [...electronEnv(), ...(engineEnv ? [`${ENGINE_VARIABLE}=${engineEnv}`] : [])];
}

// Claude Code keeps a per-project ("local") registration, so it serves this exact folder.
// Codex keeps one global registration, so the server serves whatever folder Codex runs in.
function registrationCommands({ cliPath, root, engineEnv, agents, node = process.execPath }) {
  const env = environment(engineEnv);
  return agents.map(({ agent, file }) => agent === 'claude'
    ? { agent, file, args: ['mcp', 'add', '--scope', 'local', SERVER, ...env.flatMap(value => ['-e', value]),
      '--', node, cliPath, 'serve', root] }
    : { agent, file, args: ['mcp', 'add', SERVER, ...env.flatMap(value => ['--env', value]),
      '--', node, cliPath, 'serve', '.'] });
}

const removeArgs = agent => agent === 'claude' ? ['mcp', 'remove', '--scope', 'local', SERVER] : ['mcp', 'remove', SERVER];

const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${String(value).replace(/'/g, `'\\''`)}'`;

function manualCommand(agent, args, root) {
  return `cd ${quote(root)} && ${agent} ${args.map(quote).join(' ')}`;
}

function runFile(file, args, { cwd }) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: 30000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim()));
      else resolve(stdout);
    });
  });
}

async function connectAgents({ root, cliPath, engineEnv, find = findTool, run = runFile }) {
  const agents = [];
  for (const agent of AGENTS) {
    const file = await find(agent);
    if (file) agents.push({ agent, file });
  }
  const connected = [], failed = [];
  for (const { agent, file, args } of registrationCommands({ cliPath, root, engineEnv, agents })) {
    try {
      try {
        await run(file, args, { cwd: root });
      } catch (error) {
        if (!/already exists/i.test(error.message)) throw error;
        await run(file, removeArgs(agent), { cwd: root });
        await run(file, args, { cwd: root });
      }
      connected.push(agent);
    } catch (error) {
      failed.push({ agent, message: error.message, manual: manualCommand(agent, args, root) });
    }
  }
  if (connected.length) {
    const { writeBranchArtifact } = require('./branch-summary.cjs');
    // Best effort: without this file the map still finds the agent once its session starts.
    await writeBranchArtifact(root, LINK_FILE, { agents: connected, connectedAt: new Date().toISOString() }).catch(() => {});
  }
  return { connected, failed };
}

// Re-registers only a project that was connected before and whose extension path has since changed.
async function ensureAgentLink(context, { root, cliPath, engineEnv, find, run }) {
  const stored = context.workspaceState.get(STATE_KEY);
  if (!stored || stored === cliPath) return;
  const { connected } = await connectAgents({ root, cliPath, engineEnv, find, run });
  if (connected.length) await context.workspaceState.update(STATE_KEY, cliPath);
}

const OFFERED_KEY = 'agentLink.offered';

// Asks once per user (not per project) whether to connect; a connected project is never asked.
async function offerAgentLink(context, { ask, connect }) {
  if (context.workspaceState.get(STATE_KEY) || context.globalState.get(OFFERED_KEY)) return;
  await context.globalState.update(OFFERED_KEY, true);
  const answer = await ask('Connect your coding agent (Claude Code or Codex) to the architecture map? ' +
    'It can then read the map and explain it in its own chat.', 'Connect', 'Not now');
  if (answer === 'Connect') await connect();
}

module.exports = { agentConnected, heartbeatFile, HEARTBEAT_DIR, LINK_FILE, registrationCommands, connectAgents, ensureAgentLink, offerAgentLink, manualCommand, NAMES, STATE_KEY,
  SERVER };
