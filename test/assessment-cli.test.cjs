'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'assessment.cjs');
const FIXTURE = path.join(__dirname, 'fixtures', 'native-engine', 'pyapp');

async function repo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-cli-'));
  await fs.cp(FIXTURE, dir, { recursive: true });
  return dir;
}
const run = (...args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const runNoPython = (...args) => execFileSync(process.execPath, [CLI, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PATH: '/nonexistent' } });

test('cli health --format json prints the report', async () => {
  const root = await repo();
  const report = JSON.parse(run('health', root, '--format', 'json'));
  assert.equal(report.version, 1);
  assert.equal(typeof report.score, 'number');
  assert.ok(report.files && report.boxes && report.counts);
});

test('cli health prints markdown by default', async () => {
  const root = await repo();
  const text = run('health', root);
  assert.match(text, /^Health \d+/);
});

test('cli health rejects an unknown format', async () => {
  const root = await repo();
  assert.throws(() => run('health', root, '--format', 'xml'));
});

test('cli structure prints "Health <score>"', async () => {
  const root = await repo();
  assert.match(run('structure', root), /Health \d+/);
  assert.equal(typeof JSON.parse(run('structure', root, '--json')).health, 'number');
});

test('cli health says why files were not analysed and that the score is partial', async () => {
  const root = await repo();
  const text = runNoPython('health', root);
  assert.match(text, /Not analysed: \d+ files? \(Python was not found/);
  assert.match(text, /The score covers only the analysed files\./);
  assert.doesNotMatch(text, /could not be read/);
});

test('cli health groups a parse failure separately and pluralises counts', async () => {
  const root = await repo();
  await fs.writeFile(path.join(root, 'broken.py'), 'def (:\n');
  const text = run('health', root);
  assert.match(text, /Not analysed: 1 file \(could not be parsed\)/);
  assert.match(text, /The score covers only the analysed files\./);
  assert.doesNotMatch(text, /\b1 (long functions|circular dependencies|unused imports)/);
});

test('cli health prints no partial-score line when every file was analysed', async () => {
  const root = await repo();
  await fs.rm(path.join(root, 'tool.go'));
  assert.doesNotMatch(run('health', root), /covers only/);
});

test('cli health names languages without an analyser', async () => {
  const root = await repo();
  assert.match(run('health', root), /Not analysed: 1 file \(no analyser for Go yet\)/);
});

test('cli pr-report prints Markdown, writes --output and needs --base', async () => {
  const root = await repo();
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  await fs.appendFile(path.join(root, 'pyapp', 'core.py'), '\n\ndef another_helper():\n    return 2\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'head');
  const text = run('pr-report', root, '--base', base);
  assert.equal(text.split('\n')[0], '<!-- alpha-architecture -->');
  assert.match(text, /^## Health$/m);
  const output = path.join(root, 'report.md');
  assert.equal(run('pr-report', root, '--base', base, '--head', 'HEAD', '--output', output), '');
  assert.equal(await fs.readFile(output, 'utf8'), text);
  assert.throws(() => run('pr-report', root));
  assert.throws(() => run('pr-report', root, '--base', base, '--bogus', 'x'));
});

test('cli health on Python code without Python does not claim a score', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-cli-py-'));
  await fs.writeFile(path.join(root, 'app.py'), 'def main():\n    return 1\n');
  const text = runNoPython('health', root);
  assert.match(text, /^Health not available: no file was analysed/);
  assert.doesNotMatch(text, /null/);
  assert.match(runNoPython('structure', root), /Health not available/);
});

test('cli health never overwrites a CodeBoarding analysis.json and says where the health came from', async () => {
  const { spawnSync } = require('node:child_process');
  const root = await repo();
  await fs.mkdir(path.join(root, '.codeboarding'));
  const foreign = JSON.stringify({ metadata: { format_version: 'v1', generator: 'codeboarding@1' }, files: {}, components: [] });
  await fs.writeFile(path.join(root, '.codeboarding', 'analysis.json'), foreign);
  const result = spawnSync(process.execPath, [CLI, 'health', root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Health \d+/);
  assert.equal(await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8'), foreign);
  await assert.rejects(fs.stat(path.join(root, '.architecture-assessment', 'health.json')));
  assert.match(result.stderr, /not written.*CodeBoarding|CodeBoarding.*left as it is/i);
  // A native or missing analysis is refreshed in place as before.
  const fresh = await repo();
  run('health', fresh);
  assert.ok(await fs.stat(path.join(fresh, '.architecture-assessment', 'health.json')));
});

test('cli readiness prints plain text and --json report', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-cli-readiness-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'app.js'), '/** Main app. */\nexport function run() {}\n');
  const text = run('readiness', root);
  assert.match(text, /Readiness: Code ✓ · Docs ✗ · Tests ✗/);
  assert.match(text, /poor/);
  const data = JSON.parse(run('readiness', root, '--json'));
  assert.equal(data.version, 1);
  assert.equal(data.outcome, 'poor');
  assert.equal(data.layers.length, 3);
  assert.throws(() => run('readiness', root, '--bogus'));
});
