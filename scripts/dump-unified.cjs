'use strict';

const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readAnalysis } = require('../src/cb-analysis.cjs');
const { loadModel } = require('../src/system-model.cjs');
const { readJson } = require('../src/snapshot.cjs');
const { composeComparison } = require('../src/unified-compare.cjs');
const { loadUnifiedIntent } = require('../src/unified-intent.cjs');
const { composeUnified } = require('../src/unified-model.cjs');
const { createDocStructureLoader, attachDocStructure } = require('../src/doc-structure.cjs');
const { verifiesWorkspaceImport } = require('../src/unified-tab.cjs');

async function main() {
  const { positionals: [repo, out, ...extra], values } = parseArgs({
    allowPositionals: true, options: { analysis: { type: 'string' }, compare: { type: 'string' },
      'base-model': { type: 'string' } }
  });
  if (!repo || !out || extra.length || (values['base-model'] && !values.compare)) {
    throw new Error('Usage: node scripts/dump-unified.cjs <repo> <out.json> [--analysis <analysis.json>] ' +
      '[--compare <base analysis.json> [--base-model <base model.json>]]');
  }
  const headFile = values.analysis ?? path.join(repo, '.codeboarding', 'analysis.json');
  const [model, analysis] = await Promise.all([loadModel(repo), readAnalysis(headFile)]);
  if (!model) throw new Error('No .architecture-assessment/model.json. Build the map first.');
  let result;
  if (values.compare) {
    const [base, baseModel] = await Promise.all([
      readAnalysis(values.compare), values['base-model'] ? readJson(path.resolve(values['base-model'])) : model
    ]);
    if (!Array.isArray(baseModel?.nodes) || !Array.isArray(baseModel?.edges) || !baseModel.meta) {
      throw new Error('Expected a base model.json with nodes, edges and metadata.');
    }
    const sameName = path.basename(values.compare) === path.basename(headFile);
    const label = file => sameName ? path.relative(repo, path.resolve(file)) : path.basename(file);
    result = composeComparison({ model: baseModel, analysis: base, label: label(values.compare) },
      { model, analysis, label: label(headFile) });
  } else {
    result = composeUnified({ model, analysis });
  }
  const intent = await loadUnifiedIntent(repo, result);
  let docs;
  if (await verifiesWorkspaceImport(path.resolve(repo), { analysis, importPath: values.analysis })) {
    try {
      const structure = await createDocStructureLoader()(repo);
      docs = { docStructure: attachDocStructure(result, structure, analysis), docStructureNote: structure.note };
    } catch {
      docs = { docStructureNote: 'Document structure could not be read.' };
    }
  }
  await writeFile(out, JSON.stringify({ ...result, intent, ...docs }) + '\n');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
