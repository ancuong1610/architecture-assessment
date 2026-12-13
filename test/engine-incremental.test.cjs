'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runNativeEngine } = require('../src/engine/index.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');

const PACKAGES = ['alpha', 'beta', 'gamma', 'delta', 'echo'];

// Five packages of four chained modules each, plus a main that calls into alpha.
function fixtureFiles() {
  const files = { 'app/__init__.py': '' };
  for (const pkg of PACKAGES) {
    files[`app/${pkg}/__init__.py`] = '';
    for (let i = 0; i < 4; i++) {
      const next = i < 3 ? `from app.${pkg} import m${i + 1}\n\n` : '';
      const body = i < 3 ? `    return m${i + 1}.${pkg}_${i + 1}(x) + 1\n` : '    return x + 1\n';
      files[`app/${pkg}/m${i}.py`] = `${next}def ${pkg}_${i}(x):\n${body}`;
    }
  }
  files['main.py'] = 'from app.alpha import m0\n\ndef main():\n    return m0.alpha_0(1)\n\nif __name__ == "__main__":\n    main()\n';
  return files;
}

async function put(root, files) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-incr-'));
  await put(root, fixtureFiles());
  return root;
}
const stateFile = root => path.join(root, '.architecture-assessment', 'boxes-state.json');
const readState = async root => JSON.parse(await fs.readFile(stateFile(root), 'utf8'));
const all = list => list.flatMap(c => [c, ...all(c.components)]);
const boxes = analysis => all(analysis.components).map(c => ({ id: c.component_id, name: c.name, description: c.description }));
const boxOf = (state, file) => state.files[file].box;

// Names every box "Part N" and labels the source as AI.
const aiNaming = async levels => {
  const map = new Map(levels.flat().map((c, i) => [c.id, { name: `Part ${i + 1}`, description: `AI text ${i + 1}` }]));
  map.source = 'ai:test';
  return map;
};

test('first run writes boxes-state.json and reports a rebuild', async () => {
  const root = await fixture();
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.rebuilt, true);
  const state = await readState(root);
  assert.equal(state.version, 1);
  assert.equal(state.generator, analysis.metadata.generator);
  assert.ok(state.files['app/alpha/m0.py'].hash);
  for (const c of all(analysis.components)) {
    const box = state.boxes[c.component_id];
    assert.ok(box, c.component_id);
    assert.equal(box.name, c.name);
    assert.equal(box.naming, 'local');
    assert.ok(Array.isArray(box.files) && box.files.length >= 1);
  }
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-incr-out-'));
  await runNativeEngine(root, { outputDir: out });
  assert.ok(await fs.stat(path.join(out, 'boxes-state.json')));
});

test('editing one file keeps every other box id and name (AI names too)', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root, { naming: aiNaming });
  assert.equal(first.analysis.metadata.naming, 'ai:test');
  await fs.appendFile(path.join(root, 'app/gamma/m1.py'), '\n\ndef extra_helper(y):\n    return y * 2\n');
  const second = await runNativeEngine(root);
  assert.equal(second.update.rebuilt, false);
  assert.deepEqual(second.update.changed, ['app/gamma/m1.py']);
  assert.deepEqual(second.update.added, []);
  assert.deepEqual(second.update.deleted, []);
  assert.deepEqual(boxes(second.analysis), boxes(first.analysis));
  assert.equal(second.update.kept, boxes(first.analysis).length);
  assert.equal(second.analysis.metadata.naming, 'ai:test');
  const state = await readState(root);
  assert.ok(Object.values(state.boxes).every(b => b.naming === 'ai:test'));
  // A run with no change at all keeps everything too.
  const third = await runNativeEngine(root);
  assert.deepEqual(boxes(third.analysis), boxes(first.analysis));
  assert.deepEqual([third.update.added, third.update.changed, third.update.deleted], [[], [], []]);
});

test('a changed file stays in its box while still connected to it, even when it calls another box more', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const before = await readState(root);
  // gamma/m1 now calls beta three times, but gamma/m0 still calls it: it stays with gamma.
  await put(root, { 'app/gamma/m1.py': 'from app.gamma import m2\nfrom app.beta import m0, m1, m3\n\n' +
    'def gamma_1(x):\n    return m2.gamma_2(x) + m0.beta_0(x) + m1.beta_1(x) + m3.beta_3(x)\n' });
  const { update, analysis } = await runNativeEngine(root);
  assert.deepEqual(update.changed, ['app/gamma/m1.py']);
  const after = await readState(root);
  assert.equal(boxOf(after, 'app/gamma/m1.py'), boxOf(before, 'app/gamma/m1.py'));
  assert.equal(update.kept, Object.keys(before.boxes).length);
  assert.ok(analysis);
});

test('a changed file with neither links nor a shared folder in its box moves to the box it calls', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const before = await readState(root);
  // app/__init__.py was folded into a package box from another folder; now it only calls beta.
  const home = before.boxes[boxOf(before, 'app/__init__.py')].files;
  assert.ok(!home.some(f => f !== 'app/__init__.py' && path.posix.dirname(f) === 'app'), 'no folder-mate in its box');
  await put(root, { 'app/__init__.py': 'from app.beta import m0, m1\n\ndef other(x):\n    return m0.beta_0(x) + m1.beta_1(x)\n' });
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  const after = await readState(root);
  assert.equal(boxOf(after, 'app/__init__.py'), boxOf(after, 'app/beta/m0.py'));
});

test('two changed files in one box that still import each other both stay, whatever their order', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-incr-'));
  const files = { 'app/__init__.py': '' };
  for (const p of PACKAGES) {
    files[`app/${p}/__init__.py`] = '';
    files[`app/${p}/a.py`] = `from app.${p} import b\n\ndef ${p}_a(x):\n    return b.${p}_b(x)\n`;
    files[`app/${p}/b.py`] = `def ${p}_b(x):\n    return x\n`;
    files[`app/${p}/c.py`] = `def ${p}_c(x):\n    return x\n`;
    files[`app/${p}/d.py`] = `from app.${p} import c\n\ndef ${p}_d(x):\n    return c.${p}_c(x)\n`;
  }
  await put(root, files);
  await runNativeEngine(root);
  const before = await readState(root);
  // gamma/a sorts first; its only link inside gamma is to gamma/b, which changes too.
  await put(root, {
    'app/gamma/a.py': 'from app.gamma import b\nfrom app.beta import c\n\ndef gamma_a(x):\n    return b.gamma_b(x) + c.beta_c(x)\n',
    'app/gamma/b.py': 'def gamma_b(x):\n    return x + 2\n'
  });
  const { update } = await runNativeEngine(root);
  assert.deepEqual(update.changed, ['app/gamma/a.py', 'app/gamma/b.py']);
  const after = await readState(root);
  for (const f of ['app/gamma/a.py', 'app/gamma/b.py', 'app/gamma/c.py', 'app/beta/c.py']) {
    assert.equal(boxOf(after, f), boxOf(before, f), f);
  }
  assert.equal(update.kept, Object.keys(before.boxes).length);
});

test('a changed file with no links to its box stays when it shares its folder with the box (two-file save)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-incr-'));
  const files = { 'app/__init__.py': '' };
  for (const p of PACKAGES) {
    files[`app/${p}/__init__.py`] = '';
    files[`app/${p}/service.py`] = `from app.${p} import repo\n\ndef ${p}_service(x):\n    return repo.${p}_repo(x)\n`;
    files[`app/${p}/repo.py`] = `def ${p}_repo(x):\n    return x\n`;
    // Grouped with its box by folder only: nothing in the box calls or imports it.
    files[`app/${p}/models.py`] = `class ${p[0].toUpperCase() + p.slice(1)}Model:\n    pass\n`;
  }
  await put(root, files);
  const first = await runNativeEngine(root);
  const before = await readState(root);
  await put(root, {
    'app/gamma/service.py': 'from app.gamma import repo\n\ndef gamma_service(x):\n    return repo.gamma_repo(x) + 1\n',
    'app/gamma/models.py': 'from app.beta import repo\n\nclass GammaModel:\n    def load(self, x):\n        return repo.beta_repo(x)\n'
  });
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  assert.deepEqual(update.changed, ['app/gamma/models.py', 'app/gamma/service.py']);
  const after = await readState(root);
  assert.equal(boxOf(after, 'app/gamma/models.py'), boxOf(before, 'app/gamma/models.py'));
  assert.deepEqual(boxes(analysis), boxes(first.analysis));
});

test('the link check sees later changed files: a file without folder-mates stays when it links to one', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root);
  const before = await readState(root);
  const box = boxOf(before, 'app/__init__.py');
  assert.equal(box, boxOf(before, 'app/delta/m3.py'), 'app/__init__.py sits in the delta box');
  assert.ok(!before.boxes[box].files.some(f => f !== 'app/__init__.py' && path.posix.dirname(f) === 'app'), 'no folder-mate');
  // app/__init__.py sorts first; inside its box it links only to app/delta/m3.py, which changes too.
  // It calls beta more, so without the link rule (or with an order-dependent one) it would move to beta.
  await put(root, {
    'app/__init__.py': 'from app.delta import m3\nfrom app.beta import m0, m1\n\n' +
      'def other(x):\n    return m3.delta_3(x) + m0.beta_0(x) + m1.beta_1(x)\n',
    'app/delta/m3.py': 'def delta_3(x):\n    return x + 2\n'
  });
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  assert.deepEqual(update.changed, ['app/__init__.py', 'app/delta/m3.py']);
  const after = await readState(root);
  assert.equal(boxOf(after, 'app/__init__.py'), box);
  assert.equal(boxOf(after, 'app/delta/m3.py'), box);
  assert.deepEqual(boxes(analysis), boxes(first.analysis));
});

test('the 25 % rebuild share counts code files only', async () => {
  // 21 code files (5 packages x 4 modules + main) and 6 empty package markers.
  const root = await fixture();
  await runNativeEngine(root);
  // 5 of 21 code files (24 %) plus 6 code-free markers: not a rebuild.
  const touch = async (files, text) => { for (const f of files) await fs.appendFile(path.join(root, f), text); };
  await touch(['app/alpha/m0.py', 'app/alpha/m1.py', 'app/alpha/m2.py', 'app/alpha/m3.py', 'app/beta/m0.py'], '\nVALUE = 1\n');
  await touch(['app/__init__.py', ...PACKAGES.map(p => `app/${p}/__init__.py`)], '# marker\n');
  const quiet = await runNativeEngine(root);
  assert.equal(quiet.update.rebuilt, false);
  assert.equal(quiet.update.changed.length, 11);
  // 6 of 21 code files (29 %), though only 22 % of all 27 files: a rebuild.
  await touch(['app/gamma/m0.py', 'app/gamma/m1.py', 'app/gamma/m2.py', 'app/gamma/m3.py', 'app/delta/m0.py', 'app/delta/m1.py'], '\nVALUE = 2\n');
  const loud = await runNativeEngine(root);
  assert.equal(loud.update.rebuilt, true);
  assert.equal(loud.update.reason, 'many files changed');
});

test('a "many files changed" rebuild still keeps the ids and names of boxes that barely moved', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root, { naming: aiNaming });
  for (const pkg of ['alpha', 'beta']) for (let i = 0; i < 4; i++) {
    await fs.appendFile(path.join(root, `app/${pkg}/m${i}.py`), '\n# touched\nVALUE = 1\n');
  }
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.reason, 'many files changed');
  assert.deepEqual(boxes(analysis), boxes(first.analysis));
  assert.equal(update.kept, boxes(first.analysis).length);
});

test('a symlinked state file is not followed and is replaced by a regular file', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-incr-link-'));
  await fs.copyFile(stateFile(root), path.join(elsewhere, 'boxes-state.json'));
  const outside = await fs.readFile(path.join(elsewhere, 'boxes-state.json'), 'utf8');
  await fs.rm(stateFile(root));
  await fs.symlink(path.join(elsewhere, 'boxes-state.json'), stateFile(root));
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, true);
  assert.equal(update.reason, 'no previous map');
  assert.ok((await fs.lstat(stateFile(root))).isFile());
  assert.equal(await fs.readFile(path.join(elsewhere, 'boxes-state.json'), 'utf8'), outside);
});

test('a state file over 8 MB is not read: the map is rebuilt', async () => {
  const root = await fixture();
  await runNativeEngine(root, { naming: aiNaming });
  const state = await readState(root);
  state.padding = 'x'.repeat(8 * 1024 * 1024);
  await fs.writeFile(stateFile(root), JSON.stringify(state));
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, true);
  assert.equal(update.reason, 'no previous map');
  assert.ok(!(await readState(root)).padding, 'the oversized state was replaced');
});

test('a full run with a namer names every box even when a state file exists', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  let received;
  const { analysis } = await runNativeEngine(root, { full: true, naming: async levels => { received = levels.flat(); return aiNaming(levels); } });
  assert.equal(received.length, boxes(analysis).length);
  assert.equal(analysis.metadata.naming, 'ai:test');
});

test('deleted folder removes its boxes', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const before = await readState(root);
  const deltaBox = boxOf(before, 'app/delta/m0.py');
  await fs.rm(path.join(root, 'app/delta'), { recursive: true });
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  assert.deepEqual(update.deleted.sort(), ['app/delta/__init__.py', 'app/delta/m0.py', 'app/delta/m1.py', 'app/delta/m2.py', 'app/delta/m3.py']);
  const after = await readState(root);
  assert.ok(!after.boxes[deltaBox], 'the delta box is gone');
  for (const box of Object.values(after.boxes)) assert.ok(box.files.every(f => !f.startsWith('app/delta/')));
  assert.ok(Object.keys(after.files).every(f => !f.startsWith('app/delta/')));
  for (const pkg of ['alpha', 'beta', 'gamma', 'echo']) {
    assert.equal(boxOf(after, `app/${pkg}/m0.py`), boxOf(before, `app/${pkg}/m0.py`), pkg);
  }
  parseAnalysis(JSON.stringify(analysis));
});

test('added file joins the box it calls most', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const before = await readState(root);
  await put(root, { 'app/alpha/extra.py': 'from app.gamma import m0, m1, m2\n\ndef extra(x):\n    return m0.gamma_0(x) + m1.gamma_1(x) + m2.gamma_2(x)\n' });
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  assert.deepEqual(update.added, ['app/alpha/extra.py']);
  const after = await readState(root);
  const box = boxOf(after, 'app/alpha/extra.py');
  assert.ok(after.boxes[box].files.includes('app/gamma/m0.py'), 'placed with gamma');
  assert.equal(boxOf(after, 'app/alpha/m0.py'), boxOf(before, 'app/alpha/m0.py'));
});

test('renamed file is placed by its connections', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const before = await readState(root);
  const text = await fs.readFile(path.join(root, 'app/beta/m2.py'), 'utf8');
  await fs.rm(path.join(root, 'app/beta/m2.py'));
  await put(root, {
    'app/misc/m2.py': text,
    'app/beta/m1.py': 'from app.misc import m2\n\ndef beta_1(x):\n    return m2.beta_2(x) + 1\n'
  });
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  assert.deepEqual(update.added, ['app/misc/m2.py']);
  assert.deepEqual(update.deleted, ['app/beta/m2.py']);
  assert.deepEqual(update.changed, ['app/beta/m1.py']);
  const after = await readState(root);
  assert.equal(boxOf(after, 'app/misc/m2.py'), boxOf(after, 'app/beta/m3.py'), 'lands with the beta modules it calls');
  // Beta's file set moved by two of six files (Jaccard 0.67 < 0.8), so only beta may get a new id.
  for (const pkg of ['alpha', 'gamma', 'delta', 'echo']) {
    assert.equal(boxOf(after, `app/${pkg}/m0.py`), boxOf(before, `app/${pkg}/m0.py`), pkg);
  }
});

test('new top-level folder with 3 code files becomes a new box; only new boxes go to the AI namer', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root, { naming: aiNaming });
  await put(root, {
    'tools/t1.py': 'def t1(x):\n    return x\n',
    'tools/t2.py': 'def t2(x):\n    return x\n',
    'tools/t3.py': 'def t3(x):\n    return x\n'
  });
  let received;
  const second = await runNativeEngine(root, {
    naming: async levels => { received = levels.flat(); const m = new Map(received.map(c => [c.id, { name: 'Tooling' }])); m.source = 'ai:test'; return m; }
  });
  assert.equal(second.update.rebuilt, false);
  const state = await readState(root);
  const id = boxOf(state, 'tools/t1.py');
  assert.deepEqual(state.boxes[id].files, ['tools/t1.py', 'tools/t2.py', 'tools/t3.py']);
  assert.equal(state.boxes[id].parent, null);
  assert.ok(second.analysis.components.some(c => c.component_id === id), 'a top-level box');
  assert.deepEqual(received.map(c => c.id), [id], 'the namer sees only the new box');
  assert.equal(state.boxes[id].name, 'Tooling');
  const kept = boxes(second.analysis).filter(b => b.id !== id);
  assert.deepEqual(kept, boxes(first.analysis));
});

test('more than 25 % changed rebuilds with reason "many files changed"', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  for (const pkg of ['alpha', 'beta']) for (let i = 0; i < 4; i++) {
    await fs.appendFile(path.join(root, `app/${pkg}/m${i}.py`), '\n# touched\nVALUE = 1\n');
  }
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, true);
  assert.equal(update.reason, 'many files changed');
  assert.equal(update.changed.length, 8);
});

test('generator change rebuilds with reason "engine updated"', async () => {
  const root = await fixture();
  await runNativeEngine(root, { naming: aiNaming });
  const state = await readState(root);
  state.generator = 'alpha-native@0.0.0';
  await fs.writeFile(stateFile(root), JSON.stringify(state));
  const first = boxes(JSON.parse(await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8')));
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.rebuilt, true);
  assert.equal(update.reason, 'engine updated');
  assert.deepEqual(boxes(analysis), first, 'AI names survive an engine update');
  assert.equal(update.kept, first.length);
  assert.equal(analysis.metadata.naming, 'ai:test');
});

test('no state file beside a native analysis.json: the rebuild keeps its box names (map from before this state existed)', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root, { naming: aiNaming });
  await fs.rm(stateFile(root));
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.reason, 'no previous map');
  assert.deepEqual(boxes(analysis), boxes(first.analysis));
  assert.equal(update.kept, boxes(first.analysis).length);
  assert.equal(analysis.metadata.naming, 'ai:test');
  assert.ok(Object.values((await readState(root)).boxes).every(b => b.naming === 'ai:test'));
});

test('no state file beside a CodeBoarding analysis.json: nothing is taken from it', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root, { naming: aiNaming });
  await fs.rm(stateFile(root));
  const foreign = { ...first.analysis, metadata: { ...first.analysis.metadata, generator: 'codeboarding@1' } };
  await fs.writeFile(path.join(root, '.codeboarding', 'analysis.json'), JSON.stringify(foreign));
  const { update, analysis } = await runNativeEngine(root);
  assert.equal(update.reason, 'no previous map');
  assert.equal(update.kept, 0);
  assert.ok(boxes(analysis).every(b => !b.name.startsWith('Part ')));
});

test('a state file of the wrong shape or with a very deep parent chain is not used: a full run, no throw', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  const good = await readState(root);
  const shapes = [
    { ...good, boxes: { x: { files: 'app/alpha/m0.py', parent: null } } },
    { ...good, files: { 'app/alpha/m0.py': { hash: 5, box: [] } } },
    { ...good, boxes: [] },
    { ...good, boxes: { ...good.boxes, y: { files: [1, 2], parent: 7 } } }
  ];
  const chain = {};
  for (let i = 0; i < 20000; i++) chain[`b${i}`] = { files: [], parent: i ? `b${i - 1}` : null };
  shapes.push({ ...good, boxes: { ...good.boxes, ...chain } });
  for (const shape of shapes) {
    await fs.writeFile(stateFile(root), JSON.stringify(shape));
    const { update } = await runNativeEngine(root);
    assert.equal(update.rebuilt, true, JSON.stringify(shape).slice(0, 80));
    assert.equal(update.reason, 'no previous map');
  }
});

test('--full ignores the state', async () => {
  const root = await fixture();
  const first = await runNativeEngine(root, { naming: aiNaming });
  const { update, analysis } = await runNativeEngine(root, { full: true });
  assert.equal(update.rebuilt, true);
  assert.equal(update.reason, 'full rebuild requested');
  assert.equal(update.kept, 0);
  assert.deepEqual(boxes(analysis).map(b => b.id), boxes(first.analysis).map(b => b.id), 'same files, same ids');
  assert.ok(boxes(analysis).every(b => !b.name.startsWith('Part ')), 'AI names dropped');
  assert.equal(analysis.metadata.naming, 'local');
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'structure', root, '--full', '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).update.reason, 'full rebuild requested');
});

test('analysis.json still passes parseAnalysis after an iterative update', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  await put(root, { 'app/alpha/extra.py': 'from app.gamma import m0\n\ndef extra(x):\n    return m0.gamma_0(x)\n' });
  await fs.rm(path.join(root, 'app/echo/m3.py'));
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, false);
  const parsed = parseAnalysis(await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8'));
  assert.equal(parsed.undeclared, 0);
  const health = JSON.parse(await fs.readFile(path.join(root, '.architecture-assessment', 'health.json'), 'utf8'));
  assert.ok(!Object.keys(health.files).includes('app/echo/m3.py'));
});

test('a broken state file is ignored and the map is rebuilt', async () => {
  const root = await fixture();
  await runNativeEngine(root);
  await fs.writeFile(stateFile(root), '{not json');
  const { update } = await runNativeEngine(root);
  assert.equal(update.rebuilt, true);
  assert.equal(update.reason, 'no previous map');
  await readState(root);
});

test('a native map that grows past 12 top boxes through iterative updates shows 12 and groups the rest as N more', async () => {
  const { composeUnified, capLevels } = require('../src/unified-model.cjs');
  const root = await fixture();
  // Enough code that a few new folders stay under the 25 % rebuild share.
  const many = {};
  for (let i = 0; i < 40; i++) many[`app/zeta/z${i}.py`] = `def z${i}(x):\n    return x\n`;
  await put(root, many);
  const first = await runNativeEngine(root);
  const before = first.analysis.components.length;
  assert.ok(before <= 9);
  let top = before;
  for (let n = 0; top <= 12; n++) {
    const files = {};
    for (let k = 0; k < 3; k++) files[`new${n}/f${k}.py`] = `def new${n}_${k}(x):\n    return x\n`;
    await put(root, files);
    const run = await runNativeEngine(root);
    assert.equal(run.update.rebuilt, false, `update ${n} stays iterative`);
    top = run.analysis.components.length;
  }
  assert.ok(top > 12, `${top} top-level boxes`);
  const { analysis } = await runNativeEngine(root);
  const unified = composeUnified({ analysis: parseAnalysis(analysis) });
  const capped = capLevels(unified);
  assert.equal(capped.nodes.filter(node => node.parent === null).length, 12);
  assert.deepEqual(capped.more.map(group => [group.parent, group.boxes.length]), [[null, top - 12]]);
  assert.ok(unified.nodes.every(node => !/\+\d/.test(node.title)));
});
