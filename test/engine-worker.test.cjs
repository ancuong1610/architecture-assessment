'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runNativeEngineInWorker } = require('../src/engine/worker-run.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'native-engine', 'tsapp');

async function repo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-worker-'));
  await fs.cp(FIXTURE, dir, { recursive: true });
  return dir;
}

test('the engine runs in a worker thread: same files written, result returned, progress forwarded, main thread free', async () => {
  const root = await repo();
  const progress = [];
  let last = Date.now(), maxStall = 0;
  const timer = setInterval(() => { const now = Date.now(); maxStall = Math.max(maxStall, now - last - 5); last = now; }, 5);
  const run = await runNativeEngineInWorker(root, { onProgress: message => progress.push(message) });
  clearInterval(timer);
  assert.equal(run.update.rebuilt, true);
  assert.ok(run.analysis.components.length > 0 && run.health.version === 1 && run.stats.files > 0);
  assert.ok(parseAnalysis(await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8')));
  for (const name of ['flows.json', 'health.json', 'boxes-state.json']) assert.ok(await fs.stat(path.join(root, '.architecture-assessment', name)));
  assert.deepEqual(progress.slice(0, 2), ['Reading code', 'Finding entry points']);
  assert.ok(maxStall < 250, `main thread blocked ${maxStall} ms`);
  const again = await runNativeEngineInWorker(root);
  assert.equal(again.update.rebuilt, false);
});

test('aborting a worker run rejects with AbortError and leaves no temp files', async () => {
  const root = await repo();
  const controller = new AbortController();
  const run = runNativeEngineInWorker(root, { signal: controller.signal, onProgress: () => controller.abort() });
  await assert.rejects(run, { name: 'AbortError' });
  const leftovers = await fs.readdir(path.join(root, '.codeboarding')).catch(() => []);
  assert.deepEqual(leftovers.filter(name => name.endsWith('.tmp')), []);
  const already = new AbortController();
  already.abort();
  await assert.rejects(runNativeEngineInWorker(root, { signal: already.signal }), { name: 'AbortError' });
});

test('an engine error in the worker rejects with its message', async () => {
  await assert.rejects(runNativeEngineInWorker(path.join(os.tmpdir(), 'no-such-repo-' + Date.now())), error =>
    error instanceof Error && error.message.length > 0 && error.name !== 'AbortError');
});
