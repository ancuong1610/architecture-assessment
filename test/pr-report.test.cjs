'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { prReport, mermaidBlock, mermaidText, markdownText, MARKER } = require('../src/pr-report.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'native-engine', 'pyapp');
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: GIT_ENV }).trim();

async function repo(t, files) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pr-report-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  await write(root, files);
  return root;
}
async function write(root, files) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) await fs.rm(path.join(root, file), { force: true });
    else {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), text);
    }
  }
}
function commit(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

// A stand-in engine: one box per top-level folder, named by `names` (default: the folder). Every `def name` in a
// .py file is a finding. It records whether the run was seeded with an earlier state.
function fakeEngine({ names = {}, links = [], seededRuns = [] } = {}) {
  return async (temp, { outputDir, seeded }) => {
    seededRuns.push(Boolean(seeded));
    const previous = await fs.readFile(path.join(outputDir, 'boxes-state.json'), 'utf8').then(JSON.parse, () => null);
    const files = {};
    const boxes = {};
    const report = { version: 1, score: 100, counts: { long: 0, cycles: 0, unused: 0, imports: 0 }, boxes: {}, files: {}, cycles: [], skipped: [], skippedReasons: {} };
    const walk = async dir => {
      for (const entry of await fs.readdir(path.join(temp, dir), { withFileTypes: true })) {
        if (entry.name === '.git') continue;
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { await walk(rel); continue; }
        if (!rel.includes('/') || !rel.endsWith('.py')) continue;
        const text = await fs.readFile(path.join(temp, rel), 'utf8');
        const top = rel.split('/')[0];
        const id = previous?.boxes?.[`box-${top}`] ? `box-${top}` : `box-${top}`;
        files[rel] = { hash: crypto.createHash('sha1').update(text).digest('hex'), box: id };
        boxes[id] ??= { files: [], parent: null, name: names[top] ?? top, description: '', naming: 'local' };
        boxes[id].files.push(rel);
        const findings = [...text.matchAll(/def (\w+)/g)].map(m => ({ check: 'H1', severity: 'warning', line: text.slice(0, m.index).split('\n').length, symbol: m[1], text: `${m[1]} is too long` }));
        report.files[rel] = { score: 100, findings };
        report.score -= 10 * findings.length;
      }
    };
    await walk('');
    const ids = Object.keys(boxes);
    const analysis = {
      metadata: { format_version: 'v1', file_coverage_summary: {} }, description: '', files: {}, edges: [],
      components: ids.map(id => ({ component_id: id, name: boxes[id].name, description: '', can_expand: false, key_entities: [], file_methods: [], components: [], components_relations: [] })),
      components_relations: links.filter(([a, b]) => ids.includes(`box-${a}`) && ids.includes(`box-${b}`))
        .map(([a, b]) => ({ src_id: `box-${a}`, dst_id: `box-${b}`, relation: 'uses', is_static: true, key_edges: [] }))
    };
    report.score = Math.max(0, report.score);
    await fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(analysis));
    await fs.writeFile(path.join(outputDir, 'health.json'), JSON.stringify(report));
    await fs.writeFile(path.join(outputDir, 'boxes-state.json'), JSON.stringify({ version: 1, generator: 'fake', files, boxes }));
  };
}

const seedAnalysis = () => parseAnalysis({ metadata: { format_version: 'v1', file_coverage_summary: {} }, files: {}, edges: [], components: [], components_relations: [] });

test('the stand-in analysis is valid', () => { assert.ok(seedAnalysis()); });

async function fourBoxRepo(t) {
  const root = await repo(t, {
    'api/routes.py': 'def list_items():\n    return 1\n', 'core/model.py': 'def build():\n    return 2\n',
    'web/page.py': 'def render():\n    return 3\n', 'web/other.py': 'def other():\n    return 6\n', 'util/text.py': 'def slug():\n    return 4\n', 'README.md': 'docs\n'
  });
  return { root, base: commit(root, 'base') };
}

test('report marks exactly the boxes whose files changed', async t => {
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': 'def list_items():\n    return 11\n', 'core/extra.py': 'def more():\n    return 5\n', 'web/page.py': null, 'README.md': 'changed docs\n' });
  const head = commit(root, 'head');
  const seededRuns = [];
  const text = await prReport(root, { base, head, runEngine: fakeEngine({ links: [['api', 'core'], ['util', 'api'], ['web', 'util']], seededRuns }) });
  assert.equal(text.split('\n')[0], MARKER);
  assert.match(text, /^## Architecture changes$/m);
  assert.match(text, /^## Health$/m);
  const block = text.match(/```mermaid\n([\s\S]*?)\n```/)[1];
  assert.match(block, /^flowchart LR\n  classDef changed stroke-width:3px/);
  assert.equal([...block.matchAll(/:::changed/g)].length, 3);
  assert.match(block, /\["api"\]:::changed/);
  assert.match(block, /\["core"\]:::changed/);
  assert.match(block, /\["web"\]:::changed/);
  assert.match(block, /\["util"\]\n/); // a neighbour, drawn plain
  assert.match(text, /^\| Box \| Added \| Changed \| Removed \|$/m);
  assert.match(text, /^\| api \| 0 \| 1 \| 0 \|$/m);
  assert.match(text, /^\| core \| 1 \| 0 \| 0 \|$/m);
  assert.match(text, /^\| web \| 0 \| 0 \| 1 \|$/m);
  assert.doesNotMatch(text, /no longer in the map/);
  assert.doesNotMatch(text, /^\| util /m);
  // The base is a full run; the head is placed from the base's state.
  assert.deepEqual(seededRuns, [false, true]);
});

test('Mermaid has at most 15 nodes and valid ids', async t => {
  const files = {};
  for (let i = 0; i < 20; i++) files[`mod${String(i).padStart(2, '0')}/f.py`] = `def f${i}():\n    return ${i}\n`;
  const root = await repo(t, files);
  const base = commit(root, 'base');
  const changed = {};
  for (let i = 0; i < 20; i++) changed[`mod${String(i).padStart(2, '0')}/f.py`] = `def f${i}():\n    return ${i + 100}\n`;
  await write(root, changed);
  const head = commit(root, 'head');
  const text = await prReport(root, { base, head, runEngine: fakeEngine() });
  const block = text.match(/```mermaid\n([\s\S]*?)\n```/)[1];
  const ids = [...block.matchAll(/^ {2}(b\d+)\[/gm)].map(m => m[1]);
  assert.equal(ids.length, 15);
  assert.deepEqual(ids, Array.from({ length: 15 }, (_, i) => `b${i + 1}`));
  assert.match(text, /5 more changed boxes are listed in the table only\./);
  assert.equal(text.split('\n').filter(line => /^\| mod\d+ /.test(line)).length, 20);
  const direct = mermaidBlock(Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, title: `T${i}`, changed: i < 3 })), [['n0', 'n39'], ['n0', 'n1']]);
  assert.equal([...direct.matchAll(/^ {2}b\d+\[/gm)].length, 15);
  assert.doesNotMatch(direct, /b16/);
});

test('titles with quotes, brackets and pipes are escaped', async t => {
  const hostile = 'A"B]C[D|E`F\\G <i>x</i> (H) {I} #J @octo *k* _l_ --> Z["end"]\nnext line';
  assert.equal(/["\][|`<>(){}]/.test(mermaidText(hostile)), false);
  assert.equal(mermaidText('a"b'), 'a#34;b');
  assert.doesNotMatch(mermaidText(hostile), /-->|\n/);
  assert.equal(/[|`<>@*[\]]/.test(markdownText(hostile)), false);
  assert.equal(markdownText('entity_repository.py'), 'entity_repository.py');
  assert.equal(markdownText('_private'), '&#95;private');
  const caveat = ' \u2014 possibly unused (no static caller found; dynamic calls are not seen)';
  assert.ok(markdownText('some_function' + caveat, 300).endsWith('not seen)'));
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': 'def list_items():\n    return 11\n' });
  const head = commit(root, 'head');
  const text = await prReport(root, { base, head, runEngine: fakeEngine({ names: { api: hostile } }) });
  const block = text.match(/```mermaid\n([\s\S]*?)\n```/)[1];
  const label = block.match(/^ {2}b1\["(.*)"\]:::changed$/m);
  assert.ok(label, block);
  assert.equal(/["\][|`<>(){}\\]/.test(label[1]), false);
  const row = text.split('\n').find(line => line.startsWith('| A'));
  assert.equal(row.split('|').length, 6); // a stray pipe in the name would add a column
  assert.equal(text.includes('`'), text.includes('```mermaid'));
  assert.equal(text.split('```').length, 3); // only the diagram fence
  assert.doesNotMatch(text.replace(/```mermaid[\s\S]*?```/, ''), /@octo/); // a mention would notify; inside the fence it is inert
});

test('health delta and new findings', async t => {
  const { root, base } = await fourBoxRepo(t);
  const many = Array.from({ length: 13 }, (_, i) => `def added_${i}():\n    pass\n`).join('');
  await write(root, { 'api/routes.py': 'def list_items():\n    return 1\n' + many });
  const head = commit(root, 'head');
  const text = await prReport(root, { base, head, runEngine: fakeEngine() });
  assert.match(text, /^Health 50 → 0 \(-50\)$/m);
  const findings = text.split('\n').filter(line => /^- /.test(line));
  assert.equal(findings.length, 10);
  assert.match(findings[0], /^- api\/routes\.py:\d+ added_\d+ is too long$/);
  assert.doesNotMatch(text, /list_items/); // the finding that already existed is not new
  assert.match(text, /New findings \(10 of 13\)/);
  // No change in findings reads as zero.
  await write(root, { 'util/text.py': 'def slug():\n    return 40\n' });
  const quiet = commit(root, 'quiet');
  const calm = await prReport(root, { base: head, head: quiet, runEngine: fakeEngine() });
  assert.match(calm, /^Health 0 → 0 \(0\)$/m);
  assert.doesNotMatch(calm, /New findings/);
});

test('a box that disappears is listed in the table but not drawn', async t => {
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'util/text.py': null });
  const head = commit(root, 'head');
  const text = await prReport(root, { base, head, runEngine: fakeEngine() });
  assert.match(text, /^\| util \(no longer in the map\) \| 0 \| 0 \| 1 \|$/m);
  assert.match(text, /No boxes of the map changed\./);
});

test('the footer counts files that were not analysed', async t => {
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': 'def list_items():\n    return 2\n' });
  const head = commit(root, 'head');
  const inner = fakeEngine();
  const runEngine = async (temp, options) => {
    await inner(temp, options);
    const file = path.join(options.outputDir, 'health.json');
    const report = JSON.parse(await fs.readFile(file, 'utf8'));
    report.skipped = ['a.py', 'b.py', 'c.js'];
    report.skippedReasons = { 'not analysed: Python parse failure': 2, 'not analysed: unreadable': 1 };
    await fs.writeFile(file, JSON.stringify(report));
  };
  const text = await prReport(root, { base, head, runEngine });
  assert.match(text, /^Not analysed: 3 files \(Python parse failure 2, unreadable 1\)$/m);
});

test('missing base commit gives a clear error', async t => {
  const { root } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': 'def list_items():\n    return 2\n' });
  commit(root, 'second');
  const clone = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-report-shallow-'));
  t.after(() => fs.rm(clone, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + root, clone], { env: GIT_ENV });
  const first = git(root, 'rev-list', '--max-parents=0', 'HEAD');
  await assert.rejects(prReport(clone, { base: first, runEngine: () => assert.fail('no engine run without a base') }), /fetch-depth: 0/);
  await assert.rejects(prReport(clone, { base: 'origin/does-not-exist' }), /fetch-depth: 0/);
  await assert.rejects(prReport(clone, { base: '--upload-pack=x' }), /fetch-depth: 0/);
});

test('no source text in the report', async t => {
  const secret = 'SECRET_BODY_TOKEN_9731';
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': `def list_items():\n    return "${secret}"\n# ${secret}\n`, 'core/model.py': `def build():\n    x = "${secret}"\n` });
  const head = commit(root, 'head');
  const text = await prReport(root, { base, head, runEngine: fakeEngine() });
  assert.doesNotMatch(text, new RegExp(secret));
  assert.doesNotMatch(text, /return|x = /);
});

test('with the real engine, a changed file marks its box and the head keeps the base box ids', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pr-report-real-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(FIXTURE, root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  const base = commit(root, 'base');
  const core = path.join(root, 'pyapp', 'core.py');
  await fs.appendFile(core, '\n\ndef brand_new_helper():\n    return 1\n');
  commit(root, 'head');
  const text = await prReport(root, { base });
  assert.equal(text.split('\n')[0], MARKER);
  assert.match(text, /:::changed/);
  assert.match(text, /^\| .* \| 0 \| 1 \| 0 \|$/m);
  assert.match(text, /^Health \d+ → \d+ \(/m);
  assert.doesNotMatch(text, /brand_new_helper\(\)/);
});

test('with the real engine, a new file in an existing folder lands in the existing box', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pr-report-seed-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(FIXTURE, root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  const base = commit(root, 'base');
  await fs.writeFile(path.join(root, 'pyapp', 'added_one.py'), 'def added_one():\n    return 1\n');
  commit(root, 'head');
  const text = await prReport(root, { base });
  const rows = text.split('\n').filter(line => /^\| .* \| \d+ \| \d+ \| \d+ \|$/.test(line));
  assert.equal(rows.length, 1, text);
  assert.match(rows[0], /^\| .* \| 1 \| 0 \| 0 \|$/);
  // The box keeps the name the base run gave it; a fresh box would be named after the new file.
  assert.doesNotMatch(rows[0], /added/i);
  assert.doesNotMatch(text, /no longer in the map/);
});

test('a finding that only moves to another line is not new', async t => {
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': '# a new comment line\n# and another\ndef list_items():\n    return 1\n' });
  const head = commit(root, 'head');
  const text = await prReport(root, { base, head, runEngine: fakeEngine() });
  assert.doesNotMatch(text, /New findings/);
  assert.doesNotMatch(text, /list_items/);
  assert.match(text, /^Health 50 → 50 \(0\)$/m);
});

test('a map rebuilt for the change says so under the table', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pr-report-rebuilt-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(FIXTURE, root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  const base = commit(root, 'base');
  const NOTICE = 'The map was rebuilt for this change, so some boxes may be renamed.';
  await fs.appendFile(path.join(root, 'pyapp', 'core.py'), '\n# touched\n');
  const small = commit(root, 'small');
  assert.doesNotMatch(await prReport(root, { base, head: small }), /rebuilt/);
  for (const name of ['core.py', 'context.py', 'cli.py', 'decorators.py']) await fs.appendFile(path.join(root, 'pyapp', name), '\n# touched again\n');
  const big = commit(root, 'big');
  const lines = (await prReport(root, { base, head: big })).split('\n');
  const table = lines.findLastIndex(line => /^\| .* \| \d+ \| \d+ \| \d+ \|$/.test(line));
  assert.equal(lines[table + 1], '');
  assert.equal(lines[table + 2], NOTICE);
  assert.equal(lines.filter(line => line === NOTICE).length, 1);
});

test('--output refuses a symlink', async () => {
  // Run through the CLI: the check lives there.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pr-report-link-')));
  try {
    await fs.cp(FIXTURE, root, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    const base = commit(root, 'base');
    await fs.appendFile(path.join(root, 'pyapp', 'core.py'), '\ndef extra():\n    return 1\n');
    commit(root, 'head');
    const victim = path.join(root, 'victim.txt');
    await fs.writeFile(victim, 'keep');
    await fs.symlink(victim, path.join(root, 'out.md'));
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'assessment.cjs'), 'pr-report', root, '--base', base, '--output', path.join(root, 'out.md')], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.equal(await fs.readFile(victim, 'utf8'), 'keep');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a side with no analysed files reads "not available", never "null"', async t => {
  const { root, base } = await fourBoxRepo(t);
  await write(root, { 'api/routes.py': 'def list_items():\n    return 2\n' });
  const head = commit(root, 'head');
  const engine = fakeEngine();
  const runEngine = async (temp, options) => {
    await engine(temp, options);
    const file = path.join(options.outputDir, 'health.json');
    const report = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...report, score: null }));
  };
  const text = await prReport(root, { base, head, runEngine });
  assert.match(text, /^Health not available \(no file was analysed\)$/m);
  assert.doesNotMatch(text, /null|NaN/);
});
