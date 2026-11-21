const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { readBaselineText } = require('../src/git-evidence.cjs');

test('reads historical text from a nested Git workspace and rejects other objects', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assessment-git-evidence-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const inner = path.join(root, 'workspace');
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, 'with space.ts'), 'export const answer = 41;\n');
  fs.writeFileSync(path.join(inner, 'binary.ts'), Buffer.from([0, 1, 2]));
  fs.writeFileSync(path.join(inner, 'large.ts'), Buffer.alloc(2 * 1024 * 1024 + 1, 97));
  fs.symlinkSync('with space.ts', path.join(inner, 'alias.ts'));
  fs.writeFileSync(path.join(root, 'outside.ts'), 'outside\n');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  fs.unlinkSync(path.join(inner, 'with space.ts'));
  fs.writeFileSync(path.join(inner, 'added.ts'), 'export const answer = 42;\n');

  assert.equal(await readBaselineText(inner, commit, 'with space.ts'), 'export const answer = 41;\n');
  for (const file of ['binary.ts', 'large.ts', 'alias.ts', 'added.ts', '../outside.ts', '/etc/passwd']) {
    assert.equal(await readBaselineText(inner, commit, file), null);
  }
  assert.equal(await readBaselineText(inner, 'HEAD', 'with space.ts'), null);
});
