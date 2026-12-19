'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectFacts, symbolKey } = require('../src/engine/facts.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'native-engine');

function copyFixture(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-facts-'));
  const target = path.join(dir, name);
  fs.cpSync(path.join(FIXTURES, name), target, { recursive: true });
  return target;
}

test('pyapp: files, shallow files, module symbols and methods', async () => {
  const facts = await collectFacts(copyFixture('pyapp'));
  assert.equal(facts.files.size, 6);
  assert.deepEqual([...facts.files.keys()].every(f => f.endsWith('.py')), true);
  assert.deepEqual(facts.notAnalysed.find(n => n.file === 'tool.go'), { file: 'tool.go', reason: 'not analysed: Go' });
  assert.ok(facts.shallow.has('tool.go'));
  for (const file of ['README.md', 'pyproject.toml']) {
    assert.deepEqual(facts.notAnalysed.find(n => n.file === file), { file, reason: 'not source' });
  }
  for (const file of facts.files.keys()) {
    const modules = [...facts.symbols.values()].filter(s => s.file === file && s.kind === 'module');
    assert.equal(modules.length, 1, file);
    assert.equal(modules[0].start, 1);
    assert.equal(modules[0].end, facts.files.get(file).lineCount);
    assert.equal(modules[0].qualifiedName, facts.files.get(file).module);
  }
  assert.equal(facts.files.get('pyapp/core.py').module, 'pyapp.core');
  const run = facts.symbols.get(symbolKey('pyapp/core.py', 'Command.run'));
  assert.equal(run.kind, 'method');
  assert.ok(run.start <= run.end);
  assert.match(run.hash, /^[0-9a-f]{64}$/);
  assert.equal(run.owner, symbolKey('pyapp/core.py', 'Command'));
  assert.equal(symbolKey('a.py', 'x').length, 12);
  assert.equal(facts.totalFiles, facts.files.size + facts.notAnalysed.length);
  const makeContext = symbolKey('pyapp/core.py', 'Command.make_context');
  assert.ok(facts.calls.some(c => c.from === run.id && c.to === makeContext && c.line > 0));
  assert.ok(facts.imports.some(i => i.fromFile === 'pyapp/core.py' && i.toFile === 'pyapp/context.py'));
});

test('tsapp: listOrders calls findAll', async () => {
  const facts = await collectFacts(copyFixture('tsapp'));
  const from = symbolKey('src/orders.ts', 'listOrders');
  const to = symbolKey('src/repo.ts', 'findAll');
  const call = facts.calls.find(c => c.from === from && c.to === to);
  assert.ok(call);
  assert.equal(call.callee, 'findAll');
  assert.ok(call.line > 0);
  assert.equal(facts.files.get('src/orders.ts').language, 'typescript');
  assert.equal(facts.files.get('bin/cli.js').language, 'javascript');
  assert.equal(facts.totalFiles, facts.files.size + facts.notAnalysed.length);
});

test('no Python interpreter: .py files are not analysed and nothing throws', async () => {
  const root = copyFixture('pyapp');
  const saved = { PATH: process.env.PATH, py: process.env.ARCHITECTURE_ASSESSMENT_PYTHON };
  process.env.PATH = '';
  delete process.env.ARCHITECTURE_ASSESSMENT_PYTHON;
  try {
    const facts = await collectFacts(root, { python: '/nonexistent/python' });
    const py = facts.notAnalysed.filter(n => n.file.endsWith('.py'));
    assert.equal(py.length, 6);
    for (const entry of py) assert.equal(entry.reason, 'not analysed: Python interpreter not found');
    assert.equal(facts.files.size, 0);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.py === undefined) delete process.env.ARCHITECTURE_ASSESSMENT_PYTHON;
    else process.env.ARCHITECTURE_ASSESSMENT_PYTHON = saved.py;
  }
});

test('ignore files: .codeboardingignore and .architecture-assessment/ignore', async () => {
  const root = copyFixture('pyapp');
  fs.writeFileSync(path.join(root, '.codeboardingignore'), '# comment\npyapp/decorators.py\n');
  let facts = await collectFacts(root);
  assert.deepEqual(facts.notAnalysed.find(n => n.file === 'pyapp/decorators.py'),
    { file: 'pyapp/decorators.py', reason: 'ignored' });
  assert.ok(!facts.files.has('pyapp/decorators.py'));
  assert.equal(facts.files.size, 5);

  fs.rmSync(path.join(root, '.codeboardingignore'));
  fs.mkdirSync(path.join(root, '.architecture-assessment'));
  fs.writeFileSync(path.join(root, '.architecture-assessment', 'ignore'), '**/co*.py\npyapp/\n!pyapp/core.py\n');
  facts = await collectFacts(root);
  const reason = file => facts.notAnalysed.find(n => n.file === file)?.reason;
  assert.equal(reason('pyapp/context.py'), 'ignored');
  assert.equal(reason('pyapp/cli.py'), 'ignored');
  assert.equal(reason('pyapp/core.py'), 'ignored'); // directory rule wins over a file negation, as in gitignore
  assert.equal(facts.files.size, 0);
  assert.equal(facts.totalFiles, facts.files.size + facts.notAnalysed.length);
});

test('module pseudo-symbol does not collide with a same-named member', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-facts-'));
  fs.writeFileSync(path.join(root, 'main.py'), 'def main():\n    return 1\n\n\nmain()\n');
  const facts = await collectFacts(root);
  const inFile = [...facts.symbols.values()].filter(s => s.file === 'main.py');
  const module = inFile.filter(s => s.kind === 'module');
  const fn = inFile.filter(s => s.kind === 'function' && s.name === 'main');
  assert.equal(module.length, 1);
  assert.equal(fn.length, 1);
  assert.notEqual(module[0].id, fn[0].id);
  assert.ok(facts.calls.some(c => c.from === module[0].id && c.to === fn[0].id));
  assert.ok(!facts.calls.some(c => c.from === fn[0].id && c.to === fn[0].id));
});

test('members sharing a qualified name are all kept with distinct ids', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-facts-'));
  fs.writeFileSync(path.join(root, 'a.py'), 'class A:\n    def f(self):\n        return 1\n\n    def f(self):\n        return 2\n');
  const facts = await collectFacts(root);
  const fs_ = [...facts.symbols.values()].filter(s => s.file === 'a.py' && s.qualifiedName === 'A.f');
  assert.equal(fs_.length, 2);
  assert.notEqual(fs_[0].id, fs_[1].id);
  assert.deepEqual(fs_.map(s => s.start).sort((a, b) => a - b), [2, 5]);
  assert.ok(facts.warnings.some(w => /share a qualified name/.test(w)));
});

test('tests, test support, docs and examples are not analysed', async () => {
  const root = copyFixture('pyapp');
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'tests', 'test_core.py'), 'def test_a():\n    pass\n');
  fs.mkdirSync(path.join(root, 'examples'));
  fs.writeFileSync(path.join(root, 'examples', 'demo.py'), 'def demo():\n    pass\n');
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs', 'conf.py'), 'x = 1\n');
  const facts = await collectFacts(root);
  assert.deepEqual(facts.notAnalysed.find(n => n.file === 'tests/test_core.py'), { file: 'tests/test_core.py', reason: 'test or test support' });
  assert.deepEqual(facts.notAnalysed.find(n => n.file === 'examples/demo.py'), { file: 'examples/demo.py', reason: 'docs or examples' });
  assert.deepEqual(facts.notAnalysed.find(n => n.file === 'docs/conf.py'), { file: 'docs/conf.py', reason: 'docs or examples' });
  for (const f of ['tests/test_core.py', 'examples/demo.py', 'docs/conf.py']) assert.ok(!facts.files.has(f), f);
  assert.equal(facts.totalFiles, facts.files.size + facts.notAnalysed.length);
});

test('harness dot-folders (.specify, .kiro, .claude, .github, .cursor) are not analysed', async () => {
  const root = gitRepo({
    'app.py': 'def main():\n    return 1\n',
    '.specify/scripts/bash/markdown_sections.py': 'def run():\n    return 1\n',
    '.kiro/hooks/check.js': 'function run() { return 1; }\n',
    '.claude/scripts/helper.py': 'def help_me():\n    return 1\n',
    '.github/scripts/release.mjs': 'export function rel() { return 1; }\n',
    '.cursor/rules/gen.ts': 'export function gen() { return 1; }\n',
  });
  const harnessFiles = [
    '.specify/scripts/bash/markdown_sections.py',
    '.kiro/hooks/check.js',
    '.claude/scripts/helper.py',
    '.github/scripts/release.mjs',
    '.cursor/rules/gen.ts',
  ];
  const facts = await collectFacts(root);
  assert.ok(facts.files.has('app.py'));
  for (const rel of harnessFiles) {
    assert.ok(!facts.files.has(rel), `should not analyse ${rel}`);
    assert.ok(!facts.shallow.has(rel), `should not shallow-analyse ${rel}`);
    assert.ok(facts.notAnalysed.some(n => n.file === rel), `should record ${rel} in notAnalysed`);
  }
  assert.equal(facts.totalFiles, facts.files.size + facts.notAnalysed.length);
});

function gitRepo(files, links = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-facts-git-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  for (const [link, target] of Object.entries(links)) fs.symlinkSync(target, path.join(root, link));
  const git = (...args) => require('node:child_process').spawnSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  return root;
}

test('a tracked symlinked shallow file is not read: lineCount stays 1', async () => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-outside-')), 'secret.go');
  fs.writeFileSync(outside, 'a\nb\nc\nd\ne\n');
  const root = gitRepo({ 'a.py': 'def a():\n    return 1\n' }, { 'x.go': outside });
  const facts = await collectFacts(root);
  assert.equal(facts.shallow.get('x.go')?.lineCount, 1);
});

test('an oversized shallow file counts as one line', async () => {
  const root = gitRepo({ 'a.py': 'def a():\n    return 1\n', 'big.go': 'x\n'.repeat(500_000) });
  const facts = await collectFacts(root);
  assert.equal(facts.shallow.get('big.go')?.lineCount, 1);
});

test('a Python file that Python skipped is not blamed on a missing interpreter', async () => {
  const root = gitRepo({ 'a.py': 'def a():\n    return 1\n', 'big.py': '# pad\n'.repeat(200_000) + 'def b():\n    return 2\n' });
  const facts = await collectFacts(root);
  if (!facts.files.has('a.py')) return; // no Python on this machine: nothing to prove
  const entry = facts.notAnalysed.find(n => n.file === 'big.py');
  if (entry) assert.notEqual(entry.reason, 'not analysed: Python interpreter not found');
});

test('facts carry unusedImports only for analysed files', async () => {
  const root = gitRepo({
    'a.ts': "import { x } from './b';\nexport const a = 1;\n",
    'b.ts': 'export const x = 1;\n',
    'ignored/c.ts': "import { y } from '../b';\n",
    '.codeboardingignore': 'ignored/\n',
  });
  const facts = await collectFacts(root);
  assert.deepEqual(facts.unusedImports.map(u => [u.file, u.name, u.line, u.module]), [['a.ts', 'x', 1, './b']]);
});

test('importedNames: names each import statement takes, matched to the resolved file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-imported-'));
  fs.mkdirSync(path.join(dir, 'app'));
  fs.writeFileSync(path.join(dir, 'app', 'comp.tsx'), 'export function Widget() { return null; }\nexport default function Page() { return null; }\nexport function Spare() { return null; }\n');
  fs.writeFileSync(path.join(dir, 'app', 'root.tsx'), 'import Home, { Widget as W } from "./comp";\nexport const routes = { Component: W, Home };\n');
  fs.writeFileSync(path.join(dir, 'app', 'util.py'), 'def helper():\n    return 1\n\ndef spare():\n    return 2\n');
  fs.writeFileSync(path.join(dir, 'app', 'main.py'), 'from app.util import helper as h\n\nREF = h\n');
  const facts = await collectFacts(dir);
  const got = facts.importedNames.map((n) => `${n.fromFile}>${n.toFile}:${n.name}`).sort();
  assert.ok(got.includes('app/root.tsx>app/comp.tsx:Widget'), got.join('\n'));
  assert.ok(got.includes('app/root.tsx>app/comp.tsx:default'), got.join('\n'));
  assert.ok(got.includes('app/main.py>app/util.py:helper'), got.join('\n'));
  assert.ok(!got.some((g) => g.endsWith(':Spare')));
});

test('imports are sorted, de-duplicated and split into internal, external and stdlib', async () => {
  const root = gitRepo({
    'app/__init__.py': '',
    'app/util.py': 'def helper():\n    return 1\n',
    'app/main.py': 'import bleak.backends.device\nimport asyncio\nimport json\nimport asyncio\nfrom .util import helper\n\nVALUE = helper\n',
    'web/helper.ts': 'export const helper = 1;\n',
    'web/main.ts': "import * as fs from 'node:fs';\nimport { readFile } from 'node:fs/promises';\nimport * as path from 'path';\nimport chalk from 'chalk';\nimport { thing } from '@scope/pkg/subpath';\nimport { helper } from './helper';\nconsole.log(fs, readFile, path, chalk, thing, helper);\n",
  });
  const facts = await collectFacts(root);
  assert.deepEqual(facts.files.get('app/main.py').imports, {
    internal: ['app/util.py'], external: ['bleak'], external_stdlib: ['asyncio', 'json']
  });
  assert.deepEqual(facts.files.get('web/main.ts').imports, {
    internal: ['web/helper.ts'], external: ['@scope/pkg', 'chalk'], external_stdlib: ['fs', 'path']
  });
  assert.deepEqual(facts.files.get('app/util.py').imports, { internal: [], external: [], external_stdlib: [] });
});
