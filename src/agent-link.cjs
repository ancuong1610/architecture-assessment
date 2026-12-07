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
  const dir = path.join(root, HEARTBEAT_DIR);
  const names = (await fs.readdir(dir).catch(() => [])).filter(name => /^\d+\.json$/.test(name));
  const beats = [];
  for (const name of names) {
    const beat = await readJsonFile(path.join(dir, name));
    // A heartbeat left by an ended process is removed, so a reused process ID cannot revive it later.
    if (Number.isInteger(beat?.pid) && beat.pid > 0 && name === `${beat.pid}.json` && alive(beat.pid)) beats.push(beat);
    else await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
  }
  beats.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const live = beats[0];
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
const getArgs = ['mcp', 'get', SERVER];
const ours = listing => /bin[\\/]assessment\.cjs/.test(String(listing));

const posixQuote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${String(value).replace(/'/g, `'\\''`)}'`;
const windowsQuote = value => /^[\w@%+=:,./\\-]+$/.test(value) ? value : `"${String(value).replace(/"/g, '""')}"`;

function manualCommand(agent, args, root, platform = process.platform) {
  return platform === 'win32'
    ? `cd /d ${windowsQuote(root)} && ${agent} ${args.map(windowsQuote).join(' ')}`
    : `cd ${posixQuote(root)} && ${agent} ${args.map(posixQuote).join(' ')}`;
}

// npm installs the agent CLIs on Windows as .cmd files, which Node runs only through the shell.
function runFile(file, args, { cwd }, { platform = process.platform, exec = execFile } = {}) {
  const batch = platform === 'win32' && /\.(cmd|bat)$/i.test(file);
  const command = batch ? `"${file}"` : file;
  const list = batch ? args.map(windowsQuote) : args;
  return new Promise((resolve, reject) => {
    exec(command, list, { cwd, timeout: 30000, maxBuffer: 1024 * 1024, ...(batch && { shell: true }) }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim()));
      else resolve(stdout);
    });
  });
}

const linkSignature = ({ cliPath, engineEnv, node = process.execPath }) => JSON.stringify([node, cliPath, engineEnv ?? null]);

async function connectAgents({ root, cliPath, engineEnv, node, only, find = findTool, run = runFile }) {
  const agents = [];
  for (const agent of AGENTS) {
    if (only && !only.includes(agent)) continue;
    const file = await find(agent);
    if (file) agents.push({ agent, file });
  }
  const connected = [], failed = [];
  for (const { agent, file, args } of registrationCommands({ cliPath, root, engineEnv, agents, node })) {
    try {
      try {
        await run(file, args, { cwd: root });
      } catch (error) {
        if (!/already exists/i.test(error.message)) throw error;
        // Replace only our own earlier registration, never someone else's server with the same name.
        if (!ours(await run(file, getArgs, { cwd: root }).catch(() => ''))) {
          throw new Error(`${NAMES[agent]} already has a different MCP server named "${SERVER}". Remove or rename it, then connect again.`);
        }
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

// Re-registers a project that was connected before when the extension or VS Code itself moved, and only the agents
// linked before: a CLI installed since then is not registered without asking.
async function ensureAgentLink(context, { root, cliPath, engineEnv, node, find, run }) {
  const stored = context.workspaceState.get(STATE_KEY);
  const signature = linkSignature({ cliPath, engineEnv, node });
  if (!stored || stored === signature) return { connected: [], failed: [] };
  const link = await readJsonFile(path.join(root, LINK_FILE));
  const only = Array.isArray(link?.agents) ? link.agents.filter(agent => AGENTS.includes(agent)) : undefined;
  const result = await connectAgents({ root, cliPath, engineEnv, node, only, find, run });
  if (result.connected.length) await context.workspaceState.update(STATE_KEY, signature);
  return result;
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

module.exports = { agentConnected, heartbeatFile, linkSignature, runFile, HEARTBEAT_DIR, LINK_FILE, registrationCommands, connectAgents, ensureAgentLink, offerAgentLink, manualCommand, NAMES, STATE_KEY,
  SERVER };
