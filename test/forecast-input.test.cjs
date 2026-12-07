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
