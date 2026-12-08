'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { fileClass, forecastInput } = require('../src/forecast-input.cjs');

const run = promisify(execFile);

async function repo(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'forecast-input-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = async args => (await run('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root })).stdout.trim();
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  };
  await git(['init', '-q', '-b', 'main']);
  return { root, git, write, commit: async message => {
    await git(['add', '-A']);
    await git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message]);
    return git(['rev-parse', 'HEAD']);
  } };
}

test('fileClass sorts paths into doc, test, code and other', () => {
  const table = {
    'docs/a.md': 'doc', 'README.md': 'doc', 'doc/guide.txt': 'doc', 'CHANGELOG.md': 'other', 'docs/CHANGELOG.md': 'other',
    'src/a.test.ts': 'test', 'src/a.spec.js': 'test', 'tests/helpers/x.py': 'test', 'pkg/__tests__/a.js': 'test',
    'src/a.ts': 'code', 'lib/b.py': 'code'
  };
  for (const [file, expected] of Object.entries(table)) assert.equal(fileClass(file), expected, file);
});

test('forecastInput returns doc and test lines and never the code of the branch', async t => {
  const { root, write, commit } = await repo(t);
  await write('src/old.ts', 'export const old = 1;\n');
  await write('docs/existing.md', 'one\ntwo\n');
  const base = await commit('base');
  await write('src/new.ts', 'export const SECRET_CODE = 1;\n');
  await write('docs/new.md', '# New\nthe `billing/` service\n');
  await write('docs/existing.md', 'one\ntwo\nthree\n');
  await write('tests/new.test.js', "import x from '../src/new';\nconst y = require('./helper');\ntest('a', () => {});\n");
  await write('tests/py_test.py', 'import os\nfrom pkg.mod import thing\n');
  const head = await commit('head');

  const result = await forecastInput(root, { base, head });
  assert.equal(result.base, base);
  assert.equal(result.head, head);
  assert.equal(result.reason, undefined);
  assert.ok(!JSON.stringify(result).includes('SECRET_CODE'));
  const docs = new Map(result.docs.map(doc => [doc.path, doc]));
  assert.deepEqual([...docs.keys()].sort(), ['docs/existing.md', 'docs/new.md']);
  assert.equal(docs.get('docs/new.md').status, 'A');
  assert.deepEqual(docs.get('docs/new.md').added, [{ line: 1, text: '# New' }, { line: 2, text: 'the `billing/` service' }]);
  assert.equal(docs.get('docs/existing.md').status, 'M');
  assert.deepEqual(docs.get('docs/existing.md').added, [{ line: 3, text: 'three' }]);
  const tests = new Map(result.tests.map(item => [item.path, item]));
  assert.deepEqual([...tests.keys()].sort(), ['tests/new.test.js', 'tests/py_test.py']);
  assert.deepEqual(tests.get('tests/new.test.js').imports, ['../src/new', './helper']);
  assert.equal(tests.get('tests/new.test.js').added[0].line, 1);
  assert.deepEqual(tests.get('tests/py_test.py').imports, ['os', 'pkg.mod']);
});

test('a branch that only changes code has an empty forecast input with a reason', async t => {
  const { root, write, commit } = await repo(t);
  await write('src/a.ts', 'a\n');
  const base = await commit('base');
  await write('src/b.ts', 'b\n');
  const head = await commit('head');
  assert.deepEqual(await forecastInput(root, { base, head }), { base, head, docs: [], tests: [], reason: 'no docs or tests changed' });
});

test('fileClass: a code extension is never a doc, and only doc-like files under docs/ are docs', () => {
  const table = {
    'src/doc/parser.ts': 'code', 'docs/site/src/App.tsx': 'code', 'docs/build.py': 'code',
    'docs/a.rst': 'doc', 'docs/a.txt': 'doc', 'docs/a.adoc': 'doc', 'docs/a.mdx': 'doc', 'doc/img/x.png': 'other',
    'docs/api.test.ts': 'test', 'docs/tests/x.js': 'test'
  };
  for (const [file, expected] of Object.entries(table)) assert.equal(fileClass(file), expected, file);
});

test('forecastInput rejects refs that look like options and resolves refs to SHAs', async t => {
  const { root, write, commit } = await repo(t);
  await write('docs/a.md', 'a\n');
  const base = await commit('base');
  await write('docs/a.md', 'a\nb\n');
  const head = await commit('head');
  await assert.rejects(forecastInput(root, { base: '--output=/tmp/x', head }));
  await assert.rejects(forecastInput(root, { base, head: '-h' }));
  const viaName = await forecastInput(root, { base: 'HEAD~1', head: 'HEAD' });
  assert.equal(viaName.base, base);
  assert.equal(viaName.head, head);
});

test('added lines starting with ++ keep their text and later line numbers', async t => {
  const { root, write, commit } = await repo(t);
  await write('docs/a.md', 'one\n');
  const base = await commit('base');
  await write('docs/a.md', 'one\n++ two\n+++ three\nfour\n');
  const head = await commit('head');
  const result = await forecastInput(root, { base, head });
  assert.deepEqual(result.docs[0].added, [{ line: 2, text: '++ two' }, { line: 3, text: '+++ three' }, { line: 4, text: 'four' }]);
});

test('binary doc files add no lines and unsupported test files are not shown', async t => {
  const { root, write, commit } = await repo(t);
  await write('docs/a.md', 'one\n');
  const base = await commit('base');
  await write('docs/a.md', Buffer.from([0x41, 0x00, 0x42, 0x0a]).toString('latin1'));
  await write('tests/data.test.json', '{"x": 1}\n');
  const head = await commit('head');
  const result = await forecastInput(root, { base, head });
  assert.deepEqual(result.docs[0].added, []);
  assert.deepEqual(result.tests[0].imports, []);
});

test('oversized files are skipped with a reason and added lines are capped at 400 per file', async t => {
  const { root, write, commit } = await repo(t);
  await write('docs/a.md', 'one\n');
  const base = await commit('base');
  await write('docs/long.md', Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n') + '\n');
  const head = await commit('head');
  const result = await forecastInput(root, { base, head });
  assert.equal(result.docs[0].added.length, 400);
  assert.equal(result.docs[0].truncated, true);
  assert.deepEqual(result.skipped ?? [], []);
  const big = await forecastInput(root, { base, head, fileBuffer: 5000 });
  assert.equal(big.docs.length, 0);
  assert.equal(big.skipped[0].path, 'docs/long.md');
  assert.match(big.skipped[0].reason, /too large|buffer/i);
});

test('forecastInput in a subfolder of the repository reads that folder only, with paths relative to it', async t => {
  const { root, write, commit } = await repo(t);
  await write('app/docs/a.md', 'one\n');
  await write('other/docs/b.md', 'one\n');
  const base = await commit('base');
  await write('app/docs/a.md', 'one\nthe billing service\n');
  await write('other/docs/b.md', 'one\nnot this one\n');
  await write('app/tests/x.test.js', "import a from '../src/a';\n");
  const head = await commit('head');
  const input = await forecastInput(path.join(root, 'app'), { base, head });
  assert.deepEqual(input.docs.map(file => [file.path, file.added.map(item => item.text)]), [['docs/a.md', ['the billing service']]]);
  assert.deepEqual(input.tests.map(file => [file.path, file.imports]), [['tests/x.test.js', ['../src/a']]]);
});

test('forecastInput stops on an aborted signal', async t => {
  const { root, write, commit } = await repo(t);
  await write('docs/a.md', 'one\n');
  const base = await commit('base');
  await write('docs/a.md', 'two\n');
  const head = await commit('head');
  await assert.rejects(forecastInput(root, { base, head, signal: AbortSignal.abort() }), { name: 'AbortError' });
});
