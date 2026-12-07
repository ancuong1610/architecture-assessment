const assert = require('node:assert/strict');
const test = require('node:test');
const { registrationCommands, connectAgents, ensureAgentLink } = require('../src/agent-link.cjs');

const cliPath = '/ext/bin/assessment.cjs';
const root = '/work/my repo';

test('Claude Code is registered for this project with the local scope and the engine path', () => {
  const [claude] = registrationCommands({ cliPath, root, engineEnv: '/engine/python', agents: [{ agent: 'claude', file: '/bin/claude' }] });
  assert.equal(claude.file, '/bin/claude');
  assert.deepEqual(claude.args, ['mcp', 'add', '--scope', 'local', 'architecture',
    '-e', 'ARCHITECTURE_ASSESSMENT_CODEBOARDING_ENGINE=/engine/python', '--', process.execPath, cliPath, 'serve', root]);
});

test('Codex is registered globally and serves the folder it runs in', () => {
  const [codex] = registrationCommands({ cliPath, root, agents: [{ agent: 'codex', file: '/bin/codex' }] });
  assert.deepEqual(codex.args, ['mcp', 'add', 'architecture', '--', process.execPath, cliPath, 'serve', '.']);
});

function recorder(behaviour = () => {}) {
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, cwd: options?.cwd });
    return behaviour(file, args);
  };
  return { calls, run };
}

test('an agent CLI that is not installed is skipped, not reported as a failure', async () => {
  const { calls, run } = recorder();
  const find = async name => name === 'claude' ? '/bin/claude' : undefined;
  const result = await connectAgents({ root, cliPath, find, run });
  assert.deepEqual(result, { connected: ['claude'], failed: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, root);
});

test('a failed registration names the command the user can run by hand', async () => {
  const { run } = recorder(() => { throw new Error('permission denied'); });
  const find = async name => name === 'claude' ? '/bin/claude' : undefined;
  const result = await connectAgents({ root, cliPath, find, run });
  assert.deepEqual(result.connected, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].agent, 'claude');
  assert.match(result.failed[0].message, /permission denied/);
  assert.equal(result.failed[0].manual,
    `cd '/work/my repo' && claude mcp add --scope local architecture -- ${process.execPath} ${cliPath} serve '/work/my repo'`);
});

test('an existing registration is replaced', async () => {
  let added = 0;
  const { calls, run } = recorder((file, args) => {
    if (args[1] === 'add' && added++ === 0) throw new Error('MCP server architecture already exists in local config');
  });
  const find = async name => name === 'claude' ? '/bin/claude' : undefined;
  const result = await connectAgents({ root, cliPath, find, run });
  assert.deepEqual(result, { connected: ['claude'], failed: [] });
  assert.deepEqual(calls.map(call => call.args.slice(0, 2)), [['mcp', 'add'], ['mcp', 'remove'], ['mcp', 'add']]);
  assert.deepEqual(calls[1].args, ['mcp', 'remove', '--scope', 'local', 'architecture']);
});

function workspaceState(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { get: key => values.get(key), update: async (key, value) => { values.set(key, value); }, values };
}

test('after an extension update the agent is reconnected to the new server path', async () => {
  const state = workspaceState({ 'agentLink.cliPath': '/old-version/bin/assessment.cjs' });
  const { calls, run } = recorder();
  await ensureAgentLink({ workspaceState: state }, { root, cliPath, run, find: async name => name === 'claude' ? '/bin/claude' : undefined });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.at(-3), cliPath);
  assert.equal(state.values.get('agentLink.cliPath'), cliPath);
});

test('a project that was never connected is not connected silently', async () => {
  const state = workspaceState();
  const { calls, run } = recorder();
  await ensureAgentLink({ workspaceState: state }, { root, cliPath, run, find: async () => '/bin/claude' });
  assert.equal(calls.length, 0);
});

test('an up-to-date registration is left alone', async () => {
  const state = workspaceState({ 'agentLink.cliPath': cliPath });
  const { calls, run } = recorder();
  await ensureAgentLink({ workspaceState: state }, { root, cliPath, run, find: async () => '/bin/claude' });
  assert.equal(calls.length, 0);
});

const { offerAgentLink } = require('../src/agent-link.cjs');

function memento(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { get: key => values.get(key), update: async (key, value) => { values.set(key, value); }, values };
}

test('the first run offers to connect once, and a "Not now" is not asked again', async () => {
  const context = { workspaceState: memento(), globalState: memento() };
  const asked = [];
  let connects = 0;
  const ask = async message => { asked.push(message); return 'Not now'; };
  await offerAgentLink(context, { ask, connect: async () => { connects++; } });
  await offerAgentLink(context, { ask, connect: async () => { connects++; } });
  assert.equal(asked.length, 1);
  assert.equal(connects, 0);
});

test('accepting the first-run offer connects', async () => {
  const context = { workspaceState: memento(), globalState: memento() };
  let connects = 0;
  await offerAgentLink(context, { ask: async () => 'Connect', connect: async () => { connects++; } });
  assert.equal(connects, 1);
});

test('a project that is already connected is not offered', async () => {
  const context = { workspaceState: memento({ 'agentLink.cliPath': cliPath }), globalState: memento() };
  let asked = 0;
  await offerAgentLink(context, { ask: async () => { asked++; }, connect: async () => {} });
  assert.equal(asked, 0);
});

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { agentConnected } = require('../src/agent-link.cjs');

async function project(t, heartbeats = [], link) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-link-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const agents = path.join(dir, '.architecture-assessment', 'agents');
  await fsp.mkdir(agents, { recursive: true });
  for (const beat of heartbeats) await fsp.writeFile(path.join(agents, `${beat.pid}.json`), JSON.stringify(beat));
  if (link) await fsp.writeFile(path.join(dir, '.architecture-assessment', 'agent-link.json'), JSON.stringify(link));
  return dir;
}

const MINUTE = 60 * 1000;

test('a live agent session is connected', async t => {
  const dir = await project(t, [{ pid: 42, client: 'claude-code', startedAt: 0, lastCallAt: null }]);
  assert.deepEqual(await agentConnected(dir, { alive: pid => pid === 42 }), { connected: true, client: 'claude-code' });
});

test('a short second session that ended does not hide a live one', async t => {
  const dir = await project(t, [
    { pid: 42, client: 'claude-code', startedAt: 1 * MINUTE, lastCallAt: null },
    { pid: 43, client: 'codex', startedAt: 5 * MINUTE, lastCallAt: 6 * MINUTE }]);
  assert.deepEqual(await agentConnected(dir, { alive: pid => pid === 42 }), { connected: true, client: 'claude-code' });
});

test('an idle but live agent session stays connected', async t => {
  const dir = await project(t, [{ pid: 42, client: 'claude-code', startedAt: 0, lastCallAt: null }]);
  assert.equal((await agentConnected(dir, { alive: () => true })).connected, true);
});

test('a dead agent process is not connected', async t => {
  const dir = await project(t, [{ pid: 42, client: 'claude-code', startedAt: 0, lastCallAt: 0 }]);
  assert.deepEqual(await agentConnected(dir, { alive: () => false }), { connected: false, client: null });
});

test('a project connected with the command counts as connected before the agent starts its session', async t => {
  const dir = await project(t, [], { agents: ['claude'] });
  assert.deepEqual(await agentConnected(dir, { alive: () => false }), { connected: true, client: null });
  const codexOnly = await project(t, [], { agents: ['codex'] });
  assert.deepEqual(await agentConnected(codexOnly, { alive: () => false }), { connected: true, client: 'codex' });
});

test('no heartbeat, a corrupt one, or no link is not connected', async t => {
  const dir = await project(t);
  assert.equal((await agentConnected(dir, { alive: () => true })).connected, false);
  await fsp.writeFile(path.join(dir, '.architecture-assessment', 'agents', '7.json'), '{nope');
  assert.equal((await agentConnected(dir, { alive: () => true })).connected, false);
  const empty = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-link-'));
  t.after(() => fsp.rm(empty, { recursive: true, force: true }));
  assert.equal((await agentConnected(empty, { alive: () => true })).connected, false);
});

test('connecting records which agents were linked to this project', async t => {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-link-')));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const { run } = recorder();
  await connectAgents({ root: dir, cliPath, find: async name => name === 'claude' ? '/bin/claude' : undefined, run });
  const link = JSON.parse(await fsp.readFile(path.join(dir, '.architecture-assessment', 'agent-link.json'), 'utf8'));
  assert.deepEqual(link.agents, ['claude']);
});
