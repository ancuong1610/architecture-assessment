'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { localGit } = require('../src/architecture-history.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const { branchComparison, comparisonLines, composeComparison } = require('../src/unified-compare.cjs');
const { visibleGraph } = require('../src/unified-model.cjs');
const { createCompareRepo } = require('./fixtures/git-compare.cjs');
const { analysis: fixture, model, box, runtimeId } = require('./fixtures/unified-map.cjs');

const analysis = parseAnalysis(fixture);
const undetected = { meta: { runtimeDetected: false }, nodes: [], edges: [] };

test('a removed component stays under its base runtime box and changes the parent rollup', () => {
  const next = structuredClone(fixture);
  next.components = next.components.filter(component => component.component_id !== '10');
  const result = composeComparison({ analysis, model }, { analysis: parseAnalysis(next), model });
  const ghost = result.nodes.find(node => node.id === 'cb:deleted:10');
  const parent = result.nodes.find(node => node.id === runtimeId('web'));
  assert.equal(ghost.parent, parent.id);
  assert.ok(parent.children.includes(ghost.id));
  assert.equal(parent.change.status, 'modified');
  assert.ok(parent.change.reasons.some(reason => reason.kind === 'child' && reason.name === ghost.title));
});

test('deleting API routes from a split root keeps its ghost and collapsed calls under the API service', () => {
  const next = structuredClone(fixture);
  const root = next.components.find(component => component.component_id === '2');
  root.components = root.components.filter(component => component.component_id !== '2.2');
  root.components_relations = [];
  next.components_relations = next.components_relations.filter(relation =>
    relation.src_id !== '2.2' && relation.dst_id !== '2.2');
  next.edges = next.edges.filter(([from, to]) => from !== 'route' && to !== 'route');
  delete next.files['api/routes.js'];
  const result = composeComparison({ analysis, model }, { analysis: parseAnalysis(next), model });
  const ghost = result.nodes.find(node => node.id === 'cb:deleted:2.2');
  const api = result.nodes.find(node => node.id === runtimeId('api'));
  assert.equal(ghost.parent, api.id);
  assert.ok(api.children.includes(ghost.id));
  assert.equal(api.change.status, 'modified');
  const { edges } = visibleGraph(result, { mode: 'changes' });
  assert.ok(edges.some(edge => edge.kind === 'calls' && edge.from === runtimeId('web') &&
    edge.to === api.id && edge.change.status === 'deleted'));
});

test('a rename projected onto a runtime box retains both component labels without affecting status', () => {
  const previous = structuredClone(fixture);
  previous.components = previous.components.filter(component => component.component_id !== '10');
  const next = structuredClone(previous);
  next.components.find(component => component.component_id === '2').components
    .find(component => component.component_id === '2.1').name = 'Request handlers';
  const result = composeComparison({ analysis: parseAnalysis(previous), model }, { analysis: parseAnalysis(next), model });
  const web = result.nodes.find(node => node.id === runtimeId('web'));
  assert.equal(web.title, 'Web app');
  assert.equal(web.change.status, 'unchanged');
  assert.deepEqual(web.change.renames, [{ base: 'Web handlers', head: 'Request handlers' }]);
});

test('unavailable runtime and a built model with no runtime are separate comparison states', () => {
  const absent = composeComparison({ analysis }, { analysis, model });
  assert.deepEqual(absent.runtimeComparison, { base: 'unavailable', head: 'detected' });
  assert.equal(absent.nodes.find(node => node.id === runtimeId('api')).change.status, 'runtime-unavailable');
  assert.equal(absent.flows[0].change.status, 'runtime-unavailable');
  const visible = visibleGraph(absent, { mode: 'changes' }).edges.find(edge => edge.kind === 'http');
  assert.deepEqual(visible.presence, { base: null, head: true });
  assert.equal(visible.change.status, 'runtime-unavailable');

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
  const state = { expanded: [runtimeId('web'), 'cb:2.1'], mode: 'changes' };
  const changed = visibleGraph(composeComparison({ analysis, model: before }, { analysis, model: after }, lines), state)
    .edges.filter(edge => edge.kind === 'http');
  assert.deepEqual(changed.map(edge => [edge.from, edge.change.status]), [['cb:2.1.10', 'modified']]);
});

test('a runtime destination reroute on an edited line deletes and adds anchored flows', () => {
  const edge = { ...model.edges[0], evidence: [{ file: 'web/handlers.js', line: 5, side: 'from' }] };
  const nodes = [...model.nodes, box('new-api', 'service', 'New API service')];
  const before = { analysis, model: { ...model, nodes, edges: [edge] } };
  const after = { analysis, model: { ...model, nodes, edges: [{ ...edge, to: runtimeId('new-api') }] } };
  const lines = new Map([['web/handlers.js', { before: [[5, 5]], after: [[5, 5]] }]]);
  const comparison = composeComparison(before, after, lines);
  const check = (flow, status, side) => {
    assert.equal(flow.change.status, status);
    for (const change of [flow.change, ...flow.projections.map(projection => projection.change)]) {
      assert.equal(change.status, status);
      assert.deepEqual(change.reasons.map(reason => [reason.file, reason.line, reason.side]), [['web/handlers.js', 5, side]]);
    }
  };
  check(comparison.flows.find(flow => flow.to === runtimeId('api')), 'deleted', 'base');
  check(comparison.flows.find(flow => flow.to === runtimeId('new-api')), 'added', 'head');
});

test('Changes keeps a collapsed runtime edge modified when one caller survives', () => {
  const edge = model.edges[0];
  const both = { analysis, model: { ...model, edges: [edge] } };
  const one = { analysis, model: { ...model, edges: [{ ...edge, evidence: [edge.evidence[0]] }] } };
  for (const [base, head, before, after, status] of [
    [one, both, [], [[35, 35]], 'added'], [both, one, [[35, 35]], [], 'deleted']
  ]) {
    const comparison = composeComparison(base, head, new Map([['web/handlers.js', { before, after }]]));
    const [collapsed] = visibleGraph(comparison, { mode: 'changes' }).edges.filter(edge => edge.kind === 'http');
    assert.equal(collapsed.change.status, 'modified');
    assert.deepEqual(collapsed.presence, { base: true, head: true });
    const expanded = visibleGraph(comparison, { mode: 'changes', expanded: [runtimeId('web'), 'cb:2.1'] });
    assert.deepEqual(expanded.edges.filter(edge => edge.kind === 'http')
      .map(edge => [edge.from, edge.change.status]), [['cb:2.1', status]]);
  }
});

test('Changes keeps a collapsed static edge modified when one call member survives', () => {
  const before = structuredClone(fixture);
  before.components_relations = before.components_relations.filter(relation => relation.relation !== 'documents endpoint');
  const after = structuredClone(fixture);
  after.edges.push(['outer', 'route', [[14, 2]]]);
  const one = { model, analysis: parseAnalysis(before) };
  const both = { model, analysis: parseAnalysis(after) };
  for (const [base, head, status] of [[one, both, 'added'], [both, one, 'deleted']]) {
    const comparison = composeComparison(base, head);
    const matches = (edge, from) => edge.from === from && edge.to === runtimeId('api') && edge.kind === 'calls';
    const collapsed = visibleGraph(comparison, { mode: 'changes' }).edges.find(edge => matches(edge, runtimeId('web')));
    assert.deepEqual([collapsed.change.status, collapsed.presence], ['modified', { base: true, head: true }]);
    const expanded = visibleGraph(comparison, { mode: 'changes', expanded: [runtimeId('web'), 'cb:2.1'] });
    assert.equal(expanded.edges.find(edge => matches(edge, 'cb:2.1.2')).change.status, status);
  }
});

test('a changed paired target line marks only the projection belonging to its caller', () => {
  const original = model.edges[0];
  const callers = [7, 35].map(line => ({ file: 'web/handlers.js', line, side: 'from' }));
  const at = line => ({ analysis, model: { ...model, edges: [{ ...original, evidence: [
    ...callers, { file: 'api/routes.js', line, side: 'to' }
  ] }] } });
  const lines = new Map([['api/routes.js', { before: [[8, 9]], after: [[8, 9]] }]]);
  const comparison = composeComparison(at(8), at(9), lines);
  const state = { expanded: [runtimeId('web'), 'cb:2.1', runtimeId('api')], mode: 'changes' };
  const changed = visibleGraph(comparison, state).edges.filter(edge => edge.kind === 'http');
  assert.deepEqual(changed.map(edge => [edge.from, edge.to, edge.change.status]), [['cb:2.1.10', 'cb:2.2', 'modified']]);
  assert.deepEqual(changed[0].change.reasons.map(reason => [reason.file, reason.line, reason.side]),
    [['api/routes.js', 9, 'head'], ['api/routes.js', 8, 'base']]);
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
    JSON.stringify({ version: 3, model: undetected, facts: { runtime: [], tests: [] } }));
  const messages = [];
  const compare = () => branchComparison(root, { base: commits.main, head: commits.main }, {
    onProgress: message => messages.push(message),
    runEngine: async (root, { outputDir, onProgress }) => {
      onProgress('Scanning ' + root);
      await fs.writeFile(path.join(outputDir, 'health.json'), JSON.stringify({ version: 1, score: 100, boxes: {}, files: {} }));
      await fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(fixture));
    }
  });
  const built = await compare();
  assert.deepEqual(messages, ['Analyzing the merge base…', 'Scanning <staging>']);
  assert.equal(built.base.model?.meta.runtimeDetected, false);
  assert.equal(built.base.runtimeState, 'not-detected');
  await fs.rm(cache, { recursive: true });
  await fs.writeFile(cache, 'invalid commit model cache');
  const failed = await compare();
  assert.equal(failed.base.model, null);
  assert.equal(failed.base.runtimeState, 'unavailable');
});

test('safeModeLoss counts normal-map arrows that safe-mode analysis of the same tree misses', () => {
  const data = structuredClone(fixture);
  const hash = { ...data.metadata, source_tree_hash: 'same-tree' };
  data.metadata = hash;
  const safe = structuredClone(data);
  safe.components_relations.find(row => row.relation === 'runs tool').is_static = false;
  safe.edges.find(row => row[1] === 'run')[2] = [];
  const base = { commit: 'abc', analysis: parseAnalysis(safe), model };
  const lost = composeComparison(base, { ...base }, undefined, { normal: { analysis: parseAnalysis(data) } });
  assert.ok(lost.comparison.safeModeLoss.arrows >= 1);
  assert.ok(lost.comparison.safeModeLoss.examples.length <= 3);
  assert.ok(lost.comparison.safeModeLoss.examples.some(example => example.includes('→')));
  const other = structuredClone(data);
  other.metadata = { ...hash, source_tree_hash: 'another-tree' };
  assert.equal(composeComparison(base, { ...base }, undefined, { normal: { analysis: parseAnalysis(other) } })
    .comparison.safeModeLoss, null);
  assert.equal(composeComparison(base, { ...base }).comparison.safeModeLoss, null);
  assert.equal(composeComparison({ ...base, commit: undefined }, { ...base }, undefined,
    { normal: { analysis: parseAnalysis(data) } }).comparison.safeModeLoss, null);
});

test('branchComparison carries each side\'s health report and a missing one becomes null without failing the compare', async t => {
  const { root, commits } = await createCompareRepo(t);
  const report = score => ({ version: 1, score, counts: {}, boxes: {}, files: {}, cycles: [], skipped: [], commit: null, generatedAt: 'now' });
  const run = withHealth => async (_, { outputDir }) => {
    await fs.writeFile(path.join(outputDir, 'analysis.json'), JSON.stringify(fixture));
    if (withHealth) await fs.writeFile(path.join(outputDir, 'health.json'), JSON.stringify(report(77)));
  };
  const both = await branchComparison(root, { base: commits.main, head: commits.a }, { runEngine: run(true) });
  assert.equal(both.base.health.score, 77);
  assert.equal(both.head.health.score, 77);
  await fs.rm(path.join(root, '.architecture-assessment'), { recursive: true });
  const none = await branchComparison(root, { base: commits.main, head: commits.a }, { runEngine: run(false) });
  assert.equal(none.base.health, null);
  assert.equal(none.head.health, null);
  assert.ok(none.base.analysis, 'the comparison itself still works');
});
