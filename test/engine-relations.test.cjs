'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { collectFacts } = require('../src/engine/facts.cjs');
const { buildRelations, relationLabel } = require('../src/engine/relations.cjs');
const { parseAnalysis } = require('../src/cb-analysis.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'native-engine', 'pyapp');
const P = 'pyapp/';
const leaf = (id, ...names) => ({ id, files: names.map(n => P + n), children: [] });
// Parent "grp" holds two leaves; three more leaves sit at the top.
const clusters = [
  { id: 'grp', files: [P + 'cli.py', P + '__main__.py', P + 'decorators.py'], children: [
    leaf('cli', 'cli.py', '__main__.py'), leaf('deco', 'decorators.py')] },
  leaf('core', 'core.py'), leaf('ctx', 'context.py'), leaf('init', '__init__.py')
];

// Minimal v1 document around the engine output, as Task 7 will write it.
function compose(facts, clusters, out) {
  const files = {};
  for (const [file] of facts.files) files[file] = { methods: {}, content_hash: '', module_hash: '' };
  for (const s of facts.symbols.values()) files[s.file].methods[s.qualifiedName + '@' + s.id] = [s.start, s.end, s.kind, '', s.id];
  const idsOf = leafFiles => [...facts.symbols.values()].filter(s => leafFiles.includes(s.file)).map(s => s.id);
  const comp = c => ({
    component_id: c.id, name: c.id, description: 'd', can_expand: c.children.length > 0,
    key_entities: [{ qualified_name: c.id, reference_file: c.files[0], reference_start_line: 1, reference_end_line: null }],
    components: c.children.map(comp), components_relations: out.scoped.get(c.id) ?? [],
    ...(c.children.length ? {} : { file_methods: idsOf(c.files) })
  });
  return {
    metadata: { format_version: 'v1', file_coverage_summary: {} }, description: '', files,
    components: clusters.map(comp), components_relations: out.rootRelations, edges: out.edges
  };
}

test('relationLabel: top callee with +K more, route, import, never empty or "calls"', () => {
  const c = n => ({ callee: n });
  assert.equal(relationLabel([c('make_context'), c('make_context'), c('make_context'), c('invoke')]), 'make_context +1 more');
  assert.equal(relationLabel([{ callee: 'x', route: 'POST /orders/place' }]), 'POST /orders/place');
  assert.equal(relationLabel([{ importOf: 'pyapp.core' }]), 'imports pyapp.core');
  assert.equal(relationLabel([c('b'), c('a')]), 'a +1 more');
  for (const input of [[], [c('calls')], [c('references')], [{ callee: '' }]]) {
    const label = relationLabel(input);
    assert.ok(label && label !== 'calls' && label !== 'references', label);
  }
});

test('pyapp: edges, root and scoped relations cover every cross-leaf call', async () => {
  const facts = await collectFacts(FIXTURE);
  const out = buildRelations(facts, clusters);
  const leafOf = new Map();
  const walk = (list, lineage) => list.forEach(c => {
    if (c.children.length) walk(c.children, [...lineage, c.id]);
    else c.files.forEach(f => leafOf.set(f, [...lineage, c.id]));
  });
  walk(clusters, []);
  const edgeKey = e => e[0] + '>' + e[1];
  const edgeSet = new Set(out.edges.map(edgeKey));
  const root = new Set(out.rootRelations.map(r => r.src_id + '>' + r.dst_id));
  const cross = facts.calls.filter(c => leafOf.get(facts.symbols.get(c.from).file).at(-1) !== leafOf.get(facts.symbols.get(c.to).file).at(-1));
  assert.ok(cross.length >= 3);
  for (const call of cross) {
    assert.ok(edgeSet.has(call.from + '>' + call.to), 'edge present');
    const a = leafOf.get(facts.symbols.get(call.from).file);
    const b = leafOf.get(facts.symbols.get(call.to).file);
    assert.ok(root.has(a.at(-1) + '>' + b.at(-1)), 'root relation');
  }
  // intra-leaf calls are not edges
  assert.equal(out.edges.length, new Set(cross.map(c => c.from + '>' + c.to)).size);
  // cli -> deco crosses two children of "grp": declared in grp's scope
  assert.deepEqual(out.scoped.get('grp').map(r => [r.src_id, r.dst_id]), [['cli', 'deco']]);
  assert.deepEqual([...out.scoped.keys()], ['grp']);
  const cliCore = out.rootRelations.find(r => r.src_id === 'cli' && r.dst_id === 'core');
  assert.match(cliCore.relation, /^(run|Command)( \+1 more)?$/);
  for (const r of [...out.rootRelations, ...out.scoped.get('grp')]) {
    assert.ok(r.key_edges.length <= 5);
    assert.equal(r.is_static, true);
    for (const k of r.key_edges) assert.ok(edgeSet.has(k[0] + '>' + k[1]));
    assert.ok(r.relation && r.relation !== 'calls');
  }
  const parsed = parseAnalysis(compose(facts, clusters, out));
  assert.equal(parsed.undeclared, 0);
});

test('route handler crossing is labelled with METHOD path', async () => {
  const facts = await collectFacts(FIXTURE);
  const call = facts.calls.find(c => facts.symbols.get(c.to).qualifiedName === 'Command.run');
  facts.routes.push({ method: 'POST', path: '/orders/place', symbol: call.to, file: 'pyapp/core.py', line: 9 });
  facts.calls = [call];
  const out = buildRelations(facts, clusters);
  const rel = out.rootRelations.find(r => r.src_id === 'cli' && r.dst_id === 'core');
  assert.equal(rel.relation, 'POST /orders/place');
});

test('no resolved calls: relations come from imports, no edges invented, empty key_edges parse', async () => {
  const facts = await collectFacts(FIXTURE);
  facts.calls = [];
  const out = buildRelations(facts, clusters);
  assert.deepEqual(out.edges, []);
  const cliCore = out.rootRelations.find(r => r.src_id === 'cli' && r.dst_id === 'core');
  assert.equal(cliCore.relation, 'imports pyapp.core');
  for (const r of [...out.rootRelations, ...out.scoped.get('grp')]) assert.deepEqual(r.key_edges, []);
  assert.deepEqual(out.scoped.get('grp').map(r => r.relation), ['imports pyapp.decorators']);
  const parsed = parseAnalysis(compose(facts, clusters, out));
  assert.equal(parsed.undeclared, 0);
});
