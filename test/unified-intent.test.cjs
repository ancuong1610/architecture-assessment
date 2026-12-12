'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { attributeClaims, documentKind, projectIntent } = require('../src/unified-intent.cjs');
const { documentCounts } = require('../media/unified-view.js');

const box = (id, files, parent = null) => ({ id, files, parent });
const claim = (id, path, extra = {}) => ({ id, doc: 'docs/requirements/backend.md',
  quote: `The document describes ${id}.`, kind: 'structural', time: 'forward', lines: [9, 10],
  ...(path && { predicate: { op: 'exists', args: [path] } }), ...extra });
const status = (claimId, extra = {}) => ({ claimId, value: 'holds', reason: null, ...extra });
const intent = (claims, statuses) => ({ available: true, claims, statuses });

test('attributes resolved file operands and keeps current anchors, status and stale metadata', () => {
  const map = { nodes: [box('cb:api', ['backend/api.js']), box('cb:other', ['api.js'])] };
  const doc = claim('api', 'api.js', { quote: 'a'.repeat(230) });
  const checked = status('api', { resolvedArgs: ['backend/api.js'], lines: [12, 13],
    value: 'contradicted', reason: 'Checked source differs', stale: true });
  const attributed = attributeClaims(map, intent([doc], [checked]));
  assert.deepEqual([...attributed.keys()], ['cb:api']);
  assert.deepEqual(attributed.get('cb:api'), [{ claimId: 'api', doc: doc.doc, quote: 'a'.repeat(199) + '…',
    docKind: 'requirement', kind: 'structural', time: 'forward', status: 'contradicted', reason: 'Checked source differs',
    stale: true, lines: [12, 13], linkedBy: 'operand', attribution: ['file'] }]);
});

test('attributes a folder to its deepest covering box and attributes separate evidence to its owner', () => {
  const map = { nodes: [box('service', ['backend/api/index.js', 'backend/api/routes/book.js', 'backend/api2/index.js']),
    box('cb:api', [], 'service'), box('cb:index', ['backend/api/index.js'], 'cb:api'),
    box('cb:route', ['backend/api/routes/book.js'], 'cb:api'), box('cb:other', ['backend/api2/index.js'], 'service')] };
  const checked = status('folder', { evidence: ['backend/api/index.js:61'] });
  const attributed = attributeClaims(map, intent([claim('folder', 'backend/api/')], [checked]));
  assert.deepEqual([...attributed].map(([id, [entry]]) => [id, entry.attribution]),
    [['cb:index', ['evidence line']], ['cb:api', ['folder']]]);
  const split = { nodes: map.nodes.slice(2).map(node => ({ ...node, parent: null })) };
  assert.deepEqual([...attributeClaims(split, intent([claim('folder', 'backend/api/')], [status('folder')]))], []);
});

test('attributes a folder shared by sibling file owners to their common ancestor', () => {
  const file = 'api/routes.js';
  const shared = [box('cb:a', [file], 'cb:api'), box('cb:b', [file], 'cb:api')];
  const map = { nodes: [box('service', [file]), box('cb:api', [], 'service'), ...shared] };
  const checks = intent([claim('folder', 'api/')], [status('folder')]);
  assert.deepEqual(Object.keys(projectIntent(map, checks).byBox), ['cb:api']);
  const disjoint = { nodes: shared.map(node => ({ ...node, parent: null })) };
  const projected = projectIntent(disjoint, checks);
  assert.deepEqual(projected.byBox, {});
  assert.deepEqual(projected.unlinked.map(entry => entry.claimId), ['folder']);
});

test('groups file and folder checks of the same resolved quote and keeps their differing verdicts', () => {
  const map = { nodes: [box('cb:api', ['api/routes.js'])] };
  const quote = 'The backend exposes a data endpoint.';
  const claims = [claim('folder', 'api/', { quote }), claim('file', 'api/routes.js', { quote })];
  const checks = [status('folder', { lines: [12, 12] }),
    status('file', { lines: [12, 12], value: 'contradicted', reason: 'File check differs' })];
  const projection = projectIntent(map, intent(claims, checks));
  const entries = projection.byBox['cb:api'];
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].attribution, ['folder', 'file']);
  assert.deepEqual(entries[0].verdicts, [
    { predicate: { op: 'exists', args: ['api/'] }, status: 'holds', reason: null },
    { predicate: { op: 'exists', args: ['api/routes.js'] }, status: 'contradicted', reason: 'File check differs' }
  ]);
  assert.deepEqual(documentCounts(projection), { 'cb:api': { total: 1, contradicted: 1 } });

  const agreeing = projectIntent(map, intent(claims, [checks[0], status('file', { lines: [12, 12] })]));
  assert.equal(agreeing.byBox['cb:api'].length, 1);
  assert.deepEqual(agreeing.byBox['cb:api'][0].attribution, ['folder', 'file']);
  assert.equal(agreeing.byBox['cb:api'][0].verdicts, undefined);
});

test('counts location-only holds separately without rewriting the checker verdict', () => {
  const map = { nodes: [box('cb:api', ['api/routes.js'])] };
  const quote = 'The backend exposes a data endpoint.';
  const claims = [claim('a', 'api/', { quote }), claim('b', 'api/routes.js', { quote }), claim('c', 'api/other.js')];
  const checks = [status('a', { reason: 'location only; behaviour unchecked' }), status('b'), status('c', { locationOnly: true })];
  const { totals, byBox, unlinked } = projectIntent(map, intent(claims, checks));
  assert.equal(totals.holds, 1);
  assert.equal(totals['Path exists'], 2);
  assert.deepEqual(byBox['cb:api'][0].verdicts.map(v => [v.status, v.locationOnly]), [['holds', true], ['holds', undefined]]);
  assert.equal(unlinked[0].locationOnly, true);
  assert.ok(checks.every(check => check.value === 'holds'));
});

test('keeps identical wording separate at distinct resolved locations in one document', () => {
  const map = { nodes: [box('cb:api', ['api/routes.js'])] };
  const quote = 'The backend exposes a data endpoint.';
  const claims = [claim('first', 'api/', { quote }), claim('second', 'api/routes.js', { quote })];
  const checks = [status('first', { lines: [12, 12] }), status('second', { lines: [18, 18] })];
  const projection = projectIntent(map, intent(claims, checks));
  assert.deepEqual(projection.byBox['cb:api'].map(entry => entry.lines), [[12, 12], [18, 18]]);
  assert.deepEqual(documentCounts(projection), { 'cb:api': { total: 2, contradicted: 0 } });
});

test('attributes evidence files and ignores non-path predicate arguments, ambiguous operands and ghost boxes', () => {
  const map = { nodes: [box('cb:api', ['backend/api.js']), box('cb:db', ['backend/db.js']),
    box('cb:other', ['wrong-name']), { ...box('cb:ghost', ['old.js']), revisionSide: 'base' }] };
  const claims = [claim('evidence', 'missing.js'), claim('function-name', null, {
    predicate: { op: 'defines', args: ['missing.js', 'wrong-name'] }
  }), claim('ambiguous', 'backend/db.js'), claim('ghost', 'old.js')];
  const checks = [status('evidence', { evidence: ['backend/api.js:8 -> backend/db.js'] }), status('function-name'),
    status('ambiguous', { value: 'unchecked', reason: 'ambiguous bare name' }), status('ghost')];
  const projection = projectIntent(map, intent(claims, checks));
  assert.deepEqual(Object.entries(projection.byBox).map(([id, [entry]]) => [id, entry.claimId, entry.linkedBy]),
    [['cb:api', 'evidence', 'evidence'], ['cb:db', 'evidence', 'evidence']]);
  assert.deepEqual(projection.unlinked.map(entry => entry.claimId), ['function-name', 'ambiguous', 'ghost']);
  assert.equal(projection.linkedCount, 1);
  assert.equal(projection.unlinkedCount, 3);
  assert.equal(projection.totals.holds, 3);
  assert.equal(projection.totals.unchecked, 1);
});

test('prioritizes deepest boxes and caps each claim at five links', () => {
  const file = 'backend/api.js';
  const map = { nodes: [box('cb:root', [file]), box('cb:mid', [file], 'cb:root'),
    ...Array.from({ length: 6 }, (_, i) => box('cb:' + i, [file], 'cb:mid'))] };
  assert.deepEqual([...attributeClaims(map, intent([claim('a', file)], [status('a')])).keys()],
    ['cb:0', 'cb:1', 'cb:2', 'cb:3', 'cb:4']);
});

test('resolves exact symbols and cited lines in a file assigned to several components', () => {
  const file = 'backend/api.py';
  const nested = { id: 'nested', file, qualifiedName: 'backend.api.Api.run', start: 8, end: 12 };
  const container = { id: 'container', file, qualifiedName: 'backend.api.Api', start: 2, end: 20 };
  const other = { id: 'other', file, qualifiedName: 'backend.api.Other.run', start: 30, end: 40 };
  const analysis = { files: new Map([[file, { methods: ['nested', 'container', 'other'] }]]),
    methods: new Map([nested, container, other].map(method => [method.id, method])), ownerOfMethod: id => id };
  const map = { nodes: [box('service', [file]), ...['nested', 'container', 'other'].map(id => box('cb:' + id, [file], 'service'))] };
  Object.defineProperty(map, 'intentAnalysis', { value: analysis });
  const claims = [claim('symbol', file + '#Api.run'), claim('ambiguous', file + '#run'),
    claim('defines', file, { predicate: { op: 'defines', args: [file, 'Api'] } }),
    claim('test', null, { predicate: { op: 'tested_by', args: ['nonexistent.py', file + '::Other::run'] } }),
    claim('cited', 'nonexistent.py'), claim('module-line', 'nonexistent.py')];
  const statuses = claims.map(({ id }) => status(id, id === 'cited' ? { evidence: [file + ':10: matched', file + ':34'] } :
    id === 'module-line' ? { evidence: [file + ':1'] } : {}));
  const result = projectIntent(map, intent(claims, statuses));
  assert.deepEqual(Object.fromEntries(Object.entries(result.byBox).map(([id, entries]) =>
    [id, entries.map(entry => [entry.claimId, entry.attribution])])), {
    'cb:nested': [['symbol', ['symbol']], ['cited', ['evidence line']]],
    'cb:container': [['defines', ['symbol']]],
    'cb:other': [['test', ['symbol']], ['cited', ['evidence line']]],
    service: [['module-line', ['evidence line']]]
  });
  assert.deepEqual(result.unlinked.map(entry => entry.claimId), ['ambiguous']);

  const flattened = { nodes: [{ ...box('service', [file]), methods: ['nested'] }] };
  assert.deepEqual([...attributeClaims(flattened, intent([claims[0]], [statuses[0]]), analysis).keys()], ['service']);
});

test('retains the actual evidence owner before applying the five-box cap', () => {
  const file = 'backend/api.js';
  const evidence = 'backend/importer.js';
  const map = { nodes: [box('cb:root', [file, evidence]), box('cb:evidence', [evidence], 'cb:root'),
    box('cb:mid', [file], 'cb:root'), ...Array.from({ length: 6 }, (_, i) => box('cb:' + i, [file], 'cb:mid'))] };
  const result = attributeClaims(map, intent([claim('a', file)], [status('a', { evidence: [evidence + ':14'] })]));
  assert.deepEqual([...result.keys()], ['cb:evidence', 'cb:0', 'cb:1', 'cb:2', 'cb:3']);
  assert.deepEqual(result.get('cb:evidence')[0].attribution, ['evidence line']);
});

test('keeps linked claims visible and marks missing document anchors', () => {
  const map = { nodes: [box('api', ['api.js'])] };
  const claims = [claim('moved', 'api.js'), claim('no-doc', 'api.js', { doc: undefined }),
    claim('no-line', 'api.js', { lines: undefined })];
  const statuses = [status('moved', { anchor: null, value: 'contradicted' }), status('no-doc'), status('no-line')];
  const result = projectIntent(map, intent(claims, statuses));
  assert.deepEqual(result.byBox.api.map(({ claimId, unanchored }) => [claimId, unanchored]),
    [['moved', true], ['no-doc', true], ['no-line', true]]);
});

test('lists only the first 20 unlinked claims and counts all claims by status', () => {
  const claims = Array.from({ length: 24 }, (_, i) => claim('c' + i, null, { kind: 'descriptive', elements: ['api'] }));
  const statuses = claims.map(({ id }) => status(id, { value: 'unchecked', unanchored: true }));
  const projection = projectIntent({ nodes: [box('cb:api', ['api.js'])] }, intent(claims, statuses));
  assert.deepEqual(projection.byBox, {});
  assert.equal(projection.totals.unchecked, 24);
  assert.equal(projection.unlinkedCount, 24);
  assert.deepEqual(projection.unlinked.map(entry => entry.claimId), claims.slice(0, 20).map(item => item.id));
  assert.equal(projectIntent({ nodes: [] }, { available: false }), undefined);
});

test('classifies documentation using path segments and filenames', () => {
  for (const [doc, kind] of Object.entries({
    'decisions/db.md': 'decision', 'docs/adr/runtime.md': 'decision', 'docs/ADR-001.md': 'decision', 'DR-002.md': 'decision',
    'docs/requirements/usability.md': 'requirement', 'AGENTS.md': 'agent-rules', 'api/CLAUDE.md': 'agent-rules',
    '.cursorrules': 'agent-rules', 'plans/week-1.md': 'plan/spec', 'docs/specs/cache.md': 'plan/spec',
    'docs/spec-v1.md': 'plan/spec', 'plan.md': 'plan/spec', 'docs/requirements.md': 'other', 'README.md': 'other'
  })) assert.equal(documentKind(doc), kind, doc);
});

test('uses current operand resolution for pending claims and parses line-scoped coverage evidence', () => {
  const map = { nodes: [box('cb:api', ['src/api.js']), box('cb:test', ['tests/api.js'])] };
  const claims = [claim('pending', 'api.js'), claim('coverage', 'src/'), claim('literal', null, {
    predicate: { op: 'defines', args: ['src/api.js#not-a-filename', 'fn'] }
  })];
  const statuses = [status('pending', { value: 'pending', reason: 'source document changed in this turn',
    resolvedArgs: ['tests/api.js'], operandReason: 'resolved bare name' }),
    status('coverage', { value: 'unchecked', reason: 'incomplete evidence',
      evidence: ['tests/api.js:12: imports package not captured'] }),
    status('literal', { value: 'unchecked', reason: 'no predicate' })];
  const projected = projectIntent(map, intent(claims, statuses));
  assert.deepEqual(projected.byBox['cb:test'].map(entry => [entry.claimId, entry.status, entry.linkedBy]),
    [['pending', 'pending', 'operand'], ['coverage', 'unchecked', 'evidence']]);
  assert.deepEqual(projected.byBox['cb:api'].map(entry => entry.claimId), ['coverage']);
  assert.deepEqual(projected.unlinked.map(entry => entry.claimId), ['literal']);
});

test('carries the known code locations of a verdict as evidence, and nothing it cannot place', () => {
  const map = { nodes: [box('cb:api', ['backend/api.js']), box('cb:db', ['backend/db.js'])] };
  const checks = [status('evidence', { value: 'contradicted', reason: 'Calls differ',
    evidence: ['backend/api.js:8 -> backend/db.js', 'nowhere.js:3', 'checked: backend/db.js:4'] }), status('plain')];
  const projection = projectIntent(map, intent([claim('evidence', 'missing.js'), claim('plain', 'backend/api.js')], checks));
  assert.deepEqual(projection.byBox['cb:api'].find(entry => entry.claimId === 'evidence').evidence,
    [{ file: 'backend/api.js', line: 8 }, { file: 'backend/db.js' }, { file: 'backend/db.js', line: 4 }]);
  assert.equal('evidence' in projection.byBox['cb:api'].find(entry => entry.claimId === 'plain'), false);
});
