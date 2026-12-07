'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { agentConnected } = require('./agent-link.cjs');
const { attachHarnessDraft, chatTargets } = require('./harness-bridge.cjs');

const AGENT_TIMEOUT = 5 * 60 * 1000;

// Places a request in the connected agent's chat, then waits for the result it posts through MCP.
// Returns { via: 'unavailable' } when no agent can take it, so the caller can run the CLI instead.
async function askAgent({ vscode, root, storageDirectory, packet, read, prepare, isCurrent = () => true, signal, onWaiting,
  timeoutMs = AGENT_TIMEOUT, connected = agentConnected, attach = attachHarnessDraft, now = Date.now,
  sleep = (ms, options) => delay(ms, undefined, options) }) {
  const link = await connected(root);
  if (!link.connected) return { via: 'unavailable' };
  const [target] = chatTargets(vscode, link.client);
  if (!target || !storageDirectory) return { via: 'unavailable' };
  signal?.throwIfAborted();
  await prepare?.();
  const started = now();
  if (!await attach(vscode, packet, storageDirectory, { isCurrent, target })) {
    return { via: 'unavailable', reason: 'attach', agent: target.name };
  }
  onWaiting?.(target);
  while (now() - started < timeoutMs) {
    signal?.throwIfAborted();
    const result = await read();
    signal?.throwIfAborted();
    if (result) return { via: 'agent', agent: target.name, result };
    await sleep(Math.min(1000, timeoutMs - (now() - started)), { signal });
  }
  return { via: 'agent', agent: target.name, result: undefined };
}

module.exports = { askAgent, AGENT_TIMEOUT };
