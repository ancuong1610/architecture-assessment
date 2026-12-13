'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clusterFiles } = require('../src/engine/cluster.cjs');

// Synthetic Facts: files + calls between file pairs + imports.
function makeFacts(files, { calls = [], imports = [], shallow = [] } = {}) {
  const f = { files: new Map(), shallow: new Map(), symbols: new Map(), calls: [], imports: [] };
  for (const file of files) {
    f.files.set(file, { file });
    f.symbols.set(`${file}#fn`, { id: `${file}#fn`, file });
  }
  for (const file of shallow) f.shallow.set(file, { file, language: 'Go', lineCount: 10 });
  for (const [a, b] of calls) f.calls.push({ from: `${a}#fn`, to: `${b}#fn`, file: a, line: 1, column: 0, callee: 'fn' });
  for (const [a, b] of imports) f.imports.push({ fromFile: a, toFile: b, line: 1 });
  return f;
}

function leaves(clusters) {
  return clusters.flatMap((c) => (c.children.length ? leaves(c.children) : [c]));
}
function allIds(clusters) {
  return clusters.flatMap((c) => [c.id, ...allIds(c.children)]);
}
function clique(names) {
  const out = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) out.push([names[i], names[j]]);
  return out;
}
const shuffle = (arr) => arr.map((v, i) => [Math.sin(i * 7.3 + 1), v]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);

test('partition: 40 files in 3 directories give 5-9 top clusters, each file in one leaf', () => {
  const files = [];
  for (const [dir, n] of [['src/api', 14], ['src/core', 14], ['lib', 12]]) {
    for (let i = 0; i < n; i++) files.push(`${dir}/m${String(i).padStart(2, '0')}.py`);
  }
  const calls = [];
  for (let i = 0; i + 1 < files.length; i++) calls.push([files[i], files[i + 1]]);
  const top = clusterFiles(makeFacts(files, { calls }), new Map());
  assert.ok(top.length >= 5 && top.length <= 9, `top level has ${top.length}`);
  const got = leaves(top).flatMap((l) => l.files).sort();
  assert.deepEqual(got, [...files].sort());
  const ids = allIds(top);
  assert.equal(new Set(ids).size, ids.length, 'ids unique');
  for (const c of leaves(top)) assert.ok(c.files.length > 0);
});

test('flat folder: 17 files in four tight groups give 4-9 clusters, groups kept whole', () => {
  const groups = [
    ['a00', 'a01', 'a02', 'a03', 'a04'],
    ['b00', 'b01', 'b02', 'b03'],
    ['c00', 'c01', 'c02', 'c03'],
    ['d00', 'd01', 'd02', 'd03'],
  ].map((g) => g.map((n) => `pkg/${n}.py`));
  const files = groups.flat();
  assert.equal(files.length, 17);
  const calls = groups.flatMap(clique);
  calls.push([groups[0][0], groups[1][0]], [groups[1][1], groups[2][1]], [groups[2][2], groups[3][2]]);
  const top = clusterFiles(makeFacts(files, { calls }), new Map());
  assert.ok(top.length >= 4 && top.length <= 9, `top level has ${top.length}`);
  for (const g of groups) {
    const homes = top.filter((c) => c.files.some((f) => g.includes(f)));
    assert.equal(homes.length, 1, 'group split across clusters: ' + g[0]);
    assert.ok(g.every((f) => homes[0].files.includes(f)));
  }
});

test('cohesion: files sharing entry reach land in the same leaf', () => {
  const g1 = ['a1', 'a2', 'a3', 'a4'].map((n) => `pkg/${n}.py`);
  const g2 = ['b1', 'b2', 'b3', 'b4'].map((n) => `pkg/${n}.py`);
  const x = 'pkg/x.py';
  const y = 'pkg/y.py';
  const files = [...g1, ...g2, x, y];
  const calls = [...clique(g1), ...clique(g2), [x, g1[0]], [y, g2[0]]];
  const facts = makeFacts(files, { calls });
  const homeOf = (top, f) => leaves(top).find((l) => l.files.includes(f)).id;
  const without = clusterFiles(facts, new Map());
  assert.notEqual(homeOf(without, x), homeOf(without, y), 'control: without flow they separate');
  const reach = new Map([['e1', new Set([x, y])], ['e2', new Set([x, y])], ['e3', new Set([x, y])]]);
  const top = clusterFiles(facts, reach);
  assert.equal(homeOf(top, x), homeOf(top, y));
});

test('determinism: repeated and shuffled input give deep-equal output', () => {
  const files = [];
  for (const d of ['a', 'b', 'c', 'd']) for (let i = 0; i < 9; i++) files.push(`${d}/f${i}.py`);
  const calls = [];
  for (let i = 0; i < files.length; i++) calls.push([files[i], files[(i * 7 + 3) % files.length]]);
  const reach = new Map([['e', new Set(files.slice(0, 12))]]);
  const one = clusterFiles(makeFacts(files, { calls }), reach);
  assert.deepEqual(clusterFiles(makeFacts(files, { calls }), reach), one);
  const two = clusterFiles(makeFacts(shuffle(files), { calls: shuffle(calls) }), new Map([['e', new Set(shuffle(files.slice(0, 12)))]]));
  assert.deepEqual(two, one);
});

test('tiny repo: 3 files give 1-3 non-empty leaves', () => {
  const files = ['a.py', 'b.py', 'c/d.py'];
  const top = clusterFiles(makeFacts(files, { calls: [['a.py', 'b.py']] }), new Map());
  assert.ok(top.length >= 1 && top.length <= 3);
  assert.deepEqual(leaves(top).flatMap((l) => l.files).sort(), files.slice().sort());
  assert.ok(top.every((c) => c.files.length > 0));
  assert.deepEqual(clusterFiles(makeFacts([]), new Map()), []);
});

test('shallow files group by directory and join the partition', () => {
  const files = [];
  for (let i = 0; i < 12; i++) files.push(`py/m${i}.py`);
  const shallow = [];
  for (let i = 0; i < 12; i++) shallow.push(`go/g${i}.go`);
  const top = clusterFiles(makeFacts(files, { calls: [] , shallow }), new Map());
  assert.deepEqual(leaves(top).flatMap((l) => l.files).sort(), [...files, ...shallow].sort());
  // go and py never share a leaf: they are different directories
  for (const l of leaves(top)) assert.ok(!(l.files.some((f) => f.startsWith('go/')) && l.files.some((f) => f.startsWith('py/'))));
});

test('large package in one folder with no subfolders still gets 5-9 boxes by call cohesion', () => {
  const groups = [];
  for (let g = 0; g < 6; g++) groups.push(Array.from({ length: 3 }, (_, i) => `click/g${g}_${i}.py`));
  const files = groups.flat();
  const calls = groups.flatMap(clique);
  for (let g = 0; g + 1 < 6; g++) calls.push([groups[g][0], groups[g + 1][0]]);
  const top = clusterFiles(makeFacts(files, { calls }), new Map());
  assert.ok(top.length >= 5 && top.length <= 9, `top level has ${top.length}`);
});

test('dominant directory splits even when there are already enough units', () => {
  const files = [];
  for (let s = 0; s < 5; s++) for (let i = 0; i < 14; i++) files.push(`big/sub${s}/m${String(i).padStart(2, '0')}.py`);
  for (let d = 0; d < 5; d++) for (let i = 0; i < 6; i++) files.push(`small${d}/m${i}.py`);
  const top = clusterFiles(makeFacts(files, {}), new Map());
  assert.ok(top.length >= 5 && top.length <= 9, `top level has ${top.length}`);
  const inBig = top.filter((c) => c.files.every((f) => f.startsWith('big/')));
  assert.ok(inBig.length >= 3, `only ${inBig.length} top units come from big/`);
  assert.ok(!top.some((c) => c.files.length > files.length / 3), 'no unit holds more than a third');
  assert.deepEqual(leaves(top).flatMap((l) => l.files).sort(), [...files].sort());
});

// Q11: a leaf with no code (package markers, config objects, generated types) joins its nearest sibling.
test('Q11: code-free leaves fold into the sibling sharing most of their path; a lone child folds into its parent', () => {
  const { foldEmptyLeaves } = require('../src/engine/cluster.cjs');
  const leaf = (files) => ({ id: files.join(','), files, children: [] });
  const code = new Set(['p/a/x.py', 'p/b/y.py', 'q/z.py']);
  const hasCode = (f) => code.has(f);
  const parent = { id: 'p', files: ['p/__init__.py', 'p/a/x.py', 'p/b/y.py'], children: [leaf(['p/__init__.py']), leaf(['p/a/x.py']), leaf(['p/b/y.py'])] };
  const out = foldEmptyLeaves([parent, leaf(['q/z.py'])], hasCode);
  const kids = out[0].children;
  assert.equal(kids.length, 2);
  assert.ok(kids.every((k) => k.files.some(hasCode)), 'no code-free leaf left');
  assert.deepEqual(kids.flatMap((k) => k.files).sort(), ['p/__init__.py', 'p/a/x.py', 'p/b/y.py']);
  // Parent of a single remaining child becomes a leaf.
  const lone = foldEmptyLeaves([{ id: 'r', files: ['r/i.py', 'r/c.py'], children: [leaf(['r/i.py']), leaf(['r/c.py'])] }], (f) => f === 'r/c.py');
  assert.equal(lone[0].children.length, 0);
  assert.deepEqual(lone[0].files, ['r/i.py', 'r/c.py']);
});

test('Q11: clusterFiles leaves no code-free leaf when a sibling has code; shallow (unanalysed) files count as content', () => {
  const files = ['app/a/__init__.py', ...Array.from({ length: 14 }, (_, i) => `app/a/m${i}.py`), ...Array.from({ length: 14 }, (_, i) => `app/b/n${i}.py`), 'app/c/__init__.py'];
  const facts = makeFacts(files.filter((f) => !f.endsWith('__init__.py')), { shallow: ['go/main.go'] });
  for (const f of files.filter((f) => f.endsWith('__init__.py'))) facts.files.set(f, { file: f });
  const out = clusterFiles(facts, new Map());
  const hasContent = (f) => facts.shallow.has(f) || [...facts.symbols.values()].some((s) => s.file === f);
  for (const l of leaves(out)) assert.ok(l.files.some(hasContent), `code-free leaf: ${l.files}`);
  assert.ok(leaves(out).some((l) => l.files.includes('go/main.go')));
});

test('Q11: a code-free file joins the sibling nearest its own level on a tie, keeping deeper folders whole', () => {
  const { foldEmptyLeaves } = require('../src/engine/cluster.cjs');
  const leaf = (files) => ({ id: files.join(','), files, children: [] });
  const root = leaf(['web/app/root.tsx']);
  const routes = leaf(['web/app/routes/a.tsx', 'web/app/routes/b.tsx', 'web/app/routes/c.tsx']);
  const out = foldEmptyLeaves([leaf(['web/vite.config.ts']), root, routes], (f) => f !== 'web/vite.config.ts');
  const target = out.find((c) => c.files.includes('web/vite.config.ts'));
  assert.deepEqual(target.files, ['web/app/root.tsx', 'web/vite.config.ts']);
});

test('Neon#1: a subtree with no code collapses to a leaf and folds at the parent level', () => {
  const { foldEmptyLeaves } = require('../src/engine/cluster.cjs');
  const leaf = (files) => ({ id: files.join(','), files, children: [] });
  const empty = { id: 'e', files: ['p/e/a.json', 'p/e/b.json'], children: [leaf(['p/e/a.json']), leaf(['p/e/b.json'])] };
  const out = foldEmptyLeaves([empty, leaf(['p/x.py'])], (f) => f === 'p/x.py');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].files, ['p/e/a.json', 'p/e/b.json', 'p/x.py']);
});

test('Neon#2: tiny repos fold code-free files too', () => {
  const facts = makeFacts(['pkg/a.py', 'pkg/b.py']);
  facts.files.set('pkg/__init__.py', { file: 'pkg/__init__.py' });
  const out = clusterFiles(facts, new Map());
  assert.ok(!out.some((c) => c.files.length === 1 && c.files[0] === 'pkg/__init__.py'));
});

test('Neon#3: a root-level code-free file prefers a root-level sibling on a tie', () => {
  const { foldEmptyLeaves } = require('../src/engine/cluster.cjs');
  const leaf = (files) => ({ id: files.join(','), files, children: [] });
  const out = foldEmptyLeaves([leaf(['vite.config.ts']), leaf(['index.ts']), leaf(['routes/a.ts', 'routes/b.ts', 'routes/c.ts'])], (f) => f !== 'vite.config.ts');
  assert.deepEqual(out.find((c) => c.files.includes('vite.config.ts')).files, ['index.ts', 'vite.config.ts']);
});

test('Neon#6: a cluster with no files does not throw', () => {
  const { foldEmptyLeaves } = require('../src/engine/cluster.cjs');
  assert.doesNotThrow(() => foldEmptyLeaves([{ id: 'e', files: [], children: [] }, { id: 'a', files: ['a.py'], children: [] }, { id: 'b', files: ['b/b.py'], children: [] }], () => true));
});

test('box nesting never exceeds 7 levels', () => {
  // A long spine of folders, each with four one-file side folders, ending in a wide bottom of 12-file folders.
  const files = [];
  let spine = 'r';
  for (let level = 0; level < 30; level++) {
    for (let side = 0; side < 4; side++) files.push(`${spine}/s${side}/f.py`);
    spine += `/d${level}`;
  }
  for (let folder = 0; files.length < 3000; folder++) {
    for (let i = 0; i < 12 && files.length < 3000; i++) files.push(`${spine}/b${String(folder).padStart(3, '0')}/m${i}.py`);
  }
  assert.equal(files.length, 3000);
  const depthOf = (list, depth = 1) => Math.max(0, ...list.map(c => c.children.length ? depthOf(c.children, depth + 1) : depth));
  const top = clusterFiles(makeFacts(files), new Map());
  assert.equal(depthOf(top), 7);
  assert.deepEqual(leaves(top).flatMap((l) => l.files).sort(), [...files].sort());
  assert.ok(depthOf(clusterFiles(makeFacts(files), new Map(), { maxDepth: 3 })) <= 3);
});
