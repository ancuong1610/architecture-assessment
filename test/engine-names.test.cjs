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
    cl('core', ['pyapp/core.py']),
    cl('cli', ['pyapp/cli.py', 'pyapp/decorators.py']),
    cl('boot', ['pyapp/__init__.py', 'pyapp/__main__.py', 'pyapp/context.py'])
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
  assert.equal(names.get('a').name, 'cmd (other)');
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
  assert.match(names.get('parent').description, /^Centres on .+ · \d+ files · \d+ functions · entry points: .* · most used: /);
  assert.equal(names.get('cli').name, 'Pyapp entry (cli.py)');
});

// --- Task 11a: naming tuning -------------------------------------------------

function synth(symbolDefs, calls, shallow = []) {
  const symbols = new Map();
  const files = new Map();
  for (const [file, name, kind, owner] of symbolDefs) {
    files.set(file, {});
    const id = `${file}#${owner ? owner + '.' : ''}${name}`;
    symbols.set(id, { id, file, name, qualifiedName: `${owner ? owner + '.' : ''}${name}`, kind, start: 1, end: 5, owner: owner ? `${file}#${owner}` : null });
  }
  return {
    files, shallow: new Map(shallow.map((f) => [f, {}])), symbols, imports: [],
    calls: calls.map(([from, to]) => ({ from, to, file: 'x', line: 1 }))
  };
}

test('N1: leaf anchor is the most-called file, then its most-called class (methods count for the class)', () => {
  const defs = [
    ['pkg/core.py', 'Command', 'class'], ['pkg/core.py', 'invoke', 'method', 'Command'], ['pkg/core.py', 'parse', 'method', 'Command'],
    ['pkg/core.py', 'Other', 'class'],
    ['pkg/globals.py', 'resolve_color', 'function'],
    ['pkg/caller.py', 'run', 'function'], ['other/z.py', 'zz', 'function']
  ];
  const calls = [
    ['pkg/caller.py#run', 'pkg/core.py#Command.invoke'], ['pkg/caller.py#run', 'pkg/core.py#Command.invoke'],
    ['pkg/caller.py#run', 'pkg/core.py#Command.parse'], ['pkg/caller.py#run', 'pkg/core.py#Command'],
    ['other/z.py#zz', 'pkg/core.py#Command.parse'],
    ['pkg/caller.py#run', 'pkg/globals.py#resolve_color'], ['other/z.py#zz', 'pkg/globals.py#resolve_color'],
    ['pkg/core.py#Command.invoke', 'pkg/core.py#Other'] // inside the same file: not counted
  ];
  const facts = synth(defs, calls);
  const clusters = [cl('a', ['pkg/core.py', 'pkg/globals.py']), cl('b', ['pkg/caller.py', 'other/z.py'])];
  assert.equal(nameClusters(facts, clusters, []).get('a').name, 'Command (core.py)');
});

test('N1: no class in the anchor file falls back to its most-called function; breadth and volume tie, symbol count decides, then path', () => {
  const defs = [['p/a.py', 'f', 'function'], ['p/a.py', 'g', 'function'], ['p/a.py', 'k', 'function'], ['p/b.py', 'h', 'function'], ['p/b.py', 'i', 'function'], ['p/c.py', 'run', 'function']];
  const calls = [['p/c.py#run', 'p/a.py#f'], ['p/c.py#run', 'p/a.py#f'], ['p/c.py#run', 'p/a.py#g'], ['p/c.py#run', 'p/b.py#h'], ['p/c.py#run', 'p/b.py#h'], ['p/c.py#run', 'p/b.py#i']];
  const facts = synth(defs, calls);
  // a.py and b.py both have breadth 2 and volume 3; a.py has more symbols (3 vs 2), so it anchors; f is its most-called function.
  assert.equal(nameClusters(facts, [cl('x', ['p/a.py', 'p/b.py']), cl('y', ['p/c.py'])], []).get('x').name, 'A (a.py)');
  // Equal symbol counts too: the path decides.
  const flat = synth([['p/a.py', 'f', 'function'], ['p/b.py', 'h', 'function'], ['p/c.py', 'run', 'function']],
    [['p/c.py#run', 'p/a.py#f'], ['p/c.py#run', 'p/b.py#h']]);
  assert.equal(nameClusters(flat, [cl('x', ['p/a.py', 'p/b.py']), cl('y', ['p/c.py'])], []).get('x').name, 'A (a.py)');
});

test('N2: a script entry is named by the module last segment, not the dotted path', () => {
  const defs = [['backend/scripts/export_openapi.py', 'export', 'function'], ['backend/app.py', 'app', 'function'], ['backend/b.py', 'b', 'function']];
  const facts = synth(defs, []);
  const entries = [{ id: 'main:backend/scripts/export_openapi.py:3', kind: 'main', name: 'backend.scripts.export_openapi', file: 'backend/scripts/export_openapi.py', line: 3, symbol: null }];
  // Leaf made by splitting a flat directory (backend has other files elsewhere), so the entry name stays.
  const clusters = [cl('a', ['backend/scripts/export_openapi.py', 'backend/b.py']), cl('b', ['backend/app.py'])];
  assert.equal(nameClusters(facts, clusters, entries).get('a').name, 'Export openapi entry (export_openapi.py)');
});

test('N3: a leaf holding exactly one directory is named by it, not by an entry or anchor', () => {
  const defs = [['backend/scripts/export_openapi.py', 'export', 'function'], ['backend/app.py', 'app', 'function']];
  const facts = synth(defs, []);
  const entries = [{ id: 'main:backend/scripts/export_openapi.py:3', kind: 'main', name: 'backend.scripts.export_openapi', file: 'backend/scripts/export_openapi.py', line: 3, symbol: null }];
  const names = nameClusters(facts, [cl('s', ['backend/scripts/export_openapi.py']), cl('t', ['backend/app.py'])], entries);
  assert.equal(names.get('s').name, 'backend/scripts');
});

test('N4a: children named by directory are relative to the parent directory; top level stays full', () => {
  const files = ['svc/a/x.py', 'svc/a/y.py', 'svc/b/deep/z.py', 'svc/b/w.py', 'svc/top.py', 'svc/top2.py'];
  const facts = synth(files.map((f) => [f, 'sym', 'function']), []);
  const clusters = [cl('svc', files, [cl('a', ['svc/a/x.py', 'svc/a/y.py']), cl('b', ['svc/b/deep/z.py', 'svc/b/w.py']), cl('t', ['svc/top.py', 'svc/top2.py'])])];
  const names = nameClusters(facts, clusters, []);
  assert.equal(names.get('svc').name, 'svc');
  assert.equal(names.get('a').name, 'a');
  assert.equal(names.get('b').name, 'b');
});

test('N4b: a sibling whose directory contains another sibling is the "(other)" remainder box', () => {
  const files = ['frontend/i.ts', 'frontend/j.ts', 'frontend/apps/staff/a.ts', 'frontend/apps/staff/b.ts', 'tools/t.py'];
  const facts = synth(files.map((f) => [f, 'sym', 'function']), []);
  const clusters = [
    cl('fe', ['frontend/i.ts', 'frontend/j.ts'], [cl('fi', ['frontend/i.ts']), cl('fj', ['frontend/j.ts'])]),
    cl('staff', ['frontend/apps/staff/a.ts', 'frontend/apps/staff/b.ts']), cl('tools', ['tools/t.py'])
  ];
  const names = nameClusters(facts, clusters, []);
  assert.equal(names.get('fe').name, 'frontend (other)');
  assert.equal(names.get('staff').name, 'frontend/apps/staff');
  assert.equal(names.get('tools').name, 'tools');
});

test('N4c: directory-named boxes say what they centre on', () => {
  const defs = [['infra/neo.py', 'Neo4jAdapter', 'class'], ['infra/neo.py', 'run', 'method', 'Neo4jAdapter'], ['infra/u.py', 'u', 'function'], ['app/m.py', 'm', 'function']];
  const facts = synth(defs, [['app/m.py#m', 'infra/neo.py#Neo4jAdapter.run']]);
  const names = nameClusters(facts, [cl('i', ['infra/neo.py', 'infra/u.py']), cl('a', ['app/m.py'])], []);
  assert.equal(names.get('i').name, 'infra');
  assert.match(names.get('i').description, /^Centres on Neo4jAdapter \(neo\.py\) · 2 files · /);
});

test('naming is deterministic', () => {
  const files = ['svc/a/x.py', 'svc/a/y.py', 'svc/b/z.py'];
  const facts = synth(files.map((f) => [f, 'sym', 'function']), [['svc/a/x.py#sym', 'svc/b/z.py#sym']]);
  const clusters = [cl('svc', files, [cl('a', files.slice(0, 2)), cl('b', files.slice(2))])];
  assert.deepEqual([...nameClusters(facts, clusters, [])], [...nameClusters(facts, clusters, [])]);
});

test('N1 fix: breadth beats volume; exceptions and private helpers never anchor', () => {
  const defs = [
    ['pkg/core.py', 'Command', 'class'],
    ...['a', 'b', 'c', 'd'].map((m) => ['pkg/core.py', m, 'method', 'Command']),
    ['pkg/exceptions.py', 'Abort', 'class'],
    ['pkg/_compat.py', '_Wrapper', 'class'],
    ['pkg/caller.py', 'run', 'function']
  ];
  const facts = synth(defs, [
    ...['a', 'b', 'c', 'd'].map((m) => ['pkg/caller.py#run', `pkg/core.py#Command.${m}`]),
    ...Array.from({ length: 20 }, () => ['pkg/caller.py#run', 'pkg/exceptions.py#Abort']),
    ...Array.from({ length: 10 }, () => ['pkg/caller.py#run', 'pkg/_compat.py#_Wrapper'])
  ]);
  facts.symbols.get('pkg/exceptions.py#Abort').bases = ['RuntimeError'];
  const clusters = [cl('x', ['pkg/core.py', 'pkg/exceptions.py', 'pkg/_compat.py']), cl('y', ['pkg/caller.py'])];
  assert.equal(nameClusters(facts, clusters, []).get('x').name, 'Command (core.py)');
});

test('N1 fix: an exception recognised through a project base class or its name', () => {
  const defs = [
    ['p/errors.py', 'BaseProblem', 'class'], ['p/errors.py', 'Missing', 'class'], ['p/errors.py', 'TimeoutError', 'class'],
    ['p/real.py', 'Worker', 'class'], ['p/c.py', 'run', 'function']
  ];
  const facts = synth(defs, [
    ['p/c.py#run', 'p/errors.py#Missing'], ['p/c.py#run', 'p/errors.py#Missing'], ['p/c.py#run', 'p/errors.py#TimeoutError'],
    ['p/c.py#run', 'p/real.py#Worker']
  ]);
  facts.symbols.get('p/errors.py#BaseProblem').bases = ['Exception'];
  facts.symbols.get('p/errors.py#Missing').bases = ['BaseProblem'];
  assert.equal(nameClusters(facts, [cl('x', ['p/errors.py', 'p/real.py']), cl('y', ['p/c.py'])], []).get('x').name, 'Worker (real.py)');
});

test('E4: a leaf with at most 3 api entries is named after the first; a leaf full of them keeps the anchor rule', () => {
  const defs = [['lib/a.py', 'alpha', 'function'], ['lib/a.py', 'beta', 'function'], ['lib/a.py', 'gamma', 'function'], ['lib/a.py', 'delta', 'function'], ['lib/b.py', 'other', 'function'], ['lib/c.py', 'zed', 'function']];
  const facts = synth(defs, [['lib/b.py#other', 'lib/a.py#gamma']]);
  const api = (name) => ({ id: `api:lib/a.py:${name}`, kind: 'api', name, file: 'lib/a.py', line: 1, symbol: `lib/a.py#${name}` });
  const few = nameClusters(facts, [cl('x', ['lib/a.py', 'lib/b.py'], []), cl('y', ['lib/c.py'])], [api('alpha')]).get('x').name;
  assert.equal(few, 'Alpha entry (a.py)');
  const many = nameClusters(facts, [cl('x', ['lib/a.py', 'lib/b.py'], []), cl('y', ['lib/c.py'])], ['alpha', 'beta', 'gamma', 'delta'].map(api)).get('x').name;
  assert.equal(many, 'A (a.py)'); // Q10: the anchor is a function, so its file names the box.
});

// Q8: a leaf made of whole directories (scripts + seed data) is named by them, not by one of its many entries.
test('Q8: a leaf owning 2-3 whole directories is named by them, relative to their common parent', () => {
  const defs = [
    ['backend/scripts/export_openapi.py', 'main', 'function'], ['backend/scripts/seed_data.py', 'main', 'function'],
    ['backend/seed/loader.py', 'load', 'function'], ['backend/seed/data/x.py', 'rows', 'function'],
    ['backend/src/app.py', 'create', 'function']
  ];
  const facts = synth(defs, [['backend/scripts/seed_data.py#main', 'backend/seed/loader.py#load']]);
  const main = (file) => ({ id: `main:${file}`, kind: 'main', name: `backend.scripts.${file.split('/').pop().slice(0, -3)}`, file, line: 1, symbol: `${file}#main` });
  const leaf = ['backend/scripts/export_openapi.py', 'backend/scripts/seed_data.py', 'backend/seed/data/x.py', 'backend/seed/loader.py'];
  const names = nameClusters(facts, [cl('s', leaf), cl('a', ['backend/src/app.py'])],
    [main('backend/scripts/export_openapi.py'), main('backend/scripts/seed_data.py')]);
  assert.equal(names.get('s').name, 'backend/scripts & seed');
  // Nested under a "backend" parent the name is relative to it.
  const nested = nameClusters(facts, [cl('b', [...leaf, 'backend/src/app.py'], [cl('s', leaf), cl('a', ['backend/src/app.py'])])], []);
  assert.equal(nested.get('s').name, 'scripts & seed');
});

test('Q8: a directory only partly in the leaf does not count as owned', () => {
  const defs = [['tools/a.py', 'a', 'function'], ['tools/b.py', 'b', 'function'], ['lib/c.py', 'c', 'function'], ['lib/d.py', 'd', 'function']];
  const facts = synth(defs, [['lib/d.py#d', 'tools/a.py#a']]);
  const name = nameClusters(facts, [cl('x', ['tools/a.py', 'tools/b.py', 'lib/c.py']), cl('y', ['lib/d.py'])], []).get('x').name;
  assert.notEqual(name, 'lib + tools');
});

// Q9: several entries in one file name the file and their kind, not the first route.
test('Q9: several entries of one kind in one file give "<file> routes (file)"', () => {
  const defs = [['api/app.py', 'post_persons', 'function'], ['api/app.py', 'get_catalogue', 'function'], ['api/x.py', 'x', 'function']];
  const facts = synth(defs, []);
  const route = (name, path) => ({ id: `route:${name}`, kind: 'route', name: path, file: 'api/app.py', line: 1, symbol: `api/app.py#${name}` });
  const names = nameClusters(facts, [cl('r', ['api/app.py']), cl('o', ['api/x.py'])],
    [route('post_persons', 'POST /persons'), route('get_catalogue', 'GET /catalogue')]);
  assert.equal(names.get('r').name, 'App routes (app.py)');
});

// Q10: a function is not a title; the anchor function's file names the box. Classes still name it.
test('Q10: a leaf anchored on a function is named by its file, an index file by its folder', () => {
  const defs = [['web/app/i18n.ts', 'useT', 'function'], ['web/app/i18n.ts', 'format', 'function'], ['web/app/x.ts', 'x', 'function'],
    ['web/pkg/index.ts', 'createClient', 'function'], ['web/pkg/y.ts', 'y', 'function'], ['web/caller.ts', 'run', 'function']];
  const facts = synth(defs, [['web/caller.ts#run', 'web/app/i18n.ts#useT'], ['web/caller.ts#run', 'web/pkg/index.ts#createClient']]);
  const names = nameClusters(facts, [cl('i', ['web/app/i18n.ts', 'web/app/x.ts', 'web/pkg/y.ts']), cl('p', ['web/pkg/index.ts', 'web/caller.ts'])], []);
  assert.equal(names.get('i').name, 'I18n (i18n.ts)');
  assert.equal(names.get('p').name, 'Pkg (index.ts)');
});

test('Q8: a stray code-free file (empty __init__.py) does not stop a leaf being named by its directory', () => {
  const defs = [['backend/scripts/a.py', 'main', 'function'], ['backend/scripts/b.py', 'run', 'function'], ['backend/src/app.py', 'create', 'function']];
  const facts = synth(defs, [['backend/scripts/a.py#main', 'backend/scripts/b.py#run']]);
  facts.files.set('backend/src/__init__.py', {});
  const names = nameClusters(facts, [cl('s', ['backend/scripts/a.py', 'backend/scripts/b.py', 'backend/src/__init__.py']), cl('a', ['backend/src/app.py'])], []);
  assert.equal(names.get('s').name, 'backend/scripts');
});

test('Q12: a child whose directory equals its parent\'s is the "(other)" remainder, never a copy of the parent name', () => {
  const defs = [['web/app/a.ts', 'a', 'function'], ['web/app/routes/b.ts', 'b', 'function'], ['web/app/lib/x.ts', 'x', 'function'], ['web/app/lib/y.ts', 'y', 'function']];
  const facts = synth(defs, [['web/app/a.ts#a', 'web/app/lib/x.ts#x']]);
  facts.files.set('web/vite.config.ts', {});
  const rest = cl('r', ['web/app/a.ts', 'web/app/routes/b.ts'], [cl('r1', ['web/app/a.ts']), cl('r2', ['web/app/routes/b.ts'])]);
  const parent = cl('p', ['web/vite.config.ts', 'web/app/a.ts', 'web/app/routes/b.ts', 'web/app/lib/x.ts', 'web/app/lib/y.ts'],
    [cl('l', ['web/app/lib/x.ts', 'web/app/lib/y.ts']), rest]);
  const names = nameClusters(facts, [parent], []);
  assert.notEqual(names.get('r').name, names.get('p').name);
  assert.equal(names.get('r').name, 'app (other)');
});

test('Neon#4: a shallow leaf with a folded code-free file is still named by its folder', () => {
  const facts = synth([['src/x.py', 'x', 'function']], [], ['go/main.go']);
  facts.files.set('go/empty.py', {});
  facts.shallow.set('go/util.go', {});
  const names = nameClusters(facts, [cl('g', ['go/empty.py', 'go/main.go']), cl('u', ['go/util.go']), cl('s', ['src/x.py'])], []);
  // Both leaves live in go/, so the suffix tells them apart by a file with content, never the empty one.
  assert.equal(names.get('g').name, 'go — main.go');
});

test('Neon#5: owned-folder names use "&", stay within 60 characters, and never look like "+N"', () => {
  const dirs = ['migrations/01_init', 'migrations/02_seed'];
  const defs = [...dirs.map((d) => [`${d}/m.py`, 'up', 'function']), ['migrations/03_x/m.py', 'up', 'function'], ['app/a.py', 'a', 'function']];
  const facts = synth(defs, []);
  const n = nameClusters(facts, [cl('m', dirs.map((d) => `${d}/m.py`)), cl('x', ['migrations/03_x/m.py']), cl('a', ['app/a.py'])], []).get('m').name;
  assert.equal(n, 'migrations/01_init & 02_seed');
  const long = ['backend/services/authentication', 'backend/services/authorization', 'backend/services/notifications'];
  const f2 = synth([...long.map((d) => [`${d}/s.py`, 's', 'function']), ['app/a.py', 'a', 'function']], []);
  f2.symbols.set('backend/services/other/o.py#o', { id: 'backend/services/other/o.py#o', file: 'backend/services/other/o.py', name: 'o', qualifiedName: 'o', kind: 'function', start: 1, end: 2, owner: null });
  f2.files.set('backend/services/other/o.py', {});
  const n2 = nameClusters(f2, [cl('m', long.map((d) => `${d}/s.py`)), cl('o', ['backend/services/other/o.py']), cl('a', ['app/a.py'])], []).get('m').name;
  assert.ok([...n2].length <= 60, n2);
});

test('a box with children and no common folder is named after the folder holding most of its files, never "Root files"', () => {
  const files = ['Gruntfile.js', 'setup.py', 'django/contrib/admin/a.py', 'django/contrib/admin/b.py', 'django/contrib/auth/c.py',
    'django/contrib/auth/d.py', 'django/contrib/e.py', 'django/http/f.py', 'django/http/g.py'];
  const facts = { files: new Map(), shallow: new Map(files.map((f) => [f, {}])), calls: [], imports: [], symbols: new Map() };
  const root = files.slice(0, 2);
  const rest = files.slice(2);
  const clusters = [cl('top', files, [cl('root', root), cl('rest', rest)])];
  const names = nameClusters(facts, clusters, []);
  assert.equal(names.get('top').name, 'django/contrib');
  assert.equal(names.get('root').name, 'Root files');
  // Two such siblings stay apart and neither borrows a root file's name.
  const other = ['README.py', 'django/db/a.py', 'django/db/b.py'];
  const facts2 = { ...facts, shallow: new Map([...files, ...other].map((f) => [f, {}])) };
  const two = nameClusters(facts2, [cl('one', files, [cl('r1', root), cl('x1', rest)]), cl('two', other, [cl('r2', ['README.py']), cl('x2', other.slice(1))])], []);
  assert.equal(two.get('one').name, 'django/contrib');
  assert.equal(two.get('two').name, 'django/db');
});

test('a box with one coordinating file is named after it, not after the busiest part it uses', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-hub-'));
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  write('kit/lamp.py', ['class Lamp:', '    def on(self):', '        return 1', '    def off(self):', '        return 0', '',
    'def brighten(lamp):', '    return lamp.on()', '', 'def dim(lamp):', '    return lamp.off()', ''].join('\n'));
  write('kit/__init__.py', '');
  write('kit/fan.py', ['class Fan:', '    def start(self):', '        return 1', ''].join('\n'));
  write('kit/station.py', ['from .lamp import Lamp, brighten, dim', 'from .fan import Fan', '', 'class Station:', '    def run(self):',
    '        lamp = Lamp()', '        brighten(lamp)', '        dim(lamp)', '        lamp.on()', '        lamp.off()', '        return Fan().start()', ''].join('\n'));
  write('use.py', ['from kit.station import Station', '', 'def show():', '    return Station().run()', ''].join('\n'));
  const facts = await collectFacts(root);
  const names = nameClusters(facts, [cl('kit', ['kit/fan.py', 'kit/lamp.py', 'kit/station.py']), cl('use', ['use.py'])], []);
  // The folder holds nothing else, so ask for the title of a box that is only part of it.
  write('kit/extra.py', 'def unused():\n    return 1\n');
  const partial = nameClusters(await collectFacts(root), [cl('kit', ['kit/fan.py', 'kit/lamp.py', 'kit/station.py']),
    cl('rest', ['use.py', 'kit/extra.py'])], []);
  assert.equal(names.get('kit').name, 'kit');
  assert.equal(partial.get('kit').name, 'Station (station.py)');
});
