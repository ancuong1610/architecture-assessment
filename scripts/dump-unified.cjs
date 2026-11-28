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
const { prepareUnifiedSide, attachTestFiles, attachUnanalysedFiles, unifiedOverview } = require('../src/unified-evidence.cjs');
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
  const root = path.resolve(repo);
  const verified = await verifiesWorkspaceImport(root, { analysis, importPath: values.analysis });
  const head = await prepareUnifiedSide({ root: verified ? root : undefined, model, analysis, importPath: values.analysis });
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
    const baseVerified = await verifiesWorkspaceImport(root, { analysis: base, importPath: values.compare });
    const before = await prepareUnifiedSide({ root: baseVerified ? root : undefined, model: baseModel, analysis: base,
      importPath: values.compare, label: label(values.compare) });
    result = composeComparison(before, { ...head, label: label(headFile) });
  } else {
    result = composeUnified({ ...head, model: head.runtimeModel ?? model });
  }
  await attachTestFiles(result, head.proof);
  await attachUnanalysedFiles(result, head);
  const intent = await loadUnifiedIntent(repo, result);
  let docs;
  if (verified) {
    try {
      const structure = await createDocStructureLoader()(repo);
      docs = { docStructure: attachDocStructure(result, structure, analysis, head.siteKinds), docStructureNote: structure.note };
    } catch {
      docs = { docStructureNote: 'Document structure could not be read.' };
    }
  }
  const overview = unifiedOverview(result, intent, docs?.docStructure);
  await writeFile(out, JSON.stringify({ ...result, intent, ...docs, overview }) + '\n');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
