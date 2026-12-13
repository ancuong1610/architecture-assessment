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
