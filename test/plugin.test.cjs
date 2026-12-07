'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const plugin = path.resolve(__dirname, '../plugin');
const events = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop'];
const session = 'd3fb74ca-994d-4aa7-b02d-88bc343aad69';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const selection = nodes => ({ fingerprint: 'a'.repeat(64), nodes });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assessment plugin ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  write('app.ts', 'export const value = 1;\n');
  write('notes.md', 'Original notes.\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  fs.mkdirSync(file('subdir'));
  const state = name => file('.architecture-assessment/state/' + name);
  function hook(event, fields = {}, input, env = {}) {
    const entry = read(path.join(plugin, 'hooks/hooks.json')).hooks[event][0].hooks[0];
    const command = entry.command.replace('${CLAUDE_PLUGIN_ROOT}', plugin);
    const payload = { session_id: session, cwd: file('subdir'), hook_event_name: event,
      transcript_path: file('transcript.jsonl'), permission_mode: 'default', ...fields };
    const run = spawnSync(command, {
      shell: true, cwd: file('subdir'), env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
      input: input ?? JSON.stringify(payload), encoding: 'utf8', timeout: 22000
    });
    assert.ifError(run.error);
    assert.equal(run.signal, null);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    return run.stdout;
  }
  return { file, write, git, state, hook };
}

test('plugin manifest, MCP registration and four hook registrations match Claude Code format', () => {
  const manifest = read(path.join(plugin, '.claude-plugin/plugin.json'));
  assert.equal(manifest.name, 'architecture-assessment');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.description);
  assert.deepEqual(read(path.join(plugin, '.mcp.json')), { mcpServers: { architecture: {
    command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/../bin/assessment.cjs', 'serve', '${CLAUDE_PROJECT_DIR}']
  } } });
  const config = read(path.join(plugin, 'hooks/hooks.json'));
  assert.deepEqual(Object.keys(config), ['hooks']);
  assert.deepEqual(Object.keys(config.hooks).sort(), [...events].sort());
  for (const event of events) {
    assert.equal(config.hooks[event].length, 1);
    const [entry] = config.hooks[event];
    assert.equal(entry.matcher, event === 'PostToolUse' ? 'Write|Edit|MultiEdit|NotebookEdit|Bash' : undefined);
    assert.equal(entry.hooks.length, 1);
    const [hook] = entry.hooks;
    assert.equal(hook.type, 'command');
    assert.equal(hook.timeout, 20);
    const script = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[^"]+\.cjs)"(?: |$)/.exec(hook.command)?.[1];
    assert.ok(script, event);
    assert.ok(fs.statSync(path.join(plugin, script)).isFile());
  }
});

test('hooks record a turn with file attribution and continue the session index without a selection', t => {
  const { file, write, hook, state, git } = fixture(t);
  assert.equal(hook('SessionStart', { source: 'startup' }), '');
  assert.deepEqual(fs.readdirSync(state('')), ['.gitignore']);
  assert.equal(hook('UserPromptSubmit', { prompt: 'Update the exported value.' }), '');
  write('app.ts', 'export const value = 2;\n');
  assert.equal(hook('PostToolUse', { tool_name: 'Edit', tool_use_id: 'toolu_edit',
    tool_input: { file_path: file('app.ts'), old_string: '1', new_string: '2' } }), '');
  assert.equal(hook('Stop', { stop_hook_active: false }), '');
  const first = read(state('turn-' + session + '-0.json'));
  assert.deepEqual(first.touchedPaths, ['app.ts']);
  assert.deepEqual(first.attribution['app.ts'], { source: 'agent', session, index: 0 });
  assert.ok(first.changed.some(node => node.id === 'file:app.ts'));

  assert.equal(hook('UserPromptSubmit', { prompt: 'Review the change.' }), '');
  assert.equal(hook('Stop', { stop_hook_active: false }), '');
  const second = read(state('turn-' + session + '-1.json'));
  assert.deepEqual(second.attribution, {});
  assert.equal(git('status', '--short').includes('state'), false);
});

test('UserPromptSubmit includes the current selection in the exact bounded context response', t => {
  const { write, hook } = fixture(t);
  hook('SessionStart', { source: 'startup' });
  const nodes = [
    { id: 'file:app.ts', label: 'Application', file: 'app.ts', line: 12 },
    { id: 'component:api', label: 'API' },
    ...Array.from({ length: 150 }, (_, index) => ({ id: 'symbol:' + index, label: '😀'.repeat(100) }))
  ];
  write('.architecture-assessment/selection.json', JSON.stringify(selection(nodes)));
  const result = JSON.parse(hook('UserPromptSubmit', { prompt: 'Explain this selection.' }));
  assert.deepEqual(Object.keys(result), ['hookSpecificOutput']);
  const output = result.hookSpecificOutput;
  assert.deepEqual(Object.keys(output).sort(), ['additionalContext', 'hookEventName']);
  assert.equal(output.hookEventName, 'UserPromptSubmit');
  assert.ok(output.additionalContext.length <= 10000);
  for (const text of ["developer's current selection", 'architecture view', 'file:app.ts',
    'Application', 'app.ts:12', 'component:api', 'API']) assert.ok(output.additionalContext.includes(text), text);
});

test('Bash command text is stored as a hint while file tool inputs are attributed as paths', t => {
  const { file, write, state, hook } = fixture(t);
  hook('UserPromptSubmit', { prompt: 'Update the two inputs.' });
  write('app.ts', 'export const value = 3;\n');
  write('notes.md', 'Updated notes.\n');
  const command = 'printf test > notes.md; touch ' + JSON.stringify(file('unexpected'));
  const bash = { tool_name: 'Bash', tool_use_id: 'toolu_bash', tool_input: { command } };
  assert.equal(hook('PostToolUse', bash), '');
  assert.equal(hook('PostToolUse', bash), '');
  assert.equal(hook('PostToolUse', { tool_name: 'NotebookEdit',
    tool_input: { notebook_path: file('app.ts') } }), '');
  hook('Stop', { stop_hook_active: false });
  const turn = read(state('turn-' + session + '-0.json'));
  assert.deepEqual(turn.bashHints, [command]);
  assert.deepEqual(turn.touchedPaths, ['app.ts']);
  assert.equal(turn.attribution['notes.md'].source, 'unconfirmed');
  assert.equal(turn.attribution['app.ts'].source, 'agent');
  assert.equal(fs.existsSync(file('unexpected')), false);
});

test('each hook exits silently on broken JSON and logs failures in project state', t => {
  const { hook, state } = fixture(t);
  for (const event of events) {
    assert.equal(hook(event, {}, '{ not valid JSON'), '');
    assert.ok(fs.readFileSync(state('hook.log'), 'utf8').includes(event));
  }
  assert.deepEqual(fs.readdirSync(state('')).sort(), ['.gitignore', 'hook.log']);
});

test('a prompt gets the next index even if the preceding Stop was missed', t => {
  const { hook, state } = fixture(t);
  const cancelled = { prompt: 'Cancelled prompt.', prompt_id: 'prompt-cancelled' };
  hook('UserPromptSubmit', cancelled);
  hook('UserPromptSubmit', cancelled);
  assert.ok(fs.existsSync(state('start-' + session + '-0.json')));
  assert.equal(fs.existsSync(state('start-' + session + '-1.json')), false);
  hook('UserPromptSubmit', { prompt: 'Follow-up prompt.', prompt_id: 'prompt-follow-up' });
  hook('Stop', { stop_hook_active: true });
  assert.equal(read(state('turn-' + session + '-1.json')).index, 1);
  assert.deepEqual(fs.readdirSync(state('')).sort(), ['.gitignore', 'turn-' + session + '-1.json']);
});

test('hook snapshots ignore Git environment overrides from an unrelated repository', t => {
  const { hook, git, state } = fixture(t);
  const other = fixture(t);
  other.write('other.txt', 'Unrelated project.\n');
  other.git('add', 'other.txt');
  other.git('commit', '-qm', 'other project');
  const env = { GIT_DIR: other.file('.git'), GIT_WORK_TREE: other.file(''), GIT_INDEX_FILE: other.file('.git/index') };
  assert.equal(hook('UserPromptSubmit', { prompt: 'Analyze this project.' }, undefined, env), '');
  const turn = read(state('start-' + session + '-0.json'));
  assert.equal(turn.revision, git('rev-parse', 'HEAD'));
  assert.ok(Object.hasOwn(turn.hashes, 'app.ts'));
  assert.equal(Object.hasOwn(turn.hashes, 'other.txt'), false);
});

test('the Bash hint journal is bounded before Stop, including concurrent writes', async t => {
  const { file, hook, state } = fixture(t);
  const { recordBashHint } = require('../src/turns.cjs');
  hook('UserPromptSubmit', { prompt: 'Use the terminal.' });
  const commands = Array.from({ length: 40 }, (_, index) => 'echo ' + index + ' ' + 'x'.repeat(5000));
  await Promise.all(commands.map(command => recordBashHint(file(''), session, command)));
  const journal = fs.readdirSync(state('')).find(name => name.startsWith('touch-'));
  assert.equal(fs.readdirSync(state(journal)).length, 32);
  hook('Stop', { stop_hook_active: false });
  const turn = read(state('turn-' + session + '-0.json'));
  assert.equal(turn.bashHints.length, 32);
  assert.ok(turn.bashHints.every(command => command.length <= 4096));
});

test('a stalled analyzer exits silently within 20 seconds and logs the timeout', t => {
  const { file, hook, state } = fixture(t);
  fs.writeFileSync(file('subdir/git'), '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
  const start = performance.now();
  assert.equal(hook('UserPromptSubmit', { prompt: 'Wait for Git.' }, undefined, {
    PATH: file('subdir') + path.delimiter + process.env.PATH
  }), '');
  assert.ok(performance.now() - start < 20000);
  assert.match(fs.readFileSync(state('hook.log'), 'utf8'), /UserPromptSubmit: Hook timed out\./);
});

test('the extension no longer offers an Ask command; Connect Coding Agent replaces it', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const commands = manifest.contributes.commands.map(entry => entry.command);
  assert.equal(commands.includes('architectureAssessment.askCodex'), false);
  assert.ok(commands.includes('architectureAssessment.connectAgent'));
  assert.doesNotMatch(JSON.stringify(manifest.contributes), /Ask Codex/);
});
