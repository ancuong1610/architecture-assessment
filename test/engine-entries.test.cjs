'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectFacts, symbolKey } = require('../src/engine/facts.cjs');
const { findEntries, tracePaths } = require('../src/engine/entries.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'native-engine');

function copyFixture(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-entries-'));
  const target = path.join(dir, name);
  fs.cpSync(path.join(FIXTURES, name), target, { recursive: true });
  return target;
}

function tempRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-entries-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

test('pyapp: cli, decorator, export and main entries', async () => {
  const facts = await collectFacts(copyFixture('pyapp'));
  const entries = await findEntries(facts);
  const mainId = symbolKey('pyapp/cli.py', 'main');

  const cli = entries.find(e => e.kind === 'cli' && e.name === 'pyapp');
  assert.ok(cli);
  assert.equal(cli.symbol, mainId);
  assert.equal(cli.file, 'pyapp/cli.py');
  assert.equal(cli.line, 6); // the `def main` line, below the decorator
  assert.equal(cli.id, 'cli:pyapp/cli.py:6');

  const decorator = entries.find(e => e.kind === 'decorator' && e.name === 'command');
  assert.ok(decorator);
  assert.equal(decorator.symbol, mainId);
  assert.equal(decorator.file, 'pyapp/cli.py');

  const exported = entries.find(e => e.kind === 'export' && e.name === 'Command');
  assert.ok(exported);
  assert.equal(exported.symbol, symbolKey('pyapp/core.py', 'Command'));

  const main = entries.find(e => e.kind === 'main');
  assert.ok(main);
  assert.equal(main.file, 'pyapp/__main__.py');
  assert.equal(main.line, 3);
  assert.equal(main.symbol, symbolKey('pyapp/__main__.py', '<module>'));
  assert.equal(new Set(entries.map(e => e.id)).size, entries.length);
});

test('tsapp: bin cli, require.main and express route entries', async () => {
  const facts = await collectFacts(copyFixture('tsapp'));
  const entries = await findEntries(facts);
  const cli = entries.find(e => e.kind === 'cli' && e.name === 'tsapp');
  assert.ok(cli);
  assert.equal(cli.file, 'bin/cli.js');
  assert.ok(entries.some(e => e.kind === 'main' && e.file === 'bin/cli.js' && e.line === 3));
  const route = entries.find(e => e.kind === 'route' && e.name === 'GET /orders');
  assert.ok(route);
  assert.equal(route.file, 'src/server.ts');
  assert.equal(route.line, 5);
  assert.equal(route.symbol, symbolKey('src/orders.ts', 'listOrders'));
});

test('unresolvable cli target falls back to the manifest location with symbol null', async () => {
  const root = tempRepo({
    'pyproject.toml': '[project]\nname = "x"\n\n[project.scripts]\nx = "x.missing:main"\n',
    'x/__init__.py': 'def f():\n    return 1\n'
  });
  const entries = await findEntries(await collectFacts(root));
  const cli = entries.find(e => e.kind === 'cli');
  assert.equal(cli.symbol, null);
  assert.equal(cli.file, 'pyproject.toml');
  assert.equal(cli.line, 5);
});

test('tracePaths: pyapp cli path is in call order with callee labels and file reach', async () => {
  const facts = await collectFacts(copyFixture('pyapp'));
  const entries = await findEntries(facts);
  const cli = entries.find(e => e.kind === 'cli');
  const { paths, reach } = tracePaths(facts, entries);
  const p = paths.find(x => x.entry === cli.id);
  assert.ok(p);
  const labels = p.steps.map(s => s.label);
  assert.deepEqual(labels.slice(0, 3), ['main', 'run', 'make_context']);
  assert.equal(p.steps[0].symbol, cli.symbol);
  for (const s of p.steps) assert.ok(s.file && s.line > 0 && facts.symbols.has(s.symbol));
  const files = reach.get(cli.id);
  assert.ok(files.has('pyapp/core.py'));
  assert.ok(files.has('pyapp/context.py'));
});

test('tracePaths: a call cycle terminates without repeating a symbol', async () => {
  const root = tempRepo({
    'a.py': 'def a():\n    b()\n\n\ndef b():\n    a()\n\n\nif __name__ == "__main__":\n    a()\n'
  });
  const facts = await collectFacts(root);
  const entries = await findEntries(facts);
  const { paths } = tracePaths(facts, entries);
  const p = paths.find(x => x.entry.startsWith('main:'));
  assert.ok(p);
  const ids = p.steps.map(s => s.symbol);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(p.steps.map(s => s.label).slice(1), ['a', 'b']);
});

function gitRepo(files) {
  const root = tempRepo(files);
  const git = (...args) => require('node:child_process').spawnSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  return root;
}

test('a package.json that is null or has a non-object bin does not abort the run', async () => {
  for (const manifest of ['null', '[]', '{"bin":null}', '{"bin":42}']) {
    const root = gitRepo({ 'package.json': manifest, 'a.js': 'exports.a = () => 1;\n' });
    const entries = await findEntries(await collectFacts(root));
    assert.ok(Array.isArray(entries), manifest);
  }
});

test('an oversized manifest is ignored', async () => {
  const manifest = '{"name":"x","bin":{"tool":"cli.js"}}' + ' '.repeat(800_000);
  const root = gitRepo({ 'package.json': manifest, 'cli.js': 'console.log(1);\n' });
  const entries = await findEntries(await collectFacts(root));
  assert.equal(entries.find(e => e.kind === 'cli'), undefined);
});

test('a symlinked manifest is ignored', async () => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-outside-')), 'package.json');
  fs.writeFileSync(outside, '{"bin":{"tool":"cli.js"}}');
  const root = tempRepo({ 'cli.js': 'console.log(1);\n' });
  fs.symlinkSync(outside, path.join(root, 'package.json'));
  const git = (...args) => require('node:child_process').spawnSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q'); git('add', '-A');
  const entries = await findEntries(await collectFacts(root));
  assert.equal(entries.find(e => e.kind === 'cli'), undefined);
});
