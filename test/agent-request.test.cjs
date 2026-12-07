const assert = require('node:assert/strict');
const test = require('node:test');
const { askAgent } = require('../src/agent-request.cjs');

const vscodeWith = extensions => ({ extensions: { getExtension: id => extensions.includes(id) } });

function harness({ connected = true, client = 'claude-code', attach = true, results = [], extensions = ['anthropic.claude-code'] } = {}) {
  const calls = { attached: [], reads: 0 };
  let clock = 0;
  return {
    calls,
    options: {
      vscode: vscodeWith(extensions), root: '/repo', storageDirectory: '/storage', packet: 'Explain.',
      connected: async () => ({ connected, client }),
      attach: async (vscode, packet, storage, { target }) => { calls.attached.push(target.id); return attach; },
      read: async () => { calls.reads++; return results.shift(); },
      now: () => clock,
      sleep: async ms => { clock += ms; },
      timeoutMs: 5000
    }
  };
}

test('no connected agent means the caller uses the CLI, and nothing is attached or prepared', async () => {
  const { calls, options } = harness({ connected: false });
  let prepared = 0;
  assert.deepEqual(await askAgent({ ...options, prepare: async () => { prepared++; } }), { via: 'unavailable' });
  assert.equal(prepared, 0);
  assert.deepEqual(calls.attached, []);
});

test('a connected agent without a chat extension is unavailable too', async () => {
  const { options } = harness({ extensions: [] });
  assert.deepEqual(await askAgent(options), { via: 'unavailable' });
});

test('the request goes to the connected agent and the posted result is returned', async () => {
  const { calls, options } = harness({ results: [undefined, undefined, { eli5: [] }] });
  const states = [];
  const answer = await askAgent({ ...options, prepare: async () => states.push('prepared'),
    onWaiting: target => states.push(target.name) });
  assert.deepEqual(answer, { via: 'agent', agent: 'Claude Code', result: { eli5: [] } });
  assert.deepEqual(calls.attached, ['claude']);
  assert.deepEqual(states, ['prepared', 'Claude Code']);
  assert.equal(calls.reads, 3);
});

test('an agent that never posts times out with no result', async () => {
  const { options } = harness();
  assert.deepEqual(await askAgent(options), { via: 'agent', agent: 'Claude Code', result: undefined });
});

test('cancel while waiting stops at once and ignores a late result', async () => {
  const controller = new AbortController();
  const { calls, options } = harness({ results: [undefined, { late: true }] });
  const read = async () => { calls.reads++; controller.abort(); return undefined; };
  await assert.rejects(askAgent({ ...options, read, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls.reads, 1);
});

test('a request that cannot be placed in the chat says so, so the caller can tell the user before using the CLI', async () => {
  const { options } = harness({ attach: false });
  const answer = await askAgent(options);
  assert.equal(answer.via, 'unavailable');
  assert.equal(answer.reason, 'attach');
  assert.equal(answer.agent, 'Claude Code');
});
