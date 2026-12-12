'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectFacts } = require('../src/engine/facts.cjs');
const { findEntries } = require('../src/engine/entries.cjs');
const { nameClusters } = require('../src/engine/names.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'native-engine');

function copyFixture(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-names-'));
  const target = path.join(dir, name);
  fs.cpSync(path.join(FIXTURES, name), target, { recursive: true });
  return target;
}

const cl = (id, files, children = []) => ({ id, files, children });
const flat = (clusters) => clusters.flatMap((c) => [c, ...flat(c.children)]);

async function pyapp() {
  const facts = await collectFacts(copyFixture('pyapp'));
  const entries = await findEntries(facts);
  // Hand-made grouping: core.py apart from cli.py, so Command is called from outside.
  const clusters = [
    cl('core', ['pyapp/core.py', 'pyapp/context.py']),
    cl('cli', ['pyapp/cli.py', 'pyapp/decorators.py']),
    cl('boot', ['pyapp/__init__.py', 'pyapp/__main__.py'])
  ];
  return { facts, entries, clusters, names: nameClusters(facts, clusters, entries) };
}

// The export entry `Command` in core.py does not turn that box into an entry box.
test('pyapp: anchor and entry names', async () => {
  const { names } = await pyapp();
  assert.equal(names.get('core').name, 'Command (core.py)');
  assert.equal(names.get('cli').name, 'Pyapp entry (cli.py)');
});

test('pyapp: no "+N" titles, descriptions and key entities with evidence', async () => {
  const { clusters, names } = await pyapp();
  for (const c of flat(clusters)) {
    const n = names.get(c.id);
    assert.ok(n, c.id);
    assert.ok(!/\+\s*\d/.test(n.name), n.name);
    assert.match(n.description, /^\d+ files · \d+ functions/);
    assert.ok(n.keyEntities.length >= 1 && n.keyEntities.length <= 3);
    for (const k of n.keyEntities) {
      assert.ok(k.qualified_name);
      assert.ok(k.reference_file);
      assert.ok(k.reference_start_line > 0);
      assert.ok(k.reference_end_line >= k.reference_start_line);
    }
  }
  assert.match(names.get('cli').description, /entry points: pyapp/);
  assert.match(names.get('core').description, /most used: Command/);
});

test('whole directory clusters are named by path, including parents', async () => {
  const facts = await collectFacts(copyFixture('pyapp'));
  const all = [...facts.files.keys(), ...facts.shallow.keys()].sort();
  const pkg = all.filter((f) => f.startsWith('pyapp/'));
  const clusters = [cl('pkg', pkg, [cl('a', ['pyapp/context.py', 'pyapp/decorators.py']), cl('b', pkg.filter((f) => !['pyapp/context.py', 'pyapp/decorators.py'].includes(f)))]), cl('go', ['tool.go'])];
  const names = nameClusters(facts, clusters, []);
  assert.equal(names.get('pkg').name, 'pyapp');
  assert.equal(names.get('go').name, 'Root files');
  assert.ok(names.get('go').keyEntities[0].reference_start_line === 1);
  assert.equal(names.get('go').keyEntities[0].reference_file, 'tool.go');
});

test('shallow-only cluster is named by its directory path', async () => {
  const facts = { files: new Map(), shallow: new Map([['cmd/main.go', {}], ['cmd/util.go', {}], ['cmd/x/a.go', {}]]), calls: [], imports: [], symbols: new Map() };
  const names = nameClusters(facts, [cl('a', ['cmd/main.go', 'cmd/util.go']), cl('b', ['cmd/x/a.go'])], []);
  assert.equal(names.get('a').name, 'cmd');
  assert.equal(names.get('b').name, 'cmd/x');
  assert.equal(names.get('a').keyEntities[0].reference_start_line, 1);
});

test('sibling names are unique, collisions get a differing file basename', async () => {
  const facts = await collectFacts(copyFixture('pyapp'));
  const entries = [];
  // Both clusters fall back to the same anchor-free shape: split decorators/context modules.
  const clusters = [cl('x', ['pyapp/__init__.py']), cl('y', ['pyapp/__main__.py'])];
  const names = nameClusters(facts, clusters, entries);
  assert.notEqual(names.get('x').name, names.get('y').name);
  // forced collision: two clusters with identical computed names
  const facts2 = { files: new Map([['a/m.py', {}], ['b/m.py', {}], ['a/z.py', {}], ['b/y.py', {}]]), shallow: new Map(), calls: [], imports: [], symbols: new Map() };
  for (const f of facts2.files.keys()) {
    const id = 'mod:' + f;
    facts2.symbols.set(id, { id, file: f, name: '<module>', qualifiedName: f, kind: 'module', start: 1, end: 2, owner: null });
  }
  const dup = [cl('p', ['a/m.py']), cl('q', ['b/m.py']), cl('r', ['a/z.py', 'b/y.py'])];
  const n2 = nameClusters(facts2, dup, []);
  assert.notEqual(n2.get('p').name, n2.get('q').name);
  assert.match(n2.get('q').name, / — /);
  assert.equal(new Set(['p', 'q', 'r'].map((id) => n2.get(id).name)).size, 3);
});

test('parents are named by directory, entry names are for leaves only', async () => {
  const facts = await collectFacts(copyFixture('pyapp'));
  const entries = await findEntries(facts);
  const pkg = [...facts.files.keys()].filter((f) => f.startsWith('pyapp/')).sort();
  const cli = ['pyapp/cli.py', 'pyapp/decorators.py'];
  const clusters = [cl('parent', pkg, [cl('cli', cli), cl('rest', pkg.filter((f) => !cli.includes(f)))])];
  const names = nameClusters(facts, clusters, entries);
  assert.equal(names.get('parent').name, 'pyapp');
  assert.match(names.get('parent').description, /^\d+ files · \d+ functions · entry points: .* · most used: /);
  assert.equal(names.get('cli').name, 'Pyapp entry (cli.py)');
});
