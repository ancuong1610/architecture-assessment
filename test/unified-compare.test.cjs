'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { localGit } = require('../src/architecture-history.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { branchComparison, comparisonLines, composeComparison } = require('../src/unified-compare.cjs');
const { createCompareRepo } = require('./fixtures/git-compare.cjs');
const { analysis: fixture, model, runtimeId } = require('./fixtures/unified-map.cjs');

const analysis = parseAnalysis(fixture);
const undetected = { meta: { runtimeDetected: false }, nodes: [], edges: [] };

test('unavailable runtime and a built model with no runtime are separate comparison states', () => {
  const absent = composeComparison({ analysis }, { analysis, model });
  assert.deepEqual(absent.runtimeComparison, { base: 'unavailable', head: 'detected' });
  assert.equal(absent.nodes.find(node => node.id === runtimeId('api')).change.status, 'runtime-unavailable');
  assert.equal(absent.flows[0].change.status, 'runtime-unavailable');

  const built = composeComparison({ analysis, model: undetected }, { analysis, model });
  assert.deepEqual(built.runtimeComparison, { base: 'not-detected', head: 'detected' });
  assert.equal(built.nodes.find(node => node.id === runtimeId('api')).change.status, 'added');
});

test('runtime box additions and deletions use the fact and path from their own side', () => {
  const withRoute = { ...model, nodes: model.nodes.map(node => node.id === runtimeId('api') ?
    { ...node, runtimeEvidence: ['api/routes.js'] } : node),
  facts: { runtime: [{ kind: 'route', unit: 'api', file: 'api/routes.js', line: 8 }] } };
  for (const [base, head, side] of [[undetected, withRoute, 'head'], [withRoute, undetected, 'base']]) {
    const result = composeComparison({ analysis, model: base }, { analysis, model: head });
    const [reason] = result.nodes.find(node => node.id === runtimeId('api')).change.reasons;
    assert.deepEqual([reason.file, reason.line, reason.side], ['api/routes.js', 8, side]);
    const [fallback] = result.nodes.find(node => node.id === runtimeId('store')).change.reasons;
    assert.equal(fallback.file, undefined);
    assert.equal(fallback.detail, 'Difference between detected models');
  }
});

test('runtime evidence shifted by Git inserts stays unchanged at the member and projection', () => {
  const edge = model.edges[0];
  const before = { ...model, edges: [edge] };
  const shifted = { ...model, edges: [{ ...edge, evidence: edge.evidence.map(site => ({ ...site, line: site.line + 2 })) }] };
  const copy = structuredClone(fixture);
  for (const method of Object.values(copy.files['web/handlers.js'].methods)) {
    method[0] += 2;
    method[1] += 2;
  }
  const lines = new Map([['web/handlers.js', { before: [], after: [[1, 2]] }]]);
  const { flows } = composeComparison({ analysis, model: before }, { analysis: parseAnalysis(copy), model: shifted }, lines);
  assert.equal(flows[0].change.status, 'unchanged');
  assert.ok(flows[0].projections.every(projection => projection.change?.status === 'unchanged'));
});

test('a runtime evidence edit only marks the projection containing its changed line', () => {
  const edge = model.edges[0];
  const before = { ...model, edges: [edge] };
  const after = { ...model, edges: [{ ...edge, evidence: [{ ...edge.evidence[0], line: 6 }, edge.evidence[1]] }] };
  const lines = new Map([['web/handlers.js', { before: [[5, 6]], after: [[5, 6]] }]]);
  const { flows } = composeComparison({ analysis, model: before }, { analysis, model: after }, lines);
  assert.equal(flows[0].change.status, 'modified');
  assert.deepEqual(flows[0].projections.map(projection => projection.change.status).sort(), ['modified', 'unchanged']);
});

test('Git comparison carries a rename and translates unaffected lines in a renamed file', async t => {
  const { root } = await createCompareRepo(t);
  const file = 'compare-rename.js';
  const renamed = 'compare-renamed.js';
  const contents = Array.from({ length: 20 }, (_, i) => 'const item' + i + ' = ' + i + ';').join('\n') + '\n';
  await fs.writeFile(path.join(root, file), contents);
  await localGit(root, ['add', '--', file]);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'add source for rename']);
  const base = (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  await fs.rename(path.join(root, file), path.join(root, renamed));
  await fs.writeFile(path.join(root, renamed), '\n\n' + contents);
  await localGit(root, ['add', '-A']);
  await localGit(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'rename source with an insertion']);
  const head = (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  const lines = await comparisonLines(root, base, head);
  assert.deepEqual(lines.changedFiles, [{ status: 'R', from: file, path: renamed }]);
  assert.deepEqual(lines.get(renamed), { before: [], after: [[1, 2]] });
});

test('branch comparison keeps no-runtime and failed commit builds independent of the workspace model', async t => {
  const { root, commits } = await createCompareRepo(t);
  const state = path.join(root, '.architecture-assessment');
  const cache = path.join(state, 'git');
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(path.join(state, 'model.json'), JSON.stringify(model));
  await fs.writeFile(path.join(cache, commits.main + '.json'),
    JSON.stringify({ version: 1, model: undetected, facts: { runtime: [], tests: [] } }));
  const compare = () => branchComparison(root, { base: commits.main, head: commits.main }, {
    runEngine: async (_, { outputDir }) => fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(fixture))
  });
  const built = await compare();
  assert.equal(built.base.model?.meta.runtimeDetected, false);
  assert.equal(built.base.runtimeState, 'not-detected');
  await fs.rm(cache, { recursive: true });
  await fs.writeFile(cache, 'invalid commit model cache');
  const failed = await compare();
  assert.equal(failed.base.model, null);
  assert.equal(failed.base.runtimeState, 'unavailable');
});
