const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { askArchitecture } = require('../src/codex-view.cjs');

test('does not resume a chat whose visibility changed while the question was being entered', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'architecture-codex-recheck-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'fake-codex');
  const marker = path.join(root, 'resume-requested');
  await fs.writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const root = path.dirname(process.argv[1]);
if (process.argv[2] !== 'app-server') {
  fs.writeFileSync(path.join(root, 'resume-requested'), 'unexpected');
  process.exit(1);
}
const seen = path.join(root, 'listed');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') console.log(JSON.stringify({ id: message.id, result: { userAgent: 'Codex Desktop/0.169.1' } }));
  if (message.method === 'thread/list') {
    const data = fs.existsSync(seen) ? [] : [{ id: '01ab0000-0000-7000-8000-0123456789ab', cwd: root, updatedAt: 1 }];
    fs.writeFileSync(seen, 'listed');
    console.log(JSON.stringify({ id: message.id, result: { data } }));
  }
});`, { mode: 0o700 });
  const vscode = {
    workspace: { getConfiguration: () => ({ get: () => executable }) },
    ProgressLocation: { Notification: 1 },
    window: {
      showQuickPick: async sessions => sessions[0],
      showInputBox: async () => 'Explain the selected revision.',
      withProgress: async (_options, run) => run({}, { onCancellationRequested: () => ({ dispose() {} }) })
    }
  };
  await assert.rejects(askArchitecture(vscode, {}, new AbortController(), undefined, undefined, root), /no longer available/);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
});

test('the selected claude engine reaches the ask flow, names itself and skips saved Codex chats', async () => {
  const titles = [];
  const calls = [];
  const vscode = {
    workspace: { getConfiguration: () => ({ get: () => { throw new Error('the Codex setting must not be read'); } }) },
    ProgressLocation: { Notification: 1 },
    window: {
      showQuickPick: async () => { throw new Error('no chat picker for Claude'); },
      showInputBox: async options => { titles.push(options.title, options.prompt); return 'Where does search start?'; },
      withProgress: async (options, run) => { titles.push(options.title); return run({}, { onCancellationRequested: () => ({ dispose() {} }), isCancellationRequested: false }); }
    }
  };
  const graph = { nodes: [{ id: 'a', label: 'Search', kind: 'component' }], edges: [] };
  const run = async (engine, prompt, options) => {
    calls.push({ engine, executable: options.executable });
    return { nodes: ['a'], version: 1, title: 'Search', summary: 'Starts here.' };
  };
  const focus = await askArchitecture(vscode, graph, new AbortController(), undefined, undefined, '/work',
    { engine: 'claude', executable: '/bin/claude', run });
  assert.deepEqual(focus, { title: 'Search', summary: 'Starts here.', nodes: ['a'] });
  assert.deepEqual(calls, [{ engine: 'claude', executable: '/bin/claude' }]);
  assert.equal(titles[0], 'Ask Claude about this architecture');
  assert.match(titles[1], /^Claude receives the question/);
  assert.equal(titles[2], 'Claude is exploring the architecture');
});
