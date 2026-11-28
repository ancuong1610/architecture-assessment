'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { analysis, model, runtimeId } = require('./fixtures/unified-map.cjs');

const run = promisify(execFile);

test('unified dump includes the comparison consumed by the harness and supports a separate base model', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'dump-unified-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo, '.architecture-assessment'));
  await fs.mkdir(path.join(repo, '.codeboarding'));
  const base = path.join(repo, 'base.json');
  const baseModel = path.join(repo, 'base-model.json');
  const out = path.join(repo, 'out.json');
  const head = structuredClone(analysis);
  head.files['web/handlers.js'].methods.outer[3] = 'edited';
  await Promise.all([
    fs.writeFile(path.join(repo, '.architecture-assessment/model.json'), JSON.stringify(model)),
    fs.writeFile(path.join(repo, '.codeboarding/analysis.json'), JSON.stringify(head)),
    fs.writeFile(base, JSON.stringify(analysis)),
    fs.writeFile(baseModel, JSON.stringify({ ...model, nodes: model.nodes.filter(node => node.id !== runtimeId('store')) }))
  ]);
  const script = path.resolve(__dirname, '../scripts/dump-unified.cjs');
  await run(process.execPath, [script, repo, out, '--compare', base, '--base-model', baseModel]);
  const result = JSON.parse(await fs.readFile(out, 'utf8'));
  assert.deepEqual(result.comparison, { base: 'base.json', head: 'analysis.json', safeModeLoss: null });
  assert.equal(result.nodes.find(node => node.id === 'cb:2.1.2').change.status, 'modified');
  assert.equal(result.nodes.find(node => node.id === runtimeId('store')).change.status, 'added');

  await run(process.execPath, [script, repo, out, '--compare', base]);
  const sharedModel = JSON.parse(await fs.readFile(out, 'utf8'));
  assert.equal(sharedModel.nodes.find(node => node.id === runtimeId('store')).change.status, 'unchanged');
});
