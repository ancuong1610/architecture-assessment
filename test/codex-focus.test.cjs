const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { askCodexFocus } = require('../src/codex-focus.cjs');

const graph = {
  project: 'Example',
  origin: 'Local static analysis',
  overview: { summary: 'PRIVATE_README_CONTENT' },
  coverage: { filesAnalyzed: 207, incomplete: true, filesSkipped: 3 },
  nodes: [
    { id: 'component:api', kind: 'component', label: 'API' },
    ...Array.from({ length: 240 }, (_, index) => ({ id: `file:${index}`, label: `Module${index}`, kind: 'file', parent: 'component:api' })),
    { id: 'file:webhook', label: 'handleWebhook', kind: 'function', parent: 'component:api', file: 'src/webhook.js', line: 10,
      description: 'PRIVATE_DESCRIPTION' },
    { id: 'file:store', label: 'Store', kind: 'file', parent: 'component:api', file: 'src/store.js' }
  ],
  edges: [{ source: 'file:webhook', target: 'file:store', kind: 'call', confidence: 'inferred', evidence: 'PRIVATE_EVIDENCE' }]
};

async function fixture(t, body) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-focus-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'fake codex; literal');
  await fs.writeFile(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return { root, executable };
}

test('sends a bounded graph excerpt via stdin and returns the validated focus', async t => {
  const question = 'How does the webhook work? $(do-not-execute)';
  const title = 'Webhook persistence';
  const summary = 'The webhook calls Store, an inferred relationship.';
  const { root, executable } = await fixture(t, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const directory = process.cwd();
    const schema = args[args.indexOf('--output-schema') + 1];
    const reply = args[args.indexOf('--output-last-message') + 1];
    assert.deepEqual(args.slice(0, 8), ['--ask-for-approval', 'never', 'exec', '--sandbox', 'read-only',
      '--ephemeral', '--ignore-user-config', '--skip-git-repo-check']);
    assert.equal(args.at(-1), '-');
    assert.equal(path.dirname(schema), directory);
    assert.equal(path.dirname(reply), directory);
    assert.notEqual(directory, path.dirname(process.argv[1]));
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(schema).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(directory), ['focus-schema.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(schema)).required, ['version', 'title', 'summary', 'nodes']);
    const input = fs.readFileSync(0, 'utf8');
    const data = JSON.parse(input.split('\\n').at(-1));
    assert.equal(data.question, ${JSON.stringify(question)});
    assert.deepEqual(data.map.coverage, { filesAnalyzed: 207, filesSkipped: 3, incomplete: true, truncated: false });
    assert.equal(data.map.totalNodes, 243);
    assert.equal(data.map.nodes.length, 180);
    assert.equal(data.map.edges.length, 1);
    assert.equal(data.map.edges[0].confidence, 'inferred');
    assert.ok(data.map.nodes.some(node => node.id === 'file:webhook' && node.line === 10));
    assert.ok(data.map.nodes.some(node => node.id === 'file:store'));
    assert.ok(!input.includes('PRIVATE_') && Buffer.byteLength(input) < 50 * 1024);
    fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'observed-cwd'), directory);
    fs.writeFileSync(reply, JSON.stringify({ version: 1, title: ${JSON.stringify(title)}, summary: ${JSON.stringify(summary)},
      nodes: ['file:webhook', 'file:store'] }));
  `);
  const target = path.join(root, 'target');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'source.js'), 'PRIVATE_RAW_SOURCE');
  assert.deepEqual(await askCodexFocus(graph, question, { executable }), { title, summary, nodes: ['file:webhook', 'file:store'] });
  assert.deepEqual(await fs.readdir(target), ['source.js']);
  assert.equal(await fs.readFile(path.join(target, 'source.js'), 'utf8'), 'PRIVATE_RAW_SOURCE');
  await assert.rejects(fs.stat(await fs.readFile(path.join(root, 'observed-cwd'), 'utf8')), { code: 'ENOENT' });
});

test('rejects malformed, oversized, ungrounded, and linked replies', async t => {
  for (const [name, output] of [
    ['malformed JSON', "fs.writeFileSync(reply, 'PRIVATE_BAD_JSON')"],
    ['extra property', "save({ version: 1, title: 'bad', summary: '', nodes: ['component:api'], extra: true })"],
    ['invented ID', "save({ version: 1, title: 'bad', summary: '', nodes: ['invented'] })"],
    ['ID outside excerpt', "save({ version: 1, title: 'bad', summary: '', nodes: ['file:239'] })"],
    ['oversized reply', "fs.writeFileSync(reply, '0'.repeat(70 * 1024))"],
    ['symlinked reply', "fs.symlinkSync(process.argv[1], reply)"]
  ]) {
    await t.test(name, async caseTest => {
      const { executable } = await fixture(caseTest, `
        const fs = require('node:fs');
        const args = process.argv.slice(2);
        const reply = args[args.indexOf('--output-last-message') + 1];
        const save = value => fs.writeFileSync(reply, JSON.stringify(value));
        fs.readFileSync(0);
        ${output};
      `);
      await assert.rejects(askCodexFocus(graph, 'Explain webhook', { executable }), {
        message: 'Codex returned an invalid focus for this map. Try rephrasing your question.'
      });
    });
  }
});

test('reserves exact commit evidence and substitutes a verified citation when Codex misses it', async t => {
  const symbol = { id: 'file:webhook', label: 'handleWebhook', side: 'head', status: 'added', file: 'src/webhook.js', line: 10 };
  const selected = { ...graph,
    history: { head: 'c'.repeat(40), base: 'b'.repeat(40), comparison: 'first-parent' },
    changes: { files: [{ file: 'src/webhook.js', status: 'M', symbols: [symbol] }] } };
  const { executable } = await fixture(t, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const input = fs.readFileSync(0, 'utf8');
    const { map } = JSON.parse(input.split('\\n').at(-1));
    const args = process.argv.slice(2);
    const reply = args[args.indexOf('--output-last-message') + 1];
    assert.deepEqual(map.confirmedChangedSymbols, [{id:'file:webhook', label:'handleWebhook', status:'added', file:'src/webhook.js', line:10}]);
    assert.ok(map.nodes.some(node => node.id === 'file:webhook'));
    fs.writeFileSync(reply, JSON.stringify({version:1,title:'Unconfirmed',summary:'handleWebhook was added at src/webhook.js:100',nodes:['file:webhook']}));
  `);
  const focus = await askCodexFocus(selected, 'What changed in this commit?', { executable });
  assert.equal(focus.title, 'Confirmed Git evidence for cccccccc');
  assert.match(focus.summary, /handleWebhook as added at src\/webhook\.js:10/);
  assert.deepEqual(focus.nodes, ['file:webhook', 'component:api']);
});

test('includes bounded committed lines only when explaining a selected change', async t => {
  const { executable } = await fixture(t, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const input = JSON.parse(fs.readFileSync(0, 'utf8').split('\\n').at(-1));
    if (input.question === 'Explain these lines') {
      assert.equal(input.selectedChange.file, 'src/webhook.js');
      assert.deepEqual(input.selectedChange.hunks[0][0], { kind: 'after', after: 10, text: 'return answer;' });
      assert.ok(input.selectedChange.truncated);
      assert.ok(Buffer.byteLength(JSON.stringify(input.selectedChange)) <= 6144);
    } else assert.equal(input.selectedChange, undefined);
    fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
      version: 1, title: 'Webhook', summary: 'The selected evidence describes the webhook.', nodes: ['file:webhook']
    }));
  `);
  const preview = { file: 'src/webhook.js', hunks: [{ lines: [
    { kind: 'context', oldLine: 9, newLine: 9, text: 'x'.repeat(7000) },
    { kind: 'after', newLine: 10, text: 'return answer;' },
    { kind: 'after', newLine: 11, text: 'x'.repeat(7000) }
  ] }] };
  await askCodexFocus(graph, 'Explain these lines', { executable, preview });
  await askCodexFocus(graph, 'Explain webhook', { executable });
});

test('a removed symbol explanation does not require a citation to a changed sibling', async t => {
  const selected = { ...graph, history: { head: 'c'.repeat(40), base: 'b'.repeat(40) }, changes: { files: [
    { file: 'src/webhook.js', status: 'M', symbols: [
      { id: 'file:webhook', label: 'handleWebhook', side: 'head', status: 'modified', file: 'src/webhook.js', line: 10 }
    ] }
  ] } };
  const preview = { file: 'src/webhook.js', symbol: { id: 'deleted:hook', label: 'oldHook', side: 'baseline' },
    hunks: [{ lines: [{ kind: 'before', oldLine: 1, text: 'function oldHook() {}' }] }] };
  const { executable } = await fixture(t, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const input = JSON.parse(fs.readFileSync(0, 'utf8').split('\\n').at(-1));
    assert.deepEqual(input.map.confirmedChangedSymbols, []);
    assert.equal(input.selectedChange.symbol, 'oldHook');
    fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
      version: 1, title: 'Removed helper', summary: 'The selected diff removes oldHook.', nodes: ['file:webhook']
    }));
  `);
  assert.equal((await askCodexFocus(selected, 'What behavior was removed?', { executable, preview })).title, 'Removed helper');
});

test('resumes only the explicitly selected workspace session and verifies its ID', async t => {
  const sessionId = '01ab0000-0000-7000-8000-0123456789ab';
  const { executable, root } = await fixture(t, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    assert.ok(args.includes('--json'));
    assert.ok(!args.includes('--ephemeral'));
    assert.deepEqual(args.slice(-3), ['resume', '${sessionId}', '-']);
    assert.equal(args[args.indexOf('--cd')+1], require('node:path').dirname(process.argv[1]));
    const prompt = fs.readFileSync(0, 'utf8');
    assert.match(prompt, /use the actual earlier messages from this same chat/);
    const { question } = JSON.parse(prompt.split('\\n').at(-1));
    console.log(JSON.stringify({type:'thread.started',thread_id:question.includes('mismatch') ? 'different' : '${sessionId}'}));
    fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
      version: 1, title: 'Continued thread', summary: 'Existing conversation response.', nodes: ['file:webhook']
    }));
  `);
  const options = { executable, workspaceRoot: root, sessionId };
  assert.equal((await askCodexFocus(graph, 'Explain webhook', options)).title, 'Continued thread');
  await assert.rejects(askCodexFocus(graph, 'Explain webhook mismatch', options), /did not confirm/);
  await assert.rejects(askCodexFocus(graph, 'Explain webhook', { ...options, sessionId: '--last' }), /current workspace/);
});

test('returns fixed errors on missing CLI and failed authentication', async t => {
  const { root, executable } = await fixture(t, `
    console.error('401 Unauthorized PRIVATE_AUTH_DIAGNOSTIC');
    process.exitCode = 1;
  `);
  await assert.rejects(askCodexFocus(graph, 'Explain webhook', { executable }), {
    message: 'Codex authentication failed. Check your CLI sign-in with codex login status.'
  });
  await assert.rejects(askCodexFocus(graph, 'Explain webhook', { executable: path.join(root, 'missing') }), /configured executable/);
});

test('stops at the time limit or when the caller cancels', async t => {
  const { executable } = await fixture(t, 'setInterval(() => {}, 1000);');
  await assert.rejects(askCodexFocus(graph, 'Explain webhook', { executable, timeoutMs: 60 }), /time limit/);
  const controller = new AbortController();
  const promise = askCodexFocus(graph, 'Explain webhook', { executable, signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 70);
  t.after(() => clearTimeout(timer));
  await assert.rejects(promise, /cancelled/);
});
