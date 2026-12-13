'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computeHealth, readHealthConfig, HEALTH_VERSION } = require('../src/engine/health.cjs');

const DEFAULTS = { functionSizeMax: 150, functionSizeCritical: 300, maxCyclesReported: 50, ignore: [] };
const cl = (id, files, children = []) => ({ id, files, children });

// Synthetic facts: files = {path: lineCount}; fns = [{file, name, start, end, kind?, owner?, bases?}]
function synth({ files, fns = [], calls = [], imports = [], unusedImports = [], notAnalysed = [] }) {
  const f = new Map(Object.entries(files).map(([p, lineCount]) => [p, { file: p, language: p.endsWith('.py') ? 'python' : 'javascript', lineCount }]));
  const symbols = new Map();
  for (const s of fns) {
    const id = `${s.file}::${s.qualifiedName ?? s.name}`;
    symbols.set(id, { id, file: s.file, name: s.name, qualifiedName: s.qualifiedName ?? s.name, kind: s.kind ?? 'function',
      start: s.start ?? 1, end: s.end ?? 5, owner: s.owner ?? null, ...(s.bases ? { bases: s.bases } : {}) });
  }
  const id = (file, name) => `${file}::${name}`;
  return {
    facts: { files: f, symbols, notAnalysed, unusedImports,
      calls: calls.map(([ff, fn, tf, tn, line = 1]) => ({ from: id(ff, fn), to: id(tf, tn), file: ff, line })),
      // every file counts as imported by some outside file, so only the symbol rules decide
      imports: [...imports.map(([fromFile, toFile, line = 1]) => ({ fromFile, toFile, line })),
        ...Object.keys(files).map((toFile) => ({ fromFile: '~outside', toFile, line: 1 }))] },
    id
  };
}

test('H1: a 151-line function is a warning, a 301-line one critical, 150 lines is fine', () => {
  const { facts } = synth({ files: { 'a.py': 900 }, fns: [
    { file: 'a.py', name: 'ok', start: 1, end: 150 },
    { file: 'a.py', name: 'warn', start: 200, end: 350 },
    { file: 'a.py', name: 'big', start: 400, end: 700 },
    { file: 'a.py', name: 'huge', start: 100, end: 400 }
  ] });
  // ok=150 lines, warn=151, big=301, huge=301
  const r = computeHealth(facts, [], [], DEFAULTS);
  const h1 = r.files['a.py'].findings.filter((x) => x.check === 'H1');
  assert.deepEqual(h1.map((x) => [x.symbol, x.severity]).sort(), [['big', 'critical'], ['huge', 'critical'], ['warn', 'warning']]);
  assert.equal(r.counts.long, 3);
  assert.equal(r.version, HEALTH_VERSION);
  assert.ok(h1.every((x) => x.file === 'a.py' && x.line > 0 && x.text));
});

test('H2: package cycle a → b → a is reported once as "a → b → a"; at most maxCyclesReported', () => {
  const { facts } = synth({
    files: { 'a/x.py': 10, 'a/y.py': 10, 'b/z.py': 10 },
    imports: [['a/x.py', 'b/z.py', 3], ['a/y.py', 'b/z.py', 4], ['b/z.py', 'a/x.py', 5], ['a/x.py', 'a/y.py', 6]]
  });
  const r = computeHealth(facts, [], [], DEFAULTS);
  assert.deepEqual(r.cycles, ['a → b → a']);
  assert.equal(r.counts.cycles, 1);
  const f = Object.values(r.files).flatMap((x) => x.findings).filter((x) => x.check === 'H2');
  assert.equal(f.length, 1);

  // many two-package cycles are capped
  const files = {}; const imports = [];
  for (let i = 0; i < 30; i++) {
    const p = `p${String(i).padStart(2, '0')}`, q = `q${String(i).padStart(2, '0')}`;
    files[`${p}/m.py`] = 5; files[`${q}/m.py`] = 5;
    imports.push([`${p}/m.py`, `${q}/m.py`], [`${q}/m.py`, `${p}/m.py`]);
  }
  const capped = computeHealth(synth({ files, imports }).facts, [], [], { ...DEFAULTS, maxCyclesReported: 10 });
  assert.equal(capped.cycles.length, 10);
  assert.equal(capped.counts.cycles, 10);
  const again = computeHealth(synth({ files, imports }).facts, [], [], { ...DEFAULTS, maxCyclesReported: 10 });
  assert.deepEqual(again.cycles, capped.cycles);
});

test('H3: a public function with no caller from another file is possibly unused, with the caveat text', () => {
  const { facts } = synth({
    files: { 'a.py': 20, 'b.py': 20 },
    fns: [{ file: 'a.py', name: 'lonely' }, { file: 'a.py', name: 'used' }, { file: 'a.py', name: '_helper' },
      { file: 'a.py', name: 'selfonly' }, { file: 'b.py', name: 'caller' }],
    calls: [['b.py', 'caller', 'a.py', 'used'], ['a.py', 'selfonly', 'a.py', 'selfonly'], ['a.py', 'used', 'a.py', '_helper']]
  });
  const r = computeHealth(facts, [], [], DEFAULTS);
  const h3 = r.files['a.py'].findings.filter((x) => x.check === 'H3').map((x) => x.symbol).sort();
  assert.deepEqual(h3, ['lonely', 'selfonly']);
  for (const x of r.files['a.py'].findings.filter((y) => y.check === 'H3')) {
    assert.ok(x.text.endsWith(' — possibly unused (no static caller found; dynamic calls are not seen)'), x.text);
    assert.equal(x.severity, 'warning');
  }
  assert.equal(r.counts.unused, 3); // lonely, selfonly, and caller in b.py
});

test('framework-called symbols are not flagged', () => {
  const { facts, id } = synth({
    files: { 'app.py': 80, 'main.jsx': 10, 'tests/test_app.py': 20, 'conftest.py': 10 },
    fns: [
      { file: 'app.py', name: 'handler' }, { file: 'app.py', name: 'cli_cmd' }, { file: 'app.py', name: 'run' },
      { file: 'app.py', name: 'deco' }, { file: 'app.py', name: 'api_fn' }, { file: 'app.py', name: 'exported' },
      { file: 'app.py', name: 'Base', kind: 'class' },
      { file: 'app.py', name: 'Child', kind: 'class', bases: ['Base'] },
      { file: 'app.py', name: 'Plain', kind: 'class' },
      { file: 'app.py', name: 'hook', qualifiedName: 'Base.hook', kind: 'method', owner: 'app.py::Base' },
      { file: 'app.py', name: 'hook', qualifiedName: 'Child.hook', kind: 'method', owner: 'app.py::Child' },
      { file: 'app.py', name: 'run', qualifiedName: 'Ext.run', kind: 'method', owner: 'app.py::Ext' },
      { file: 'app.py', name: 'Ext', kind: 'class', bases: ['threading.Thread'] },
      { file: 'app.py', name: '__init__', qualifiedName: 'Plain.__init__', kind: 'method', owner: 'app.py::Plain' },
      { file: 'main.jsx', name: 'render' },
      { file: 'tests/test_app.py', name: 'helper' }, { file: 'conftest.py', name: 'fixture_x' }
    ],
    calls: []
  });
  const E = (kind, name, symbolName) => ({ id: `e-${name}`, kind, name, file: 'app.py', line: 1, symbol: id('app.py', symbolName) });
  const entries = [E('route', 'GET /', 'handler'), E('cli', 'cmd', 'cli_cmd'), E('main', 'main', 'run'),
    E('decorator', 'deco', 'deco'), E('api', 'api', 'api_fn'), E('export', 'exported', 'exported')];
  const r = computeHealth(facts, [], entries, DEFAULTS);
  const h3 = Object.values(r.files).flatMap((x) => x.findings).filter((x) => x.check === 'H3');
  // Only render (nobody calls it) and Plain / Base.hook are legitimately flagged candidates; nothing framework-called.
  const flagged = h3.map((x) => `${x.file}:${x.symbol}`).sort();
  for (const bad of ['app.py:handler', 'app.py:cli_cmd', 'app.py:run', 'app.py:deco', 'app.py:api_fn', 'app.py:exported',
    'app.py:Child.hook', 'app.py:Ext.run', 'app.py:Plain.__init__', 'tests/test_app.py:helper', 'conftest.py:fixture_x']) {
    assert.ok(!flagged.includes(bad), `${bad} wrongly flagged: ${flagged}`);
  }
  assert.ok(flagged.includes('main.jsx:render'), flagged.join(','));
});

test('H4: unusedImports become H4 warnings', () => {
  const { facts } = synth({ files: { 'a.py': 10 }, unusedImports: [{ file: 'a.py', line: 2, name: 'os', module: 'os' }] });
  const r = computeHealth(facts, [], [], DEFAULTS);
  const [f] = r.files['a.py'].findings;
  assert.equal(f.check, 'H4'); assert.equal(f.line, 2); assert.equal(f.severity, 'warning');
  assert.match(f.text, /os/);
  assert.equal(r.counts.imports, 1);
});

test('.healthignore patterns and health-config.json overrides apply; invalid config falls back to defaults', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-health-'));
  assert.deepEqual(await readHealthConfig(dir), DEFAULTS);
  fs.writeFileSync(path.join(dir, '.healthignore'), '# comment\n\nvendor/*\n*/gen_*.py\n');
  fs.mkdirSync(path.join(dir, '.architecture-assessment'));
  const cfg = path.join(dir, '.architecture-assessment', 'health-config.json');
  fs.writeFileSync(cfg, JSON.stringify({ functionSizeMax: 80, maxCyclesReported: 5000 }));
  const c = await readHealthConfig(dir);
  assert.equal(c.functionSizeMax, 80);
  assert.equal(c.maxCyclesReported, 200);
  assert.deepEqual(c.ignore, ['vendor/*', '*/gen_*.py']);
  fs.writeFileSync(cfg, JSON.stringify({ functionSizeMax: 5 }));
  assert.equal((await readHealthConfig(dir)).functionSizeMax, 50);
  fs.writeFileSync(cfg, '{not json');
  assert.deepEqual((await readHealthConfig(dir)).functionSizeMax, 150);
  fs.writeFileSync(cfg, JSON.stringify({ functionSizeMax: 'lots' }));
  assert.equal((await readHealthConfig(dir)).functionSizeMax, 150);

  const { facts } = synth({ files: { 'vendor/v.py': 500, 'pkg/gen_x.py': 500, 'pkg/real.py': 500 },
    fns: ['vendor/v.py', 'pkg/gen_x.py', 'pkg/real.py'].map((file) => ({ file, name: 'f', start: 1, end: 400 })) });
  const r = computeHealth(facts, [], [], { ...DEFAULTS, ignore: ['vendor/*', '*/gen_*.py'] });
  assert.deepEqual(Object.keys(r.files), ['pkg/real.py']);
});

test('scores: a file with no findings scores 100; critical lowers more than warning; box and map scores are size-weighted; same input gives the same report', () => {
  const { facts } = synth({
    files: { 'a/clean.py': 100, 'a/warn.py': 100, 'b/crit.py': 300 },
    fns: [{ file: 'a/warn.py', name: 'w', start: 1, end: 200 }, { file: 'b/crit.py', name: 'c', start: 1, end: 310 }],
    calls: [['a/clean.py', 'x', 'a/warn.py', 'w'], ['a/clean.py', 'x', 'b/crit.py', 'c']]
  });
  facts.symbols.set('a/clean.py::x', { id: 'a/clean.py::x', file: 'a/clean.py', name: 'x', qualifiedName: 'x', kind: 'function', start: 1, end: 3, owner: null });
  const clusters = [cl('A', ['a/clean.py', 'a/warn.py']), cl('B', ['b/crit.py'])];
  const r = computeHealth(facts, clusters, [], DEFAULTS);
  assert.equal(r.files['a/clean.py'].score, 100 - 10); // x itself has no caller: one H3
  assert.equal(r.files['a/warn.py'].score, 90);
  assert.equal(r.files['b/crit.py'].score, 75);
  assert.ok(r.files['b/crit.py'].score < r.files['a/warn.py'].score);
  // A: (90*100 + 90*100) / 200 ; B: 75 ; map: (90*200 + 75*300) / 500 = 81
  assert.equal(r.boxes.A.score, 90);
  assert.equal(r.boxes.B.score, 75);
  assert.equal(r.score, 81);
  assert.deepEqual(r.boxes.B.counts, { long: 1, cycles: 0, unused: 0, imports: 0 });
  const clean = computeHealth(synth({ files: { 'z.py': 10 } }).facts, [], [], DEFAULTS);
  assert.equal(clean.files['z.py'].score, 100);
  assert.equal(clean.score, 100);
  assert.equal(JSON.stringify(computeHealth(facts, clusters, [], DEFAULTS)), JSON.stringify(r));
});

test('skips unparsed files and says so', () => {
  const { facts } = synth({ files: { 'ok.py': 10 }, notAnalysed: [
    { file: 'bad.py', reason: 'not analysed: Python parse failure' },
    { file: 'docs/x.md', reason: 'docs or examples' },
    { file: 'a.py', reason: 'not analysed: Python interpreter not found' }] });
  const r = computeHealth(facts, [], [], DEFAULTS);
  assert.deepEqual(r.skipped, ['a.py', 'bad.py']);
  assert.ok(r.files['ok.py']);
});

test('nested functions are never flagged; a method called by a sibling in its own file is used', () => {
  const { facts } = synth({
    files: { 'a.py': 50 },
    fns: [
      { file: 'a.py', name: 'Advisor', kind: 'class' },
      { file: 'a.py', name: 'ask', qualifiedName: 'Advisor.ask', kind: 'method', owner: 'a.py::Advisor' },
      { file: 'a.py', name: 'reset', qualifiedName: 'Advisor.reset', kind: 'method', owner: 'a.py::Advisor' },
      { file: 'a.py', name: 'processLine', qualifiedName: 'Advisor.ask.processLine', kind: 'function', owner: 'a.py::Advisor.ask' },
      { file: 'a.py', name: 'orphan', qualifiedName: 'Advisor.orphan', kind: 'method', owner: 'a.py::Advisor' }
    ],
    calls: [['a.py', 'Advisor.ask', 'a.py', 'Advisor.ask.processLine'], ['a.py', 'Advisor.ask', 'a.py', 'Advisor.reset']]
  });
  const r = computeHealth(facts, [], [], DEFAULTS);
  const flagged = r.files['a.py'].findings.filter((x) => x.check === 'H3').map((x) => x.symbol).sort();
  assert.deepEqual(flagged, ['Advisor', 'Advisor.ask', 'Advisor.orphan']);
});

test('H3 with the real extractor: a symbol imported by name in another file is used (JSX, references, Python)', async () => {
  const { collectFacts } = require('../src/engine/facts.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-health-real-'));
  fs.mkdirSync(path.join(dir, 'app'));
  fs.writeFileSync(path.join(dir, 'app', 'comp.tsx'), 'export function Widget() { return null; }\nexport function Spare() { return null; }\n');
  fs.writeFileSync(path.join(dir, 'app', 'root.tsx'), 'import { Widget } from "./comp";\nexport const App = () => <Widget />;\nexport const routes = { Component: Widget };\n');
  fs.writeFileSync(path.join(dir, 'app', 'util.py'), 'def helper():\n    return 1\n\ndef spare():\n    return 2\n');
  fs.writeFileSync(path.join(dir, 'app', 'main.py'), 'from app.util import helper\n\nREF = helper\n');
  const facts = await collectFacts(dir);
  const r = computeHealth(facts, [], [], DEFAULTS);
  const flagged = Object.values(r.files).flatMap((f) => f.findings).filter((x) => x.check === 'H3').map((x) => `${x.file}:${x.symbol}`);
  assert.ok(!flagged.includes('app/comp.tsx:Widget'), flagged.join(','));
  assert.ok(!flagged.includes('app/util.py:helper'), flagged.join(','));
  assert.ok(flagged.includes('app/comp.tsx:Spare'), flagged.join(','));
  assert.ok(flagged.includes('app/util.py:spare'), flagged.join(','));
});

async function realHealth(files) {
  const { collectFacts } = require('../src/engine/facts.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-health-rule-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const r = computeHealth(await collectFacts(dir), [], [], DEFAULTS);
  return Object.values(r.files).flatMap((f) => f.findings).filter((x) => x.check === 'H3').map((x) => `${x.file}:${x.symbol}`).sort();
}

test('H3 rule 1: a file nobody imports is loaded by convention, its symbols are not flagged', async () => {
  const flagged = await realHealth({
    'app/routes/page.tsx': 'export default function Page() { return null; }\nexport function meta() { return []; }\n',
    'app/lib.ts': 'export function used() { return 1; }\n',
    'app/entry.ts': 'import { used } from "./lib";\nexport const x = used();\n',
    'cli/run.py': 'def go():\n    return 1\n'
  });
  assert.deepEqual(flagged, []);
});

test('H3 rule 2: a same-file reference (JSX, object value, Python name) counts as use', async () => {
  const flagged = await realHealth({
    'app/comp.tsx': 'function Helper() { return null; }\nfunction Tag() { return null; }\nfunction Gone() { return null; }\nexport const routes = { Component: Helper };\nexport const view = () => <Tag />;\n',
    'app/root.tsx': 'import { routes } from "./comp";\nexport const r = routes;\n',
    'pkg/util.py': 'def helper():\n    return 1\n\ndef gone():\n    return 2\n\nREF = [helper]\n',
    'pkg/main.py': 'from pkg.util import REF\n\nprint(REF)\n'
  });
  assert.ok(!flagged.includes('app/comp.tsx:Helper') && !flagged.includes('app/comp.tsx:Tag'), flagged.join(','));
  assert.ok(!flagged.includes('pkg/util.py:helper'), flagged.join(','));
  assert.ok(flagged.includes('app/comp.tsx:Gone') && flagged.includes('pkg/util.py:gone'), flagged.join(','));
});

test('H3 rule 3: a default import resolves to the default export whatever its local name', async () => {
  const flagged = await realHealth({
    'app/comp.tsx': 'export default function Page() { return null; }\nexport function Other() { return null; }\n',
    'app/root.tsx': 'import Anything from "./comp";\nexport const r = Anything;\n'
  });
  assert.ok(!flagged.includes('app/comp.tsx:Page'), flagged.join(','));
  assert.ok(flagged.includes('app/comp.tsx:Other'), flagged.join(','));
});

test('H3: a barrel re-export (`export { X } from`, `export *`) counts as an import of the name', async () => {
  const flagged = await realHealth({
    'lib/a.ts': 'export function named() { return 1; }\nexport function other() { return 2; }\n',
    'lib/b.ts': 'export function viaStar() { return 1; }\n',
    'lib/index.ts': 'export { named } from "./a";\nexport * from "./b";\n',
    'app/use.ts': 'import { named, viaStar } from "../lib/index";\nexport const v = [named, viaStar];\n'
  });
  assert.ok(!flagged.includes('lib/a.ts:named') && !flagged.includes('lib/b.ts:viaStar'), flagged.join(','));
  assert.ok(flagged.includes('lib/a.ts:other'), flagged.join(','));
});

test('H3 round 3 rule 1: a decorated function or method is never flagged (FastAPI handlers, fixtures)', async () => {
  const flagged = await realHealth({
    'api/routes.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n\n@router.get("/p")\ndef list_persons():\n    return []\n\ndef plain_unused():\n    return 1\n',
    'api/main.py': 'from api.routes import router\n\nprint(router)\n',
    'svc/core.py': 'import functools\n\nclass Svc:\n    @functools.cache\n    def cached(self):\n        return 1\n\n    def bare(self):\n        return 2\n',
    'svc/use.py': 'from svc.core import Svc\n\nSvc()\n'
  });
  assert.ok(!flagged.includes('api/routes.py:list_persons') && !flagged.includes('svc/core.py:Svc.cached'), flagged.join(','));
  assert.ok(flagged.includes('api/routes.py:plain_unused') && flagged.includes('svc/core.py:Svc.bare'), flagged.join(','));
});

test('H3 round 3 rule 2: a name used as attribute or property anywhere in analysed code is not flagged', async () => {
  const flagged = await realHealth({
    'repo/ports.py': 'class Repo:\n    def get_ancestors(self):\n        return []\n\n    def never_called(self):\n        return 1\n',
    'repo/use.py': 'from repo.ports import Repo as _R\n\ndef go(repo):\n    return repo.get_ancestors()\n',
    'web/api.ts': 'export function loadAll() { return 1; }\nexport function lonely() { return 2; }\n',
    'web/use.ts': 'import "./api";\nimport { make } from "./make";\nexport const x = make().loadAll();\n',
    'web/make.ts': 'export const make = () => ({} as any);\n'
  });
  assert.ok(!flagged.includes('repo/ports.py:Repo.get_ancestors') && !flagged.includes('web/api.ts:loadAll'), flagged.join(','));
  assert.ok(flagged.includes('repo/ports.py:Repo.never_called') && flagged.includes('web/api.ts:lonely'), flagged.join(','));
});

test('H3 round 4 rule 1: names a Python package __init__ re-exports count as imported', async () => {
  const flagged = await realHealth({
    'pkg/__init__.py': '',
    'pkg/sub/__init__.py': 'from .mod import thing as thing\n',
    'pkg/sub/mod.py': 'def thing():\n    return 1\n\ndef other():\n    return 2\n'

  });
  assert.ok(!flagged.includes('pkg/sub/mod.py:thing'), flagged.join(','));
  assert.ok(flagged.includes('pkg/sub/mod.py:other'), flagged.join(','));
});

test('H3 round 4 rule 2: public API of a package root is not flagged; private and non-API files still are', async () => {
  const flagged = await realHealth({
    'lib/__init__.py': 'from .core import Context\n',
    'lib/core.py': 'from .util import used_one\n\nclass Context:\n    def forward(self):\n        return used_one()\n\n    def _hidden(self):\n        return 1\n\ndef helper_pub():\n    return 1\n\ndef _priv():\n    return 2\n',
    'lib/util.py': 'def used_one():\n    return 1\n\ndef lonely():\n    return 2\n'
  });
  for (const ok of ['lib/core.py:Context', 'lib/core.py:Context.forward', 'lib/core.py:helper_pub']) assert.ok(!flagged.includes(ok), `${ok} in ${flagged}`);
  assert.ok(flagged.includes('lib/util.py:lonely'), flagged.join(','));
  assert.ok(flagged.includes('lib/core.py:_priv'), flagged.join(','));
});

test('H3 round 4 rule 3: file and container protocol methods are called by Python itself', async () => {
  const flagged = await realHealth({
    'io/stream.py': 'class Wrapper:\n    def writelines(self, lines):\n        return None\n\n    def seekable(self):\n        return False\n\n    def custom_unused(self):\n        return 1\n',
    'io/use.py': 'from io.stream import Wrapper\n\nWrapper\n'
  });
  assert.ok(!flagged.includes('io/stream.py:Wrapper.writelines') && !flagged.includes('io/stream.py:Wrapper.seekable'), flagged.join(','));
  assert.ok(flagged.includes('io/stream.py:Wrapper.custom_unused'), flagged.join(','));
});

test('.healthignore: a trailing slash matches the whole directory, a bare name matches any path segment', () => {
  const { facts } = synth({ files: { 'vendor/v.py': 500, 'vendor/deep/w.py': 500, 'src/build/gen.py': 500, 'src/real.py': 500 },
    fns: ['vendor/v.py', 'vendor/deep/w.py', 'src/build/gen.py', 'src/real.py'].map((file) => ({ file, name: 'f', start: 1, end: 400 })) });
  const r = computeHealth(facts, [], [], { ...DEFAULTS, ignore: ['vendor/', 'build/'] });
  assert.deepEqual(Object.keys(r.files), ['src/real.py']);
});

test('a box with at least one finding never scores 100; neither does the map', () => {
  // One H3 in a 1-line file next to a 1000-line clean file rounds to 100 without the cap.
  const { facts } = synth({ files: { 'a/big.py': 1000, 'a/tiny.py': 1 }, fns: [{ file: 'a/tiny.py', name: 'lonely', start: 1, end: 1 }] });
  const r = computeHealth(facts, [cl('A', ['a/big.py', 'a/tiny.py'])], [], DEFAULTS);
  assert.equal(r.counts.unused, 1);
  assert.equal(r.boxes.A.score, 99);
  assert.equal(r.score, 99);
});

test('a box with no analysed files has no score; the report keeps the skipped files and reasons', () => {
  const { facts } = synth({ files: { 'js/a.js': 10 }, notAnalysed: [
    { file: 'py/a.py', reason: 'not analysed: Python interpreter not found' },
    { file: 'py/b.py', reason: 'not analysed: Python interpreter not found' }] });
  const r = computeHealth(facts, [cl('JS', ['js/a.js']), cl('PY', ['py/a.py', 'py/b.py'])], [], DEFAULTS);
  assert.equal(r.boxes.PY.score, null);
  assert.equal(r.boxes.JS.score, 100);
  assert.deepEqual(r.skippedReasons, { 'not analysed: Python interpreter not found': 2 });
  const none = computeHealth(synth({ files: {}, notAnalysed: [{ file: 'a.py', reason: 'not analysed: Python interpreter not found' }] }).facts,
    [cl('PY', ['a.py'])], [], DEFAULTS);
  assert.equal(none.score, null, 'nothing analysed: no map score');
  assert.equal(none.boxes.PY.score, null);
});

test('H3 findings carry a note when the reference scan stopped at its size limit', () => {
  const { facts } = synth({ files: { 'a.py': 10 }, fns: [{ file: 'a.py', name: 'lonely' }] });
  assert.ok(!computeHealth(facts, [], [], DEFAULTS).files['a.py'].findings[0].text.includes('not fully scanned'));
  facts.referencesIncomplete = true;
  const r = computeHealth(facts, [], [], DEFAULTS);
  const h3 = r.files['a.py'].findings.find((x) => x.check === 'H3');
  assert.match(h3.text, /references were not fully scanned/);
  assert.equal(r.referencesIncomplete, true);
});

test('H3: identifiers in files outside the map (tests, docs) and string literals equal to a name count as references', async () => {
  const flagged = await realHealth({
    'lib/__init__.py': '',
    'lib/core.py': 'class Box:\n    def by_test(self):\n        return 1\n\n    def by_string(self):\n        return 2\n\n    def truly_unused(self):\n        return 3\n',
    'lib/use.py': 'from lib.core import Box\n\nNAMES = {"by_string"}\nBox()\n',
    'tests/test_core.py': 'from lib.core import Box\n\ndef test_it():\n    assert Box().by_test() == 1\n',
    'web/api.ts': 'export function viaTest() { return 1; }\nexport function viaString() { return 2; }\nexport function trulyUnused() { return 3; }\n',
    'web/use.ts': 'import "./api";\nexport const names = ["viaString"];\n',
    'web/api.test.ts': 'import * as api from "./api";\napi.viaTest();\n'
  });
  for (const ok of ['lib/core.py:Box.by_test', 'lib/core.py:Box.by_string', 'web/api.ts:viaTest', 'web/api.ts:viaString']) {
    assert.ok(!flagged.includes(ok), `${ok} in ${flagged}`);
  }
  assert.ok(flagged.includes('lib/core.py:Box.truly_unused') && flagged.includes('web/api.ts:trulyUnused'), flagged.join(','));
});

test('H3: a file over the Python fact budget still lends its names as references', async () => {
  const calls = Array.from({ length: 16000 }, (_, i) => `    box.helper_${i % 7}()\n`).join('');
  const flagged = await realHealth({
    'lib/__init__.py': '',
    'lib/core.py': 'class Box:\n    def bump_version(self):\n        return 1\n\n    def truly_unused(self):\n        return 3\n',
    'lib/use.py': 'from lib.core import Box\n\nBox()\n',
    'tests/test_big.py': `from lib.core import Box\n\ndef test_many():\n    box = Box()\n${calls}    box.bump_version()\n`
  });
  assert.ok(!flagged.includes('lib/core.py:Box.bump_version'), flagged.join(','));
  assert.ok(flagged.includes('lib/core.py:Box.truly_unused'), flagged.join(','));
});
