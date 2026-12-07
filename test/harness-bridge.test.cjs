const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { attachHarnessDraft, buildHarnessPacket, chatTargets } = require('../src/harness-bridge.cjs');

const revision = 'a'.repeat(40);
const base = 'b'.repeat(40);
const fingerprint = 'c'.repeat(64);
const graph = {
  revision, fingerprint,
  nodes: [{ id: 'symbol:route', label: 'route', kind: 'function', file: 'src/routes.js', line: 12,
    source: 'unrequested source contents' }],
  changes: { commit: base, files: [{ symbols: [{ id: 'symbol:route', label: 'route', file: 'src/routes.js', line: 12,
    status: 'added', side: 'head' }] }] }
};
const options = { root: '/work/project', cliPath: "/tool's/bin/assessment.cjs", nodeIds: ['symbol:route'] };

test('builds an evidence packet pinned to the selected comparison and node IDs', () => {
  const selected = { ...graph, history: { head: revision, base, comparison: 'merge-parent' } };
  const packet = buildHarnessPacket(selected, 'How did routing change?', options);
  const command = "node '/tool'\\''s/bin/assessment.cjs'";
  const flags = `--revision '${revision}' --parent '${base}'`;
  assert.ok(packet.includes(`${command} snapshot '/work/project' ${flags}`));
  assert.ok(packet.includes(`${command} focus '/work/project' 'FOCUS_DRAFT_JSON' ${flags}`));
  assert.ok(packet.includes(fingerprint));
  assert.ok(packet.includes('.architecture-assessment/history-view.json'));
  assert.ok(packet.includes('"id": "symbol:route"'));
  assert.ok(packet.includes('"line": 12'));
  assert.ok(packet.includes('"side": "head"'));
  assert.ok(!packet.includes('unrequested source contents'));
  assert.ok(!buildHarnessPacket({ ...selected, history: { ...selected.history, comparison: 'first-parent' } },
    'How did routing change?', options).includes('--base'));
});

test('pins a working graph to its resolved baseline and CodeBoarding export', () => {
  const packet = buildHarnessPacket(graph, 'Inspect routing', { ...options, base: 'branch', importFile: '/tmp/analysis.json' });
  const flags = `--base '${base}' --codeboarding '/tmp/analysis.json'`;
  assert.ok(packet.includes(`snapshot '/work/project' ${flags}`));
  assert.ok(packet.includes(`focus '/work/project' 'FOCUS_DRAFT_JSON' ${flags}`));
  assert.ok(packet.includes('.architecture-assessment/view.json'));
  assert.ok(!packet.includes('--revision'));
  assert.throws(() => buildHarnessPacket(graph, 'Inspect routing', { ...options, nodeIds: ['unknown'] }), /current architecture view/);
});

function editorDouble({ installed = true, otherEditor = false, onOpen, extensions = ['openai.chatgpt'] } = {}) {
  const actions = [];
  const vscode = {
    extensions: { getExtension(id) { return installed && extensions.includes(id); } },
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    Range: class {
      constructor(start, end) { Object.assign(this, { start, end }); }
      isEqual(other) { return this.start === other.start && this.end === other.end; }
    },
    workspace: {
      async openTextDocument(uri) {
        actions.push(['open', uri]);
        onOpen?.();
        return { uri, positionAt: offset => offset };
      }
    },
    window: {
      async showTextDocument(document, { selection }) {
        actions.push(['select', document.uri, selection]);
        this.activeTextEditor = { document: otherEditor ? {} : document, selection };
      }
    },
    commands: { async executeCommand(...args) { actions.push(args); } }
  };
  return { vscode, actions };
}

test('attaches only the generated, private file and keeps it for the Codex composer', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-bridge-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { vscode, actions } = editorDouble();
  const packet = buildHarnessPacket(graph, 'Inspect routing', options);
  assert.equal(await attachHarnessDraft(vscode, packet, root), true);
  const [open, select, command] = actions;
  assert.equal(open[1].scheme, 'file');
  const file = open[1].fsPath;
  assert.ok(path.relative(root, file).startsWith('harness-drafts' + path.sep));
  assert.equal(await fs.readFile(file, 'utf8'), packet);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o400);
  assert.deepEqual({ ...select[2] }, { start: 0, end: packet.length });
  assert.deepEqual(command, ['chatgpt.addToThread']);
});

test('does not attach an unrelated editor or a graph that changed during the handoff', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-bridge-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packet = buildHarnessPacket(graph, 'Inspect routing', options);
  const missing = editorDouble({ installed: false });
  assert.equal(await attachHarnessDraft(missing.vscode, packet, root), false);
  assert.deepEqual(await fs.readdir(root), []);
  let current = true;
  const stale = editorDouble({ onOpen: () => { current = false; } });
  assert.equal(await attachHarnessDraft(stale.vscode, packet, root, { isCurrent: () => current }), false);
  assert.equal(stale.actions.length, 1);
  const other = editorDouble({ otherEditor: true });
  assert.equal(await attachHarnessDraft(other.vscode, packet, root), false);
  assert.deepEqual(other.actions.map(([type]) => type), ['open', 'select']);
  assert.deepEqual(await fs.readdir(path.join(root, 'harness-drafts')), []);
});

test('with only Claude Code installed, the request goes to the Claude Code chat', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-bridge-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { vscode, actions } = editorDouble({ extensions: ['anthropic.claude-code'] });
  assert.equal(await attachHarnessDraft(vscode, 'Explain this level.', root), true);
  assert.deepEqual(actions.at(-1), ['claude-vscode.addToChat']);
});

test('chat targets list installed agents, Claude Code first unless the connected agent is Codex', () => {
  const both = editorDouble({ extensions: ['anthropic.claude-code', 'openai.chatgpt'] }).vscode;
  assert.deepEqual(chatTargets(both).map(target => target.id), ['claude', 'codex']);
  assert.deepEqual(chatTargets(both, 'codex-mcp-client').map(target => target.id), ['codex', 'claude']);
  assert.deepEqual(chatTargets(both, 'claude-code').map(target => target.id), ['claude', 'codex']);
  assert.deepEqual(chatTargets(editorDouble({ extensions: [] }).vscode), []);
  assert.deepEqual(chatTargets(both)[0], { id: 'claude', name: 'Claude Code', extension: 'anthropic.claude-code',
    command: 'claude-vscode.addToChat' });
});
