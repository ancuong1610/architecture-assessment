'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runNativeEngine, GENERATOR } = require('../src/engine/index.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'native-engine', 'pyapp');

async function temp() { return fs.mkdtemp(path.join(os.tmpdir(), 'engine-run-')); }
async function copyOfPyapp() {
  const dir = await temp();
  await fs.cp(FIXTURE, dir, { recursive: true });
  return dir;
}
async function put(root, files) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
}
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const leaves = list => list.flatMap(c => c.components.length ? leaves(c.components) : [c]);

test('contract: output parses, nothing undeclared, generator is stamped', async () => {
  const root = await copyOfPyapp();
  const { analysis, stats } = await runNativeEngine(root);
  const text = await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8');
  const parsed = parseAnalysis(text);
  assert.equal(parsed.undeclared, 0);
  assert.equal(parsed.metadata.generator, GENERATOR);
  assert.match(GENERATOR, /^alpha-native@\d+\.\d+\.\d+/);
  assert.equal(analysis.metadata.format_version, 'v1');
  assert.ok(stats.boxes >= 1 && stats.files >= 5 && stats.edges >= 1 && stats.ms >= 0);
  for (const c of parsed.components.values()) {
    assert.ok(c.keyEntities.length >= 1 && c.keyEntities[0].file && c.keyEntities[0].line, c.id);
    assert.ok(!/\+\s*\d/.test(c.title), c.title);
  }
  for (const r of parsed.relations) {
    assert.ok(r.label && r.label !== 'calls' && r.label !== 'references', r.label);
  }
});

test('coverage: each analysed file in exactly one leaf; other files listed with a reason', async () => {
  const root = await copyOfPyapp();
  const { analysis } = await runNativeEngine(root);
  const owners = new Map();
  for (const leaf of leaves(analysis.components)) {
    const ids = new Set(leaf.file_methods);
    for (const [file, entry] of Object.entries(analysis.files)) {
      if (Object.values(entry.methods).some(row => ids.has(row[4]))) owners.set(file, (owners.get(file) ?? 0) + 1);
    }
  }
  for (const file of Object.keys(analysis.files)) assert.equal(owners.get(file), 1, file);
  const summary = analysis.metadata.file_coverage_summary;
  const listed = new Map(summary.not_analyzed_files.map(e => [e.file, e.reason]));
  assert.equal(listed.get('tool.go'), 'not analysed: Go');
  assert.ok(listed.has('README.md'));
  assert.equal(summary.analyzed + summary.not_analyzed, summary.total_files);
  assert.equal(summary.not_analyzed, summary.not_analyzed_files.length);
  assert.equal(Object.values(summary.not_analyzed_by_reason).reduce((a, b) => a + b, 0), summary.not_analyzed);
  // tool.go stays a folder-level leaf member as a module pseudo-symbol.
  assert.ok(analysis.files['tool.go'] && Object.values(analysis.files['tool.go'].methods)[0][2] === 'MODULE');
});

test('flows.json has entries and paths and contains the cli entry', async () => {
  const root = await copyOfPyapp();
  const { flows } = await runNativeEngine(root);
  const onDisk = await read(path.join(root, '.architecture-assessment', 'flows.json'));
  assert.deepEqual(onDisk, flows);
  assert.ok(flows.entries.some(e => e.kind === 'cli'));
  for (const e of flows.entries) assert.deepEqual(Object.keys(e).sort(), ['file', 'id', 'kind', 'line', 'name']);
  for (const p of flows.paths) {
    assert.ok(flows.entries.some(e => e.id === p.entry));
    for (const s of p.steps) assert.deepEqual(Object.keys(s).sort(), ['file', 'label', 'line', 'symbol']);
  }
});

test('no supported language: folder-level boxes, everything listed, no throw', async () => {
  const root = await temp();
  await put(root, { 'cmd/main.go': 'package main\nfunc main() {}\n', 'pkg/util.go': 'package pkg\n', 'README.md': '# hi\n' });
  const { analysis } = await runNativeEngine(root);
  parseAnalysis(JSON.stringify(analysis));
  const boxes = leaves(analysis.components);
  assert.ok(boxes.length >= 1);
  const rows = Object.entries(analysis.files).filter(([f]) => f.endsWith('.go'));
  assert.equal(rows.length, 2);
  for (const [, entry] of rows) assert.equal(Object.values(entry.methods)[0][2], 'MODULE');
  const listed = new Map(analysis.metadata.file_coverage_summary.not_analyzed_files.map(e => [e.file, e.reason]));
  assert.equal(listed.get('cmd/main.go'), 'not analysed: Go');
  assert.equal(listed.get('pkg/util.go'), 'not analysed: Go');
  assert.ok(listed.has('README.md'));
  assert.equal(analysis.edges.length, 0);
});

test('only a README: empty components, still valid', async () => {
  const root = await temp();
  await put(root, { 'README.md': '# hi\n' });
  const { analysis } = await runNativeEngine(root);
  assert.deepEqual(analysis.components, []);
  parseAnalysis(await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8'));
});

test('abort after grouping: rejects, previous file byte-identical, no temp files', async () => {
  const root = await copyOfPyapp();
  const dir = path.join(root, '.codeboarding');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'analysis.json');
  await fs.writeFile(file, '{"previous":true}\n');
  const controller = new AbortController();
  await assert.rejects(runNativeEngine(root, {
    signal: controller.signal,
    onProgress: m => { if (m === 'Grouping into boxes') controller.abort(); }
  }), { name: 'AbortError' });
  assert.equal(await fs.readFile(file, 'utf8'), '{"previous":true}\n');
  assert.deepEqual((await fs.readdir(dir)).filter(n => n.endsWith('.tmp')), []);
  await assert.rejects(fs.access(path.join(root, '.architecture-assessment', 'flows.json')));
});

test('progress messages come in order', async () => {
  const root = await copyOfPyapp();
  const seen = [];
  await runNativeEngine(root, { onProgress: m => seen.push(m) });
  assert.deepEqual(seen, ['Reading code', 'Finding entry points', 'Grouping into boxes', 'Linking boxes', 'Writing the map']);
});

test('validation failure keeps the previous file and leaves no temp files', async () => {
  const root = await copyOfPyapp();
  const dir = path.join(root, '.codeboarding');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'analysis.json');
  await fs.writeFile(file, '{"previous":true}\n');
  await assert.rejects(runNativeEngine(root, { _compose: () => ({ metadata: { format_version: 'v0' } }) }), /format_version/);
  assert.equal(await fs.readFile(file, 'utf8'), '{"previous":true}\n');
  assert.deepEqual((await fs.readdir(dir)).filter(n => n.endsWith('.tmp')), []);
});

test('naming override renames a known box, ignores unknown ids, keeps other names', async () => {
  const root = await copyOfPyapp();
  const base = (await runNativeEngine(root, { outputDir: path.join(root, 'out0') })).analysis;
  const top = base.components[0].component_id;
  let received;
  const { analysis } = await runNativeEngine(root, {
    outputDir: path.join(root, 'out1'),
    naming: async levels => { received = levels; return new Map([[top, { name: 'X' }], ['nope', { name: 'Y' }]]); }
  });
  assert.ok(Array.isArray(received) && received.length >= 1);
  assert.equal(analysis.components[0].name, 'X');
  assert.equal(analysis.components[0].description, base.components[0].description);
  assert.deepEqual(analysis.components.slice(1).map(c => c.name), base.components.slice(1).map(c => c.name));
  assert.ok(await fs.stat(path.join(root, 'out1', 'flows.json')));
});

test('CLI structure prints stats and the generator', async () => {
  const root = await copyOfPyapp();
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'structure', root, '--json'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.generator, GENERATOR);
  assert.ok(out.stats.boxes >= 1);
  const plain = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'structure', root], { encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.stdout.includes(GENERATOR));
});

test('naming guard: empty, over-long, "+N" and sibling-duplicate names are dropped, the deterministic name stays', async () => {
  const root = await copyOfPyapp();
  const base = (await runNativeEngine(root, { outputDir: path.join(root, 'out0') })).analysis;
  const [a, b, c] = base.components.map(x => x.component_id);
  const [nameA, nameB, nameC] = base.components.map(x => x.name);
  const pick = async naming => (await runNativeEngine(root, { outputDir: path.join(root, 'out-' + Math.random()), naming })).analysis;
  // Each bad name is dropped on its own.
  for (const bad of ['', '   ', 'x'.repeat(61), 'Helpers +2 files', 'Helpers + 3', nameB]) {
    const analysis = await pick(async () => new Map([[a, { name: bad, description: 'kept description' }]]));
    assert.equal(analysis.components[0].name, nameA, JSON.stringify(bad));
    assert.equal(analysis.components[0].description, 'kept description');
  }
  // Exactly 60 characters is fine, and a name that duplicates a sibling's new name is dropped.
  const sixty = 'y'.repeat(60);
  const analysis = await pick(async () => new Map([[a, { name: sixty }], [b, { name: sixty }], [c, { name: 'Services' }]]));
  assert.deepEqual(analysis.components.map(x => x.name), [sixty, nameB, 'Services']);
  assert.equal(analysis.metadata.naming, 'local', 'no source given: not labelled as AI');
});

test('naming guard: a hook that throws or rejects still completes with deterministic names and a warning', async () => {
  const root = await copyOfPyapp();
  const base = (await runNativeEngine(root, { outputDir: path.join(root, 'out0') })).analysis;
  for (const naming of [async () => { throw new Error('model offline'); }, () => { throw new Error('sync boom'); }]) {
    const outputDir = path.join(root, 'out-' + Math.random());
    const result = await runNativeEngine(root, { outputDir, naming });
    assert.deepEqual(result.analysis.components.map(x => x.name), base.components.map(x => x.name));
    assert.match(result.warnings[0], /AI naming failed: (model offline|sync boom)/);
    assert.deepEqual(result.analysis.metadata.warnings, result.warnings);
    assert.equal(result.analysis.metadata.naming, 'local');
    assert.equal(parseAnalysis(await fs.readFile(path.join(outputDir, 'analysis.json'), 'utf8')).undeclared, 0);
  }
  // Cancelling still rejects the whole run.
  const controller = new AbortController();
  await assert.rejects(runNativeEngine(root, { outputDir: path.join(root, 'out-abort'), signal: controller.signal,
    naming: async () => { controller.abort(); throw new Error('late'); } }), { name: 'AbortError' });
});

test('naming hook receives key entities, entry names and relation labels; an AI source label is recorded', async () => {
  const root = await copyOfPyapp();
  let levels;
  const { analysis } = await runNativeEngine(root, { outputDir: path.join(root, 'out'),
    naming: async received => { levels = received; const map = new Map([[received[0][0].id, { name: 'Core logic' }]]); map.source = 'ai:claude'; return map; } });
  const [first] = levels[0];
  assert.ok(first.keyEntities.length >= 1 && first.keyEntities[0].qualifiedName && first.keyEntities[0].file);
  assert.ok(levels[0].some(c => c.entries.length >= 1), 'an entry box lists its entry names');
  assert.ok(levels[0].some(c => c.relations.length >= 1 && c.relations.every(r => r.label && r.to)));
  assert.equal(analysis.metadata.naming, 'ai:claude');
});

test('speed guard: 600 Python + 100 TS files with cross-calls finish under 20 s', async () => {
  const root = await temp();
  try {
    const files = {};
    const PY = 600, TS = 100, FUNCS = 5;
    for (let i = 0; i < PY; i += 1) {
      const pkg = `pkg/group_${Math.floor(i / 20)}`;
      const next = (i + 1) % PY;
      const other = (i * 7 + 3) % PY;
      const imp = m => `from pkg.group_${Math.floor(m / 20)} import mod_${m}`;
      let src = `${imp(next)}\n${imp(other)}\n\n`;
      for (let f = 0; f < FUNCS; f += 1) {
        const callee = f + 1 < FUNCS ? `fn_${f + 1}(x)` : `mod_${next}.fn_0(x)`;
        src += `def fn_${f}(x):\n    y = ${callee}\n    return mod_${other}.fn_${f}(y)\n\n`;
      }
      files[`${pkg}/mod_${i}.py`] = src;
      if (i % 20 === 0) files[`${pkg}/__init__.py`] = '';
    }
    files['pkg/__init__.py'] = '';
    files['pkg/main.py'] = 'from pkg.group_0 import mod_0\n\ndef main():\n    return mod_0.fn_0(1)\n\nif __name__ == "__main__":\n    main()\n';
    files['package.json'] = JSON.stringify({ name: 'synthetic', version: '1.0.0' });
    for (let i = 0; i < TS; i += 1) {
      const next = (i + 1) % TS;
      let src = `import * as next from './mod_${next}';\n\n`;
      for (let f = 0; f < FUNCS; f += 1) {
        const callee = f + 1 < FUNCS ? `fn${f + 1}(x)` : `next.fn0(x)`;
        src += `export function fn${f}(x: number): number {\n  const y = ${callee};\n  return y + ${f};\n}\n\n`;
      }
      files[`web/src/mod_${i}.ts`] = src;
    }
    await put(root, files);
    const started = Date.now();
    const { stats } = await runNativeEngine(root);
    const ms = Date.now() - started;
    assert.ok(stats.files >= 700, `analysed ${stats.files} files`);
    assert.ok(stats.boxes >= 2 && stats.edges >= 100, `boxes ${stats.boxes}, edges ${stats.edges}`);
    assert.ok(ms < 20000, `engine took ${ms} ms (budget 20000)`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('content_hash is the 16-char evidence sourceHash of the file text', async () => {
  const { sourceHash } = require('../src/unified-evidence.cjs');
  const root = await copyOfPyapp();
  const { analysis } = await runNativeEngine(root);
  const parsed = parseAnalysis(await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8'));
  for (const file of Object.keys(analysis.files)) {
    if (!analysis.files[file].content_hash) continue;
    const text = await fs.readFile(path.join(root, file), 'utf8');
    assert.equal(analysis.files[file].content_hash, sourceHash(text), file);
    assert.match(parsed.files.get(file).contentHash, /^[a-f0-9]{16}$/, file);
  }
});

test('a symlinked .codeboarding or .architecture-assessment is refused and nothing is written outside', async () => {
  for (const name of ['.codeboarding', '.architecture-assessment']) {
    const root = await copyOfPyapp();
    const outside = await temp();
    await fs.symlink(outside, path.join(root, name));
    await assert.rejects(runNativeEngine(root), /symlink|inside the repository/i, name);
    assert.deepEqual(await fs.readdir(outside), [], name);
  }
});

test('the default output is written with an ignore file for the assessment folder', async () => {
  const root = await copyOfPyapp();
  await runNativeEngine(root);
  assert.ok((await fs.readFile(path.join(root, '.architecture-assessment', '.gitignore'), 'utf8')).length > 0);
});

test('runNativeEngine writes health.json beside flows.json and returns it', async () => {
  const root = await copyOfPyapp();
  const { health } = await runNativeEngine(root);
  const dir = path.join(root, '.architecture-assessment');
  const written = await read(path.join(dir, 'health.json'));
  assert.ok(await fs.stat(path.join(dir, 'flows.json')));
  assert.equal(written.version, health.version);
  assert.equal(written.score, health.score);
  assert.deepEqual(written.counts, health.counts);
  assert.ok('commit' in written);
  assert.ok(!Number.isNaN(Date.parse(written.generatedAt)));
  const out = await temp();
  await runNativeEngine(root, { outputDir: out });
  assert.ok(await fs.stat(path.join(out, 'health.json')));
  assert.ok(await fs.stat(path.join(out, 'flows.json')));
});

test('health.json holds no source text', async () => {
  const root = await copyOfPyapp();
  await runNativeEngine(root);
  const text = await fs.readFile(path.join(root, '.architecture-assessment', 'health.json'), 'utf8');
  const report = JSON.parse(text);
  const findings = Object.values(report.files).flatMap(f => f.findings);
  const lines = [];
  for (const file of Object.keys(report.files)) {
    for (const line of (await fs.readFile(path.join(root, file), 'utf8').catch(() => '')).split('\n')) {
      if (line.trim().length >= 12) lines.push(line.trim());
    }
  }
  for (const f of findings) for (const line of lines) assert.ok(!f.text.includes(line), `${f.text} contains source line`);
  for (const line of lines) assert.ok(!text.includes(JSON.stringify(line).slice(1, -1)), 'source line in health.json');
});

test('flows.json lists the calls that stay inside one box, which analysis.json edges leave out', async () => {
  const root = await copyOfPyapp();
  const { flows, analysis } = await runNativeEngine(root);
  const ids = new Set(Object.values(analysis.files).flatMap(entry => Object.values(entry.methods).map(row => row[4])));
  const leafOf = new Map();
  const visit = list => { for (const c of list) { if (c.components.length) visit(c.components); else for (const id of c.file_methods) leafOf.set(id, c.component_id); } };
  visit(analysis.components);
  assert.equal(flows.version, 1);
  assert.ok(Array.isArray(flows.calls) && flows.calls.length > 0);
  const crossing = new Set(analysis.edges.map(([from, to]) => from + '\n' + to));
  for (const [from, to, line] of flows.calls) {
    assert.ok(ids.has(from) && ids.has(to), 'both ends are analysis symbols');
    assert.equal(leafOf.get(from), leafOf.get(to), 'inside one box');
    assert.ok(!crossing.has(from + '\n' + to));
    assert.ok(Number.isSafeInteger(line) && line >= 1);
  }
  assert.equal(new Set(flows.calls.map(([from, to]) => from + '\n' + to)).size, flows.calls.length, 'one row per pair');
});

test('runNativeEngine writes readiness.json beside health.json and returns it', async () => {
  const root = await copyOfPyapp();
  const { readiness } = await runNativeEngine(root);
  const dir = path.join(root, '.architecture-assessment');
  const written = await read(path.join(dir, 'readiness.json'));
  assert.equal(written.version, 1);
  assert.equal(written.outcome, readiness.outcome);
  assert.equal(written.layers.length, 3);
  const out = await temp();
  await runNativeEngine(root, { outputDir: out });
  assert.ok(await fs.stat(path.join(out, 'readiness.json')));
});

test('analysis.json carries per-file imports and class bases', async () => {
  const root = await copyOfPyapp();
  const core = path.join(root, 'pyapp', 'core.py');
  await fs.writeFile(core, 'import asyncio\nimport bleak.backends.device\n\n' + await fs.readFile(core, 'utf8'));
  const { analysis } = await runNativeEngine(root);
  const written = await read(path.join(root, '.codeboarding', 'analysis.json'));
  for (const output of [analysis, written]) {
    assert.deepEqual(output.files['pyapp/core.py'].imports, {
      internal: ['pyapp/context.py'], external: ['bleak'], external_stdlib: ['asyncio']
    });
    assert.deepEqual(output.files['pyapp/core.py'].bases, {
      Command: ['BaseCommand'], Verbose: ['Command']
    });
    assert.deepEqual(output.files['tool.go'].imports, { internal: [], external: [], external_stdlib: [] });
  }
});
