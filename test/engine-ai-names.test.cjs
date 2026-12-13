'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runNativeEngine } = require('../src/engine/index.cjs');
const { namingFacts, validateNames, namingPrompt, aiNamingHook, NAMES_SCHEMA, readNamingRequest, writeBoxNames, namingKey } = require('../src/engine/ai-names.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'native-engine', 'pyapp');
const SENTINEL = 'SENTINEL_7c41e9d2_source_body';

async function pyapp() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'engine-ai-')));
  await fs.cp(FIXTURE, root, { recursive: true });
  // A string literal and a comment: the body of the file must never reach a prompt.
  await fs.appendFile(path.join(root, 'pyapp', 'core.py'), `\n# ${SENTINEL}\nSECRET_TEXT = "${SENTINEL}"\n`);
  return root;
}

async function levelsOf(root) {
  let levels;
  const { analysis } = await runNativeEngine(root, { outputDir: path.join(root, 'out'), naming: async received => { levels = received; } });
  return { levels, analysis };
}

test('namingFacts holds only names, paths, symbols, entry names and labels', async t => {
  const root = await pyapp();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { levels } = await levelsOf(root);
  const request = namingFacts(levels);
  assert.ok(request.facts.length === request.boxes.length && request.facts.length >= 3);
  for (const fact of request.facts) {
    assert.ok(!/\n/.test(fact.text), fact.text);
    for (const code of ['def ', 'function ', 'return ']) assert.ok(!fact.text.includes(code), `${code} in ${fact.text}`);
    assert.equal(fact.refs.length, 1);
  }
  const all = request.facts.map(f => f.text).join('\n');
  assert.match(all, /entry points: /);
  assert.match(all, /arrows: "/);
  assert.match(all, /files: .*pyapp\/core\.py/);
  // No file contents anywhere in the prompt.
  const prompt = namingPrompt(request);
  assert.ok(!prompt.includes(SENTINEL));
  assert.ok(!JSON.stringify(request).includes(SENTINEL));
});

test('validateNames drops unknown ids, "+N" names, over-long names, empties and sibling duplicates', () => {
  const boxes = [{ id: 'a', title: 'Alpha', parent: null }, { id: 'b', title: 'Beta', parent: null }, { id: 'c', title: 'Gamma', parent: 'a' }];
  const answer = [
    { id: 'ghost', name: 'Ghost', description: 'x' },
    { id: 'a', name: 'Files +2', description: 'x' },
    { id: 'b', name: 'y'.repeat(61), description: 'x' },
    { id: 'c', name: '  ', description: 'x' },
    { id: 'a', name: 'Billing core', description: 'Handles\nbilling.' },
    { id: 'b', name: 'billing core' },
    { id: 'c', name: 'Beta' }
  ];
  const kept = validateNames({ names: answer }, boxes);
  assert.deepEqual([...kept], [['a', { name: 'Billing core', description: 'Handles billing.' }], ['c', { name: 'Beta' }]]);
  assert.deepEqual([...validateNames('nonsense', boxes)], []);
});

function harness({ answer, linked, runResult }) {
  const calls = { warnings: [], agent: 0, cli: [] };
  const vscode = { window: { showWarningMessage: async (message, options, ...buttons) => { calls.warnings.push({ message, options, buttons }); return answer; } } };
  return { calls, vscode,
    askAgent: async options => { calls.agent++; return linked(options); },
    run: async (...args) => { calls.cli.push(args); return runResult; } };
}
const small = [[{ id: 'a', parent: null, files: ['a.py'], name: 'Alpha', keyEntities: [{ qualifiedName: 'f', file: 'a.py' }], entries: [], relations: [] },
  { id: 'b', parent: null, files: ['b.py'], name: 'Beta', keyEntities: [], entries: [], relations: [{ to: 'a', label: 'run' }] }]];

test('declining the consent modal sends nothing: no agent request, no CLI', async () => {
  const h = harness({ answer: undefined, linked: () => assert.fail('agent asked'), runResult: assert.fail });
  const hook = aiNamingHook({ vscode: h.vscode, root: '/nowhere', storageDirectory: '/s', engine: 'claude', executable: '/bin/claude',
    askAgent: h.askAgent, run: h.run });
  assert.equal(await hook(small), undefined);
  assert.equal(h.calls.agent, 0);
  assert.equal(h.calls.cli.length, 0);
  assert.equal(h.calls.warnings.length, 1);
  assert.equal(h.calls.warnings[0].message, 'Name boxes with Claude? Sends 2 facts (box, file and function names, entry points, arrow labels). No source code.');
  assert.equal(h.calls.warnings[0].options.modal, true);
});

test('with consent the agent link answers first and the result carries via and source', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'engine-ai-link-')));
  const h = harness({ answer: 'Name boxes', runResult: assert.fail, linked: async ({ prepare, read, packet }) => {
    await prepare();
    const key = /"key":"([a-f0-9]{64})"/.exec(packet)[1];
    assert.ok((await readNamingRequest(root, key)).boxes.length === 2);
    assert.equal(await read(), undefined, 'nothing posted yet');
    await writeBoxNames(root, key, { key, postedAt: Date.now(), names: [{ id: 'a', name: 'Core', description: 'The core.' }, { id: 'zz', name: 'Ghost' }] });
    return { via: 'agent', agent: 'Claude Code', result: await read() };
  } });
  h.vscode.extensions = { getExtension: () => ({}) };
  const hook = aiNamingHook({ vscode: h.vscode, root, storageDirectory: '/s', engine: 'claude', executable: '/bin/claude', askAgent: h.askAgent, run: h.run,
    connected: async () => ({ connected: true, client: 'claude' }) });
  const names = await hook(small);
  assert.deepEqual([...names], [['a', { name: 'Core', description: 'The core.' }]]);
  assert.equal(names.via, 'agent');
  assert.equal(names.source, 'ai:claude-code');
  assert.equal(h.calls.cli.length, 0);
  await fs.rm(root, { recursive: true, force: true });
});

test('when no agent takes the request the CLI runs once, behind the same consent', async () => {
  const h = harness({ answer: 'Name boxes', linked: async () => ({ via: 'unavailable' }),
    runResult: { names: [{ id: 'b', name: 'Runner', description: 'Runs.' }, { id: 'a', name: 'Runner' }] } });
  const hook = aiNamingHook({ vscode: h.vscode, root: '/nowhere', storageDirectory: '/s', engine: 'claude', executable: '/bin/claude',
    askAgent: h.askAgent, run: h.run });
  const names = await hook(small);
  assert.equal(h.calls.warnings.length, 1);
  assert.equal(h.calls.cli.length, 1);
  assert.equal(h.calls.cli[0][0], 'claude');
  assert.equal(h.calls.cli[0][2].schema, NAMES_SCHEMA);
  assert.ok(!h.calls.cli[0][1].includes(SENTINEL));
  assert.deepEqual([...names].map(([id, v]) => [id, v.name]), [['b', 'Runner']]);
  assert.equal(names.via, 'cli');
  assert.equal(names.source, 'ai:claude');
});

test('an agent that never answers or a missing CLI throws, so the engine keeps local names with a warning', async t => {
  const timeout = harness({ answer: 'Name boxes', linked: async () => ({ via: 'agent', agent: 'Claude Code', result: undefined }), runResult: assert.fail });
  timeout.vscode.extensions = { getExtension: () => ({}) };
  await assert.rejects(aiNamingHook({ vscode: timeout.vscode, root: '/x', storageDirectory: '/s', engine: 'claude', executable: '/c',
    connected: async () => ({ connected: true, client: 'claude' }), askAgent: timeout.askAgent, run: timeout.run })(small), /did not post names/);
  const missing = harness({ answer: 'Name boxes', linked: async () => ({ via: 'unavailable' }), runResult: assert.fail });
  await assert.rejects(aiNamingHook({ vscode: missing.vscode, root: '/x', storageDirectory: '/s', engine: 'claude', executable: undefined,
    askAgent: missing.askAgent, run: missing.run })(small), /CLI was not found/);
  // End to end: the engine turns that failure into a warning and keeps the local names.
  const root = await pyapp();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { warnings, analysis } = await runNativeEngine(root, { outputDir: path.join(root, 'o'),
    naming: aiNamingHook({ vscode: missing.vscode, root, storageDirectory: '/s', engine: 'claude', executable: undefined,
      askAgent: missing.askAgent, run: missing.run }) });
  assert.match(warnings[0], /AI naming failed: .*CLI was not found/);
  assert.equal(analysis.metadata.naming, 'local');
});

test('end to end: accepted AI names land in the map and metadata.naming says so', async t => {
  const root = await pyapp();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let seen;
  const h = harness({ answer: 'Name boxes', linked: async () => ({ via: 'unavailable' }), runResult: undefined });
  h.run = async (_engine, prompt) => {
    seen = prompt;
    const { boxes } = JSON.parse(prompt.slice(prompt.indexOf('{"boxes"')));
    return { names: boxes.map((box, i) => ({ id: box.id, name: 'Role ' + (i + 1), description: 'Does part ' + (i + 1) + '.' })) };
  };
  const { analysis } = await runNativeEngine(root, { outputDir: path.join(root, 'o'),
    naming: aiNamingHook({ vscode: h.vscode, root, storageDirectory: '/s', engine: 'claude', executable: '/c', askAgent: h.askAgent, run: h.run }) });
  assert.deepEqual(analysis.components.map(c => c.name), ['Role 1', 'Role 2', 'Role 3']);
  assert.equal(analysis.metadata.naming, 'ai:claude');
  assert.ok(!seen.includes(SENTINEL));
  assert.match(namingKey({ a: 1 }), /^[a-f0-9]{64}$/);
});

test('the consent modal names the destination that receives the request: the connected agent, else the CLI', async () => {
  // Codex is the connected agent, so the modal names Codex even though the configured CLI engine is Claude.
  const h = harness({ answer: 'Name boxes', runResult: assert.fail, linked: async () => ({ via: 'agent', agent: 'Codex', result: new Map([['a', { name: 'Core' }]]) }) });
  h.vscode.extensions = { getExtension: id => (id === 'openai.chatgpt' ? {} : undefined) };
  const hook = aiNamingHook({ vscode: h.vscode, root: '/x', storageDirectory: '/s', engine: 'claude', executable: '/bin/claude',
    connected: async () => ({ connected: true, client: 'codex' }), askAgent: h.askAgent, run: h.run });
  await hook(small);
  assert.match(h.calls.warnings[0].message, /^Name boxes with Codex\?/);
  assert.equal(h.calls.cli.length, 0);

  // Agent link claimed by the modal but unavailable at request time: the CLI needs its own consent, naming the CLI.
  const fallback = harness({ answer: 'Name boxes', linked: async () => ({ via: 'unavailable' }), runResult: { names: [{ id: 'a', name: 'Runner' }] } });
  fallback.vscode.extensions = { getExtension: id => (id === 'openai.chatgpt' ? {} : undefined) };
  const second = aiNamingHook({ vscode: fallback.vscode, root: '/x', storageDirectory: '/s', engine: 'claude', executable: '/bin/claude',
    connected: async () => ({ connected: true, client: 'codex' }), askAgent: fallback.askAgent, run: fallback.run });
  await second(small);
  assert.equal(fallback.calls.warnings.length, 2);
  assert.match(fallback.calls.warnings[0].message, /^Name boxes with Codex\?/);
  assert.match(fallback.calls.warnings[1].message, /^Name boxes with Claude\?/);
});

test('writeBoxNames rejects a malformed key', async () => {
  await assert.rejects(writeBoxNames('/x', '../evil', { names: [] }), /Invalid naming key/);
});

test('the facts go only to the destination the modal named, even if the connection changes afterwards', async () => {
  const { askAgent: realAskAgent } = require('../src/agent-request.cjs');
  const extensions = { getExtension: () => ({}) };
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'engine-ai-frozen-')));
  const scenario = async states => {
    const attached = [];
    let calls = 0;
    const connected = async () => states[Math.min(calls++, states.length - 1)];
    const h = harness({ answer: 'Name boxes', runResult: { names: [{ id: 'a', name: 'Runner' }] }, linked: async () => assert.fail('replaced below') });
    h.vscode.extensions = extensions;
    const hook = aiNamingHook({ vscode: h.vscode, root, storageDirectory: '/s', engine: 'claude', executable: '/bin/claude', connected,
      askAgent: options => realAskAgent({ ...options, timeoutMs: 1, sleep: async () => {},
        attach: async (_vscode, _packet, _storage, { target }) => { attached.push(target.name); return true; } }),
      run: h.run });
    await hook(small).catch(() => {});
    return { attached, warnings: h.calls.warnings.map(w => w.message), cli: h.calls.cli.length };
  };
  // Nothing connected at the modal, an agent appears afterwards: no attach, the CLI named in the modal runs.
  const appeared = await scenario([{ connected: false, client: null }, { connected: true, client: 'claude' }]);
  assert.deepEqual(appeared.attached, []);
  assert.match(appeared.warnings[0], /^Name boxes with Claude\?/);
  // Codex at the modal, Claude Code afterwards: only Codex may receive the request.
  const switched = await scenario([{ connected: true, client: 'codex' }, { connected: true, client: 'claude' }]);
  assert.deepEqual(switched.attached, ['Codex']);
  assert.match(switched.warnings[0], /^Name boxes with Codex\?/);
});

test('an answer from an agent other than the named one is refused', async () => {
  const h = harness({ answer: 'Name boxes', runResult: assert.fail,
    linked: async () => ({ via: 'agent', agent: 'Claude Code', result: new Map([['a', { name: 'Core' }]]) }) });
  h.vscode.extensions = { getExtension: () => ({}) };
  const hook = aiNamingHook({ vscode: h.vscode, root: '/x', storageDirectory: '/s', engine: 'claude', executable: '/bin/claude',
    connected: async () => ({ connected: true, client: 'codex' }), askAgent: h.askAgent, run: h.run });
  await assert.rejects(hook(small), /not the agent named/);
});
