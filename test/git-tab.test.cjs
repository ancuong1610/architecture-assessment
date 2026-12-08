const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createGitTab } = require('../src/git-tab.cjs');
const { historyDocuments } = require('../src/history-view.cjs');
const { localGit } = require('../src/architecture-history.cjs');
const { GIT_FOCUS_FILE, SUMMARY_FILE, writeBranchArtifact } = require('../src/branch-summary.cjs');
const { overlayClasses } = require('../media/architecture-view.js');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');

function mount(t, root, onShowArchitecture) {
  const messages = [];
  const commands = [];
  const sources = [];
  const confirms = [];
  const progress = [];
  let cancellation;
  const fake = {
    approve: undefined,
    settings: {},
    cancel: () => cancellation?.(),
    messages, commands, sources, confirms, progress
  };
  const vscode = {
    ViewColumn: { Beside: 2 },
    ProgressLocation: { Notification: 15 },
    Uri: { from: uri => uri },
    Position: class { constructor(line) { this.line = line; } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    commands: { executeCommand: (id, left, right) => commands.push({
      id, left, right, before: historyDocuments.get(left.query), after: historyDocuments.get(right.query)
    }) },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: (key, fallback) => fake.settings[key] ?? fallback }),
      openTextDocument: uri => ({ uri, lineCount: 20, content: historyDocuments.get(uri.query) })
    },
    window: {
      showWarningMessage: (message, options, ...buttons) => {
        confirms.push({ message, options, buttons });
        return fake.approve;
      },
      withProgress: (options, task) => {
        progress.push(options);
        return task({}, { onCancellationRequested: fn => {
          cancellation = fn;
          return { dispose() { cancellation = undefined; } };
        } });
      },
      showTextDocument: (doc, options) => sources.push({ doc, options })
    }
  };
  const panel = { webview: { postMessage: message => messages.push(message) } };
  const tab = createGitTab({ root, panel, vscode, onShowArchitecture });
  t.after(() => tab.dispose());
  return Object.assign(fake, tab);
}

const ref = name => 'refs/heads/' + name;
const branchA = ref(EXPECTED.a.branch);
const branchB = ref(EXPECTED.b.branch);

test('the architecture handoff uses the merge base of the pinned two-dot comparison', async t => {
  const { root, commits } = await createCompareRepo(t);
  const opened = [];
  const { receive, messages } = mount(t, root, (pair, { signal }) => opened.push({ ...pair, signal }));
  await receive({ type: 'git-compare', branch: branchA, target: branchB, mode: 'two-dot' });
  const comparison = messages.at(-1).data;
  assert.equal(comparison.base, commits.b);
  assert.equal(comparison.architectureMapAvailable, true);
  await receive({ type: 'git-show-architecture', base: commits.main, head: commits.a });
  assert.equal(messages.at(-1).type, 'git-error');
  assert.equal(opened.length, 0);
  await receive({ type: 'git-show-architecture', base: comparison.base, head: comparison.head });
  assert.equal(messages.at(-1).type, 'git-architecture-ready');
  assert.deepEqual(opened.map(({ base, head, signal }) => [base, head, signal.aborted]), [[commits.main, commits.a, false]]);
});

test('only known refs and the latest comparison commits and paths can open Git documents', async t => {
  const { root, commits } = await createCompareRepo(t);
  const { receive, messages, commands, sources } = mount(t, root);
  await receive({ type: 'git-compare', branch: 'HEAD~1' });
  assert.equal(messages.at(-1).type, 'git-error');
  assert.match(messages.at(-1).message, /available Git references/);
  await receive({ type: 'git-compare', branch: branchA, other: commits.b });
  assert.equal(messages.at(-1).type, 'git-error');

  await receive({ type: 'git-compare', branch: branchA });
  assert.equal(messages.at(-1).type, 'git-compare-result', messages.at(-1).message);
  const { base, head, diff, overlay } = messages.at(-1).data;
  assert.equal(base, commits.main);
  assert.equal(head, commits.a);
  assert.equal(overlay.flows.filter(flow => flow.status === 'added').length, 2);
  assert.equal(diff.summary.openAt, null);

  const file = 'backend/src/cct/api/bookings.py';
  await receive({ type: 'git-open-diff', file, base, head: commits.b });
  assert.equal(messages.at(-1).type, 'git-error');
  await receive({ type: 'git-open-diff', file: 'README.md', base, head });
  assert.equal(messages.at(-1).type, 'git-error');
  assert.equal(commands.length, 0);
  await receive({ type: 'git-open-diff', file, base, head });
  assert.equal(commands[0].id, 'vscode.diff');
  assert.equal(commands[0].before, '');
  assert.match(commands[0].after, /def create_booking/);
  await receive({ type: 'open-code', path: file, line: 6, commit: commits.b });
  assert.equal(messages.at(-1).type, 'git-error');
  await receive({ type: 'open-code', path: file, line: 6, commit: head });
  assert.equal(sources[0].options.selection.start.line, 5);
  assert.match(sources[0].doc.content, /def create_booking/);

  await receive({ type: 'git-compare', branch: branchA, other: branchB, mode: 'two-dot' });
  const result = messages.at(-1);
  assert.equal(result.type, 'git-compare-result');
  assert.equal(result.data.mode, 'three-dot');
  assert.equal(result.data.base, commits.main);
  assert.equal(result.data.head, commits.b);
  await receive({ type: 'git-open-diff', file, base, head });
  assert.equal(messages.at(-1).type, 'git-error');
  assert.equal(commands.length, 1);
});

test('deleted sides are empty and moved files open at both committed paths', async t => {
  const { root, commits } = await createCompareRepo(t);
  const { receive, messages, commands } = mount(t, root);
  const old = EXPECTED.d.from + '/llm.py';
  const moved = EXPECTED.d.to + '/llm.py';
  await receive({ type: 'git-compare', branch: ref(EXPECTED.d.branch) });
  assert.equal(messages.at(-1).type, 'git-compare-result');
  await receive({ type: 'git-open-diff', base: commits.main, head: commits.d, file: moved });
  assert.equal(commands[0].left.path, '/' + old);
  assert.equal(commands[0].right.path, '/' + moved);
  assert.match(commands[0].before, /import ollama/);
  assert.equal(commands[0].before, commands[0].after);

  await localGit(root, ['switch', '-c', 'delete', 'main']);
  await localGit(root, ['rm', 'docs/system.md']);
  await localGit(root, ['-c', 'commit.gpgSign=false', 'commit', '-m', 'Delete an unowned document']);
  await receive({ type: 'git-compare', branch: ref('delete') });
  const result = messages.at(-1);
  assert.equal(result.type, 'git-compare-result', result.message);
  assert.deepEqual(result.data.files, [{ path: 'docs/system.md', status: 'D', add: 0, del: 1 }]);
  await receive({ type: 'git-open-diff', base: result.data.base, head: result.data.head, file: 'docs/system.md' });
  assert.match(commands[1].before, /owns the advisor API/);
  assert.equal(commands[1].after, '');
});

test('Fetch opens a modal and starts only after confirmation', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  // Fetch from a local file remote so the success and refresh paths require no network.
  await localGit(root, ['remote', 'add', 'origin', root]);
  const trackingRef = 'refs/remotes/origin/main';
  await view.receive({ type: 'git-fetch' });
  assert.equal(view.confirms[0].options.modal, true);
  assert.deepEqual(view.confirms[0].buttons, ['Fetch']);
  assert.equal(view.messages.at(-1).type, 'git-cancelled');
  assert.equal(view.progress.length, 0);
  await assert.rejects(localGit(root, ['show-ref', '--verify', trackingRef]));

  view.approve = 'Fetch';
  await view.receive({ type: 'git-fetch' });
  assert.equal(view.progress[0].cancellable, true);
  assert.match(await localGit(root, ['show-ref', '--verify', trackingRef]), /refs\/remotes\/origin\/main/);
  assert.equal(view.messages.at(-1).type, 'git-graph-result', view.messages.at(-1).message);
  assert.ok(view.messages.at(-1).data.branches.some(row => row.ref === branchA));
  assert.ok(view.messages.at(-1).data.branches.some(row => row.ref === trackingRef), 'the fetched branch is drawn');
});

test('the Git graph is read on request, without a progress notification', async t => {
  const { root, commits } = await createCompareRepo(t);
  const view = mount(t, root);
  await view.receive({ type: 'git-graph' });
  const { type, data } = view.messages.at(-1);
  assert.equal(type, 'git-graph-result');
  assert.equal(view.progress.length, 0);
  assert.equal(data.branches[0].label, 'main');
  assert.equal(data.commits.length, 5);
  assert.ok(data.commits.some(commit => commit.sha === commits.a));
});

test('a comparison carries what the side-by-side panes need: base boxes and the commit counts', async t => {
  const { root, commits } = await createCompareRepo(t);
  const view = mount(t, root);
  await view.receive({ type: 'git-compare', branch: ref('main'), other: branchA });
  const { data } = view.messages.at(-1);
  assert.equal(data.base, commits.main);
  assert.equal(data.head, commits.a);
  assert.equal(data.fork, commits.main);
  assert.deepEqual([data.ahead, data.behind], [1, 0]);
  assert.ok(data.baseNodes.length > 0);
  for (const node of data.baseNodes) {
    assert.deepEqual(Object.keys(node).sort(), ['children', 'id', 'kind', 'level', 'role', 'title']);
  }
  assert.ok(data.baseNodes.some(node => node.level === 0));
  // Branch a forks off main, which has moved on: main's own newer commits count as "behind".
  await view.receive({ type: 'git-compare', branch: branchB, other: branchA });
  assert.deepEqual([view.messages.at(-1).data.ahead, view.messages.at(-1).data.behind], [1, 1]);
});

test('comparison includes commit-local test names alongside the tests-only claim', async t => {
  const { root } = await createCompareRepo(t);
  const { receive, messages } = mount(t, root);
  await receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const result = messages.at(-1);
  assert.equal(result.type, 'git-compare-result', result.message);
  const box = result.data.diff.boxes.find(box => box.id === 'box:backend/tests/test_api.py');
  assert.equal(result.data.overlay.boxes[box.id].text, 'tests only');
  assert.deepEqual(box.behaviours.added, [
    { text: 'test_advisor_handles_empty_question', test: 'backend/tests/test_api.py::test_advisor_handles_empty_question' }
  ]);
  assert.deepEqual(box.behaviours.removed, []);
});

test('comparison omits test-only Compose arrows and labels recipe-only boxes', async t => {
  const { root } = await createCompareRepo(t);
  const branch = 'test/compose-fixture';
  const file = 'tests/compose.yaml';
  await localGit(root, ['switch', '-c', branch]);
  await fs.mkdir(path.join(root, 'tests'));
  await fs.writeFile(path.join(root, file),
    'services:\n  fixture:\n    build: ../backend\n    depends_on: [redis]\n  redis:\n    image: redis:7\n');
  await localGit(root, ['add', '--', file]);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'Add test Compose fixture']);
  const { receive, messages } = mount(t, root);
  await receive({ type: 'git-compare', branch: ref(branch) });
  const result = messages.at(-1);
  assert.equal(result.type, 'git-compare-result', result.message);
  const { diff, model, overlay } = result.data;
  const redis = 'box:@runtime/redis';
  assert.equal(diff.summary.testOnlyFlows, 1);
  assert.ok(!diff.flows.some(flow => flow.to === redis));
  assert.ok(!model.edges.some(edge => edge.to === redis));
  assert.equal(overlay.boxes[redis].status, 'added');
  assert.equal(overlay.boxes[redis].text, 'tests only');
});

test('Git focus replays the original comparison and refuses a moved ref', async t => {
  const { root, commits } = await createCompareRepo(t);
  const { focus, messages } = mount(t, root);
  const draft = { version: 1, view: 'git', action: 'focus', branch: branchA, target: ref('main'), mode: 'two-dot',
    nodes: ['box:backend/src/cct/api/bookings.py'], base: commits.main, head: commits.a, publishedAt: Date.now() };
  await writeBranchArtifact(root, GIT_FOCUS_FILE, draft);
  await focus();
  assert.deepEqual(messages.map(message => message.type), ['git-focus-start', 'git-compare-result'], messages.at(-1)?.message);
  assert.equal(messages.at(-1).data.focusId, draft.nodes[0]);
  await focus();
  assert.equal(messages.length, 2);

  await localGit(root, ['branch', '-f', EXPECTED.a.branch, commits.b]);
  await writeBranchArtifact(root, GIT_FOCUS_FILE, { ...draft, publishedAt: draft.publishedAt + 1 });
  await focus();
  assert.equal(messages.at(-1).type, 'git-error');
  assert.match(messages.at(-1).message, /comparison has changed/);
});

test('summary CLI uses the configured engine, gates launch on consent and sends test names without code', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  const executable = path.join(root, 'fake-claude');
  const observed = path.join(root, 'observed-prompt.txt');
  const branch = ref(EXPECTED.c.branch);
  const id = 'box:backend/tests/test_api.py';
  await fs.writeFile(executable, `#!${process.execPath}\n` +
    `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(observed)}, fs.readFileSync(0));\n` +
    `const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);\n` +
    `if (!schema.properties.sentences) process.exit(2);\n` +
    `console.log(JSON.stringify({structured_output: {sentences: [{text: 'Adds advisor coverage.', refs: [${JSON.stringify(id)}]}]}}));\n`,
  { mode: 0o700 });
  view.settings.claimsEngine = 'claude';
  view.settings.claudeExecutable = executable;
  await view.receive({ type: 'git-compare', branch });
  const { base, head, summaryOptions } = view.messages.at(-1).data;
  assert.deepEqual(summaryOptions, { cli: true });
  const message = { type: 'git-summarise', base, head, includeCode: false };
  await view.receive(message);
  assert.equal(view.messages.at(-1).state, 'idle');
  assert.match(view.confirms[0].options.detail, /Engine: claude\nRequest size: [\d,]+ bytes\nIncludes code excerpts: No/);
  await assert.rejects(fs.stat(observed), { code: 'ENOENT' });
  view.approve = 'Summarise';
  await view.receive(message);
  const prompt = await fs.readFile(observed, 'utf8');
  assert.match(prompt, /test_advisor_handles_empty_question/);
  assert.match(prompt, /Add advisor and dashboard tests/);
  assert.doesNotMatch(prompt, /Git diff excerpts|diff --git|@@/);
  assert.deepEqual(view.messages.at(-1), { type: 'git-summary-status', state: 'ready', base, head, runId: undefined,
    sentences: [{ text: 'Adds advisor coverage.', refs: [id], ai: true }], dropped: 0 });
});

test('cancelling a compare settles without a stale result', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  const pending = view.receive({ type: 'git-compare', branch: branchA });
  view.cancel();
  await pending;
  assert.deepEqual(view.messages, [{ type: 'git-cancelled', operation: 'git-compare' }]);
});

test('progress cancellation settles while an in-flight overview stage finishes', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  const bin = path.join(root, '.fake-bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'gh'), [
    '#!/bin/sh', 'touch .gh-started',
    'for attempt in $(seq 200); do [ -f .gh-release ] && break; sleep 0.02; done',
    "printf '[]\\n'", 'touch .gh-done'
  ].join('\n') + '\n', { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
  const waitFor = async file => {
    for (let i = 0; i < 250; i++) {
      if (await fs.stat(path.join(root, file)).then(() => true, () => false)) return;
      await delay(20);
    }
    assert.fail(file + ' was not created');
  };
  const pending = view.receive({ type: 'git-overview' });
  try {
    await waitFor('.gh-started');
    view.cancel();
    await pending;
    assert.deepEqual(view.messages, [{ type: 'git-cancelled', operation: 'git-overview' }]);
    await assert.rejects(fs.stat(path.join(root, '.gh-done')), { code: 'ENOENT' });
  } finally {
    await fs.writeFile(path.join(root, '.gh-release'), '');
  }
  await waitFor('.gh-done');
  assert.deepEqual(view.messages, [{ type: 'git-cancelled', operation: 'git-overview' }]);
});

test('box overlay classes map the supported statuses without adding classes to unchanged cards', () => {
  for (const status of ['added', 'removed', 'moved', 'changed', 'affected', 'unanalysed']) {
    assert.deepEqual(overlayClasses({ status }), ['chg-' + status]);
  }
  for (const change of [null, undefined, { status: 'unchanged' }, { status: 'unexpected' }]) {
    assert.deepEqual(overlayClasses(change), []);
  }
});

test('"Summarise this branch" runs the CLI; a missing CLI says so', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  view.settings.claudeExecutable = '/missing/claude';
  view.settings.codexExecutable = '/missing/codex';
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  assert.deepEqual(view.messages.at(-1).data.summaryOptions, { cli: false });
  const { base, head } = view.messages.at(-1).data;
  await view.receive({ type: 'git-summarise', base, head, includeCode: false });
  assert.equal(view.messages.at(-1).state, 'error');
  assert.match(view.messages.at(-1).message, /Install or sign in to the Codex or Claude CLI/);
  await view.receive({ type: 'git-summary-agent', base, head });
  assert.equal(view.messages.at(-1).type, 'git-error', 'the agent request no longer exists');
});

test('git-summary-cancel stops a summary that waits for the consent dialog, and nothing runs afterwards', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  view.settings.claudeExecutable = process.execPath;
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const { base, head } = view.messages.at(-1).data;
  assert.deepEqual(view.messages.at(-1).data.summaryOptions, { cli: true });
  let answer;
  view.approve = new Promise(resolve => { answer = resolve; });
  const running = view.receive({ type: 'git-summarise', base, head, includeCode: false });
  while (!view.confirms.length) await delay(5);
  await view.receive({ type: 'git-summary-cancel' });
  answer('Summarise');
  await running;
  assert.deepEqual(view.messages.filter(message => message.type === 'git-summary-status'), []);
  // A new request can start right away; the cancelled one does not block it.
  view.approve = undefined;
  await view.receive({ type: 'git-summarise', base, head, includeCode: false });
  assert.equal(view.confirms.length, 2);
});

test('a summary the coding agent posted through MCP for this comparison shows in the tab', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const { data } = view.messages.at(-1);
  assert.equal(view.messages.filter(message => message.type === 'git-summary-status').length, 0);
  const id = data.diff.boxes.find(box => box.status !== 'unchanged').id;
  await writeBranchArtifact(root, SUMMARY_FILE, { branch: data.branch, base: data.base, head: data.head, comparedAt: Date.now(),
    sentences: [{ text: 'Adds tests.', refs: [id] }] });
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const status = view.messages.at(-1);
  assert.deepEqual([status.type, status.state, status.base, status.head, status.posted], ['git-summary-status', 'ready', data.base, data.head, true]);
  assert.deepEqual(status.sentences, [{ text: 'Adds tests.', refs: [id], ai: true }]);
});

test('every summary status echoes the runId of its request; a posted summary has posted: true and no runId', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  view.settings.claudeExecutable = process.execPath;
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const { base, head } = view.messages.at(-1).data;
  await view.receive({ type: 'git-summarise', base, head, includeCode: false, runId: 7 });
  const statuses = view.messages.filter(message => message.type === 'git-summary-status');
  assert.ok(statuses.length > 0);
  for (const status of statuses) assert.equal(status.runId, 7);
  const { data } = view.messages.find(message => message.type === 'git-compare-result');
  const id = data.diff.boxes.find(box => box.status !== 'unchanged').id;
  await writeBranchArtifact(root, SUMMARY_FILE, { branch: data.branch, base, head, comparedAt: Date.now(), sentences: [{ text: 'Adds tests.', refs: [id] }] });
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const posted = view.messages.at(-1);
  assert.equal(posted.posted, true);
  assert.equal('runId' in posted, false);
});

test('a posted summary does not overwrite a CLI summary the user started meanwhile', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  view.settings.claudeExecutable = process.execPath;
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const { data } = view.messages.at(-1);
  const id = data.diff.boxes.find(box => box.status !== 'unchanged').id;
  await writeBranchArtifact(root, SUMMARY_FILE, { branch: data.branch, base: data.base, head: data.head, comparedAt: Date.now(),
    sentences: [{ text: 'Adds tests.', refs: [id] }] });
  view.messages.length = 0;
  view.approve = new Promise(() => {});
  // The posted summary is still being read when the comparison appears; the user starts the CLI right then.
  const push = view.messages.push.bind(view.messages);
  view.messages.push = message => {
    const length = push(message);
    if (message.type === 'git-compare-result') void view.receive({ type: 'git-summarise', base: data.base, head: data.head, includeCode: false, runId: 3 });
    return length;
  };
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  assert.deepEqual(view.messages.filter(message => message.posted), []);
});

test('a tips comparison summarises the commits of both sides, not only the right one', async t => {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  const executable = path.join(root, 'fake-claude');
  const observed = path.join(root, 'observed-prompt.txt');
  await fs.writeFile(executable, `#!${process.execPath}\n` +
    `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(observed)}, fs.readFileSync(0));\n` +
    `console.log(JSON.stringify({structured_output: {sentences: []}}));\n`, { mode: 0o700 });
  view.settings.claimsEngine = 'claude';
  view.settings.claudeExecutable = executable;
  view.approve = 'Summarise';
  await view.receive({ type: 'git-compare', branch: branchA, other: ref(EXPECTED.c.branch), mode: 'tips' });
  const { base, head, mode } = view.messages.at(-1).data;
  assert.equal(mode, 'tips');
  await view.receive({ type: 'git-summarise', base, head, includeCode: false, runId: 1 });
  const prompt = await fs.readFile(observed, 'utf8');
  assert.match(prompt, /Add advisor and dashboard tests/);
  assert.match(prompt, /Add booking route, customer call and Neo4j query/);
  // Each subject says which side it is on: < left, > right.
  const side = subject => prompt.match(new RegExp('([<>]) ' + subject))?.[1];
  assert.deepEqual([side('Add advisor and dashboard tests'), side('Add booking route, customer call and Neo4j query')].sort(), ['<', '>']);
});

test('the Git tab compares the two branch tips, so swapping left and right reverses the change', async t => {
  const { root, commits } = await createCompareRepo(t);
  const view = mount(t, root);
  await view.receive({ type: 'git-compare', branch: ref('main'), other: branchA, mode: 'tips' });
  const forward = view.messages.at(-1).data;
  await view.receive({ type: 'git-compare', branch: branchA, other: ref('main'), mode: 'tips' });
  const backward = view.messages.at(-1).data;
  assert.deepEqual([forward.base, forward.head, forward.mode], [commits.main, commits.a, 'tips']);
  assert.deepEqual([backward.base, backward.head, backward.mode], [commits.a, commits.main, 'tips']);
  assert.deepEqual([forward.ahead, forward.behind], [1, 0]);
  assert.deepEqual([backward.ahead, backward.behind], [0, 1]);
  const flow = data => data.overlay.flows.find(item => item.kind === 'db');
  assert.deepEqual([flow(forward).status, flow(backward).status], ['added', 'removed']);
  assert.equal(forward.ghostNodes.length, 0);
});

async function forecastView(t) {
  const { root } = await createCompareRepo(t);
  const view = mount(t, root);
  const executable = path.join(root, 'fake-claude');
  await fs.writeFile(executable, `#!${process.execPath}\n` +
    `const schema = JSON.parse(process.argv[process.argv.indexOf('--json-schema') + 1]);\n` +
    `if (!schema.properties.boxes) process.exit(2);\n` +
    `require('node:fs').readFileSync(0);\n` +
    `console.log(JSON.stringify({structured_output: {boxes: [], arrows: []}}));\n`, { mode: 0o700 });
  view.settings.claimsEngine = 'claude';
  view.settings.claudeExecutable = executable;
  await view.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const { base, head } = view.messages.at(-1).data;
  const statuses = () => view.messages.filter(message => message.type === 'git-forecast-status');
  return { root, view, base, head, statuses };
}

test('a baseline forecast runs without consent, echoes its runId and is stored', async t => {
  const { root, view, base, head, statuses } = await forecastView(t);
  await view.receive({ type: 'git-forecast', base, head, method: 'baseline', runId: 4 });
  assert.deepEqual(statuses().map(status => status.state), ['preparing', 'ready']);
  for (const status of statuses()) assert.deepEqual([status.runId, status.base, status.head, status.method], [4, base, head, 'baseline']);
  const ready = statuses().at(-1);
  assert.ok(ready.forecast.boxes.length > 0);
  assert.ok(Array.isArray(ready.dropped));
  assert.equal(view.confirms.length, 0);
  const stored = await fs.readdir(path.join(root, '.architecture-assessment', 'forecasts'));
  assert.equal(stored.length, 1);
});

test('a forecast for another comparison is ignored', async t => {
  const { view, base, statuses } = await forecastView(t);
  await view.receive({ type: 'git-forecast', base, head: base, method: 'baseline', runId: 1 });
  assert.deepEqual(statuses(), []);
});

test('the llm forecast waits for consent, then shows running with a clock and the result', async t => {
  const { view, base, head, statuses } = await forecastView(t);
  await view.receive({ type: 'git-forecast', base, head, method: 'llm', runId: 2 });
  assert.equal(statuses().at(-1).state, 'idle', 'declining the dialog runs nothing');
  assert.match(view.confirms[0].options.detail, /Engine: claude\nRequest size: [\d,]+ bytes\nIncludes code excerpts: No/);
  view.approve = 'Forecast';
  await view.receive({ type: 'git-forecast', base, head, method: 'llm', runId: 3 });
  const states = statuses().filter(status => status.runId === 3);
  assert.deepEqual(states.map(status => status.state), ['preparing', 'running', 'ready']);
  assert.equal(typeof states[1].startedAt, 'number');
  assert.deepEqual(states[2].forecast, { boxes: [], arrows: [] });
});

test('git-forecast-cancel stops a forecast that waits for consent and nothing is posted afterwards', async t => {
  const { view, base, head, statuses } = await forecastView(t);
  let answer;
  view.approve = new Promise(resolve => { answer = resolve; });
  const running = view.receive({ type: 'git-forecast', base, head, method: 'llm', runId: 5 });
  while (!view.confirms.length) await delay(5);
  const before = statuses().length;
  await view.receive({ type: 'git-forecast-cancel' });
  answer('Forecast');
  await running;
  assert.equal(statuses().length, before);
});

test('git-open-file opens a docs or test file of the comparison at the head commit, and nothing else', async t => {
  const { view, base, head } = await forecastView(t);
  const file = 'backend/tests/test_api.py';
  await view.receive({ type: 'git-open-file', path: file, line: 2, commit: head });
  assert.equal(view.sources.length, 1);
  assert.match(view.sources[0].doc.content, /test_advisor_handles_empty_question/);
  assert.equal(view.sources[0].options.selection.start.line, 1);
  const before = view.messages.length;
  for (const bad of [{ path: 'backend/src/cct/core/x.py', commit: head }, { path: file, commit: base }]) {
    await view.receive({ type: 'git-open-file', ...bad });
    assert.equal(view.messages.at(-1).type, 'git-error');
  }
  assert.equal(view.messages.length, before + 2);
  assert.equal(view.sources.length, 1);
  assert.ok(Array.isArray(view.messages.find(message => message.type === 'git-compare-result').data.baseEdges));
});

test('git-open-file opens forecast evidence past the 500-file display limit of the comparison', async t => {
  const { root } = await createCompareRepo(t);
  const git = args => localGit(root, ['-c', 'commit.gpgsign=false', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]);
  await git(['checkout', '-q', '-b', 'many', 'main']);
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  for (let i = 0; i < 501; i++) await fs.writeFile(path.join(root, 'docs', `a${String(i).padStart(3, '0')}.md`), `doc ${i}\n`);
  await fs.writeFile(path.join(root, 'docs', 'zz-plan.md'), 'one\nthe billing service\n');
  await git(['add', '-A']);
  await git(['commit', '-q', '-m', 'many docs']);
  await git(['checkout', '-q', 'main']);
  const view = mount(t, root);
  await view.receive({ type: 'git-compare', branch: ref('many') });
  const { head } = view.messages.at(-1).data;
  await view.receive({ type: 'git-open-file', path: 'docs/zz-plan.md', line: 2, commit: head });
  assert.equal(view.messages.at(-1).type === 'git-error' ? view.messages.at(-1).message : 'ok', 'ok');
  assert.equal(view.sources.length, 1);
  assert.match(view.sources[0].doc.content, /billing service/);
  await view.receive({ type: 'git-open-file', path: 'backend/src/cct/api/app.py', commit: head });
  assert.equal(view.messages.at(-1).type, 'git-error', 'code files stay closed');
});

test('opening a comparison again posts the forecasts stored for exactly that branch, base and head', async t => {
  const { root, view, base, head } = await forecastView(t);
  await view.receive({ type: 'git-forecast', base, head, method: 'baseline', runId: 1 });
  const again = mount(t, root);
  await again.receive({ type: 'git-compare', branch: ref(EXPECTED.c.branch) });
  const stored = again.messages.filter(message => message.type === 'git-forecast-status');
  assert.deepEqual(stored.map(item => [item.state, item.method, item.stored, item.base, item.head]), [['ready', 'baseline', true, base, head]]);
  assert.ok(stored[0].forecast.boxes.length > 0);
  assert.equal(typeof stored[0].createdAt, 'string');
  const other = mount(t, root);
  await other.receive({ type: 'git-compare', branch: branchA });
  assert.equal(other.messages.filter(message => message.type === 'git-forecast-status').length, 0, 'another branch has none');
});
