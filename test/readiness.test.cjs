'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readiness, hasDocstring } = require('../src/readiness.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'readiness-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mkdir = dir => fs.mkdir(path.join(root, dir), { recursive: true });
  const write = async (file, text) => {
    await mkdir(path.posix.dirname(file));
    await fs.writeFile(path.join(root, file), text);
  };
  return { root, mkdir, write };
}

const byId = (report, id) => report.layers.find(layer => layer.id === id);

test('code-only repo (SampleLib shape) has missing docs and tests, poor outcome, and not-a-git-repo note', async t => {
  const { root, write } = await fixture(t);
  await write('src/app.py', 'def run():\n    return 1\n');
  await write('src/util.py', 'def helper(x):\n    return x + 1\n');
  await write('README.md', '# SampleLib\n\nShort stub.\n'); // < 20 non-blank lines -> excluded

  const report = await readiness(root);
  assert.equal(report.version, 1);
  assert.equal(report.outcome, 'poor');

  const code = byId(report, 'code');
  assert.equal(code.status, 'thin');
  assert.match(code.label, /no docstrings/i);
  assert.equal(code.evidence.sourceFiles, 2);
  assert.equal(code.evidence.documentedFiles, 0);
  assert.equal(code.evidence.ratio, 0);
  assert.equal(code.hint, 'Add docstrings to public functions; the map uses them as intent.');

  const docs = byId(report, 'docs');
  assert.equal(docs.status, 'missing');
  assert.equal(docs.evidence.intentDocs, 0);
  assert.deepEqual(docs.evidence.harness, []);
  assert.equal(docs.evidence.commits, 0);
  assert.equal(docs.evidence.note, 'not a git repository');
  assert.equal(docs.hint, 'Write down what the code is for: a README section per module, or a spec-first workflow such as SpecKit.');

  const tests = byId(report, 'tests');
  assert.equal(tests.status, 'missing');
  assert.equal(tests.evidence.testFiles, 0);
  assert.equal(tests.evidence.sourceFiles, 2);
  assert.equal(tests.hint, 'Add tests; the map uses them as proof that a box does what its docs claim.');
});

test('README-only repo with >= 20 non-blank lines and few commits gives thin docs', async t => {
  const { root, write } = await fixture(t);
  await write('src/index.js', '/** Main entry point. */\nexport function main() {}\n');
  await write('src/helper.js', 'export function helper() {}\n');
  const lines = Array.from({ length: 22 }, (_, i) => `Line ${i + 1} describing the project.`);
  await write('README.md', lines.join('\n') + '\n');
  await write('test/index.test.js', 'test("ok", () => {});\n');

  const report = await readiness(root, { git: { isRepo: true, commits: 5 } });
  assert.equal(byId(report, 'code').status, 'ok');
  assert.equal(byId(report, 'docs').status, 'thin');
  assert.equal(byId(report, 'docs').evidence.intentDocs, 1);
  assert.equal(byId(report, 'docs').evidence.commits, 5);
  assert.equal(byId(report, 'tests').status, 'ok');
  assert.equal(report.outcome, 'partial');
});

test('SpecKit repo detects harness, ok docs, ordered readingOrder, and does not count specs/*.md as tests', async t => {
  const { root, write } = await fixture(t);
  await write('src/auth.ts', '/** Handles authentication. */\nexport function login() {}\n');
  await write('.specify/memory/constitution.md', '# Constitution\n\nPrinciples.\n');
  await write('specs/001-auth/spec.md', '# Auth Spec\n\nRequirements.\n');
  await write('specs/001-auth/plan.md', '# Auth Plan\n\nSteps.\n');
  await write('specs/001-auth/tasks.md', '# Tasks\n\n- [ ] Do it\n');

  const report = await readiness(root, { git: { isRepo: true, commits: 3 } });
  assert.equal(byId(report, 'code').status, 'ok');
  assert.equal(byId(report, 'docs').status, 'ok');
  assert.deepEqual(byId(report, 'docs').evidence.harness, ['speckit']);
  assert.equal(byId(report, 'docs').evidence.intentDocs, 4);
  assert.equal(byId(report, 'tests').status, 'missing');
  assert.equal(byId(report, 'tests').evidence.testFiles, 0);
  assert.equal(report.outcome, 'poor');

  assert.deepEqual(report.readingOrder, [
    { file: '.specify/memory/constitution.md', kind: 'rules', harness: 'speckit' },
    { file: 'specs/001-auth/spec.md', kind: 'spec', harness: 'speckit' },
    { file: 'specs/001-auth/plan.md', kind: 'plan', harness: 'speckit' },
    { file: 'specs/001-auth/tasks.md', kind: 'tasks', harness: 'speckit' }
  ]);
});

test('full repo with docstrings, >= 3 docs, >= 10 commits, and >= 0.2 test ratio has good outcome', async t => {
  const { root, write } = await fixture(t);
  await write('src/a.py', '"""Module A."""\ndef a():\n    return 1\n');
  await write('src/b.py', 'def b():\n    """Function B."""\n    return 2\n');
  await write('src/c.py', 'def c():\n    return 3\n');
  await write('docs/overview.md', '# Overview\n');
  await write('docs/api.md', '# API\n');
  await write('docs/data.md', '# Data\n');
  await write('tests/test_a.py', 'def test_a():\n    assert True\n');

  const report = await readiness(root, { git: { isRepo: true, commits: 12 } });
  assert.equal(byId(report, 'code').status, 'ok');
  assert.equal(byId(report, 'docs').status, 'ok');
  assert.equal(byId(report, 'tests').status, 'ok');
  assert.equal(report.outcome, 'good');
});

test('hasDocstring detects docstrings across Python, JS/TS, Java/Kotlin/C#/PHP, and Go/Rust/Swift', () => {
  // Python
  assert.equal(hasDocstring('a.py', '#!/usr/bin/env python3\n"""Module doc."""\nx = 1\n'), true);
  assert.equal(hasDocstring('a.py', "def foo():\n    '''Function doc.'''\n    pass\n"), true);
  assert.equal(hasDocstring('a.py', 'def foo():\n    # plain comment\n    return 1\n'), false);

  // JS/TS/Java/Kotlin/C#/PHP
  for (const file of ['a.js', 'a.ts', 'A.java', 'A.kt', 'A.cs', 'a.php']) {
    assert.equal(hasDocstring(file, '/** Describes symbol. */\nfunction f() {}\n'), true, file);
    assert.equal(hasDocstring(file, '// plain comment\nfunction f() {}\n'), false, file);
  }

  // Go/Rust/Swift
  assert.equal(hasDocstring('a.go', 'package main\n\n// Run starts the app.\nfunc Run() {}\n'), true);
  assert.equal(hasDocstring('a.go', 'package main\n\nfunc Run() {}\n'), false);
  assert.equal(hasDocstring('a.rs', '/// Computes sum.\npub fn sum() -> i32 { 0 }\n'), true);
  assert.equal(hasDocstring('a.rs', 'pub fn sum() -> i32 { 0 }\n'), false);
  assert.equal(hasDocstring('a.swift', '/// User record.\npublic struct User {}\n'), true);
  assert.equal(hasDocstring('a.swift', 'struct User {}\n'), false);
});

test('tests layer recognises test folders and test filename conventions', async t => {
  const { root, write } = await fixture(t);
  for (let i = 0; i < 10; i++) await write(`src/m${i}.js`, '/** doc */\nexport const x = 1;\n');
  await write('src/m0.test.js', 'test();\n');
  await write('src/m1.spec.ts', 'test();\n');
  await write('pkg/test_auth.py', 'def test_x(): pass\n');
  await write('pkg/auth_test.py', 'def test_y(): pass\n');
  await write('pkg/auth_test.go', 'package pkg\n');
  await write('pkg/AuthTest.java', 'class AuthTest {}\n');
  await write('__tests__/app.js', 'test();\n');

  const report = await readiness(root, { git: { isRepo: true, commits: 0 } });
  const tests = byId(report, 'tests');
  assert.equal(tests.evidence.testFiles, 7);
  assert.equal(tests.evidence.sourceFiles, 10);
  assert.equal(tests.status, 'ok');
});

test('generated folders are not counted as source', () => {
  const { isSourceFile } = require('../src/readiness.cjs');
  assert.equal(isSourceFile('dist/app.js'), false);
  assert.equal(isSourceFile('pkg/vendor/lib.go'), false);
  assert.equal(isSourceFile('src/app.js'), true);
});
