'use strict';

const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readAnalysis } = require('../src/cb-analysis.cjs');
const { loadModel } = require('../src/system-model.cjs');
const { composeUnified } = require('../src/unified-model.cjs');

async function main() {
  const { positionals: [repo, out, ...extra], values } = parseArgs({
    allowPositionals: true, options: { analysis: { type: 'string' } }
  });
  if (!repo || !out || extra.length) {
    throw new Error('Usage: node scripts/dump-unified.cjs <repo> <out.json> [--analysis <analysis.json>]');
  }
  const [model, analysis] = await Promise.all([
    loadModel(repo), readAnalysis(values.analysis ?? path.join(repo, '.codeboarding', 'analysis.json'))
  ]);
  if (!model) throw new Error('No .architecture-assessment/model.json. Build the map first.');
  await writeFile(out, JSON.stringify(composeUnified({ model, analysis })) + '\n');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
