const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { selectionPayload, turnOverlay, intentLabel, intentFixPrompt, groupIntentClaims } = require('../src/map-state.cjs');

test('selection uses current snapshot nodes and source anchors, with at most 50 unique IDs', () => {
  const graph = { fingerprint: 'current', nodes: [
    { id: 'root', label: 'Root' },
    ...Array.from({ length: 55 }, (_, index) => ({
      id: String(index), label: 'Node ' + index, file: 'src/main.js', line: index + 1, kind: 'function'
    }))
  ] };
  const ids = ['unknown', 'root', 'root', ...graph.nodes.slice(1).map(node => node.id)];
  const payload = selectionPayload(graph, ids);
  assert.equal(payload.fingerprint, 'current');
  assert.equal(payload.nodes.length, 50);
  assert.deepEqual(payload.nodes[0], { id: 'root', label: 'Root', file: undefined, line: undefined });
  assert.deepEqual(payload.nodes[1], { id: '0', label: 'Node 0', file: 'src/main.js', line: 1 });
  assert.equal(payload.nodes.at(-1).id, '48');
  assert.deepEqual(selectionPayload(graph, []).nodes, []);
});

test('turn overlay classifies added, changed and removed nodes with file and component attribution', () => {
  const node = (id, file, parent) => ({ id, label: id, file, parent });
  const added = node('added', 'agent.js', 'nested');
  const changed = node('changed', 'human.js', 'system');
  const removed = node('removed', 'unknown.js', 'system');
  const neither = node('neither', 'other.js');
  const mixed = node('mixed', 'mixed.js');
  const system = { id: 'system', label: 'System', file: 'package.json' };
  const nested = node('nested', undefined, 'system');
  const overlay = turnOverlay({
    index: 3, endedAt: 123, fingerprint: 'end',
    added: [added], changed: [changed, system, nested, neither, mixed], removed: [removed],
    attribution: { 'agent.js': { source: 'agent', ambiguous: true }, 'human.js': { source: 'human' },
      'unknown.js': { source: 'unconfirmed' }, 'mixed.js': { source: 'mixed' } }
  }, { nodes: [added, changed, system, nested, neither, mixed] });
  assert.equal(overlay.index, 3);
  assert.equal(overlay.fingerprint, 'end');
  assert.deepEqual(overlay.nodes.map(({ node: item, change, source, ambiguous }) =>
    [item.id, change, source, ambiguous]), [
    ['added', 'added', 'agent', true],
    ['changed', 'changed', 'human', false],
    ['system', 'changed', 'mixed', true],
    ['nested', 'changed', 'agent', true],
    ['neither', 'changed', 'unconfirmed', false],
    ['mixed', 'changed', 'mixed', false],
    ['removed', 'removed', 'unconfirmed', false]
  ]);
  assert.equal(turnOverlay(undefined, { nodes: [] }), null);
  assert.deepEqual(turnOverlay({ added: [], changed: [], removed: [], attribution: {} }, { nodes: [] }).nodes, []);
});

test('intent groups preserve scope labels, document anchors, moved hints and staleness evidence', () => {
  const forward = { id: 'b', time: 'forward', scope: 'part', doc: 'plan.md', lines: [12, 13] };
  const current = { id: 'a', time: 'current', doc: 'design.md', lines: [6, 7] };
  assert.equal(intentLabel({ value: 'holds', time: 'forward' }, current), 'PLANNED, NOW BUILT (document out of date)');
  assert.equal(intentLabel({ value: 'holds', reason: 'location only; behaviour unchecked' }, forward),
    'PLANNED, ARTIFACT EXISTS (plan itself not verified)');
  assert.equal(intentLabel({ value: 'holds', time: 'current', reason: 'location only' }, forward),
    'HOLDS (location only, behaviour unchecked)');
  for (const value of ['not built', 'contradicted']) {
    assert.equal(intentLabel({ value }, forward), 'OPEN WORK (planned, not built yet)');
    assert.equal(intentLabel({ value }, current), 'MISMATCH (' + value + ')');
  }
  const staleEvidence = { section: { doc: 'design.md', start: 1, end: 8 }, element: { file: 'src/main.js' } };
  const hints = ['Possible move to src/main.js'];
  const groups = groupIntentClaims({ claims: [forward, current], statuses: [
    { claimId: 'b', value: 'holds', anchor: { line: 20 } },
    { claimId: 'a', value: 'contradicted', unanchored: true, anchor: { line: 6 }, stale: true, staleEvidence, hints }
  ] });
  assert.deepEqual(groups.map(group => group.value), ['mismatch', 'outdated']);
  const [unanchored] = groups[0].claims;
  assert.equal(unanchored.line, undefined);
  assert.equal(unanchored.unanchored, true);
  assert.equal(unanchored.stale, true);
  assert.deepEqual(unanchored.staleEvidence, staleEvidence);
  assert.deepEqual(unanchored.hints, hints);
  assert.equal(groups[1].claims[0].line, 20);
});

test('intent groups flag attention once and link actual predicate operands to the map', () => {
  const graph = { nodes: [
    { id: 'component:src', kind: 'component' },
    { id: 'file:src/a.ts', kind: 'file', file: 'src/a.ts' },
    { id: 'typescript:src/a.ts#run', kind: 'function', file: 'src/a.ts' }
  ] };
  const cases = [
    ['mismatch', 'contradicted', { op: 'depends_on', args: ['missing.ts', 'src/'] }, {}, true, 'component:src'],
    ['planned', 'not built', { op: 'exists', args: ['missing.ts'] }, { time: 'forward', stale: true }, false],
    ['built', 'holds', { op: 'defines', args: ['src/a.ts', 'run'] }, { time: 'forward' }, true, 'typescript:src/a.ts#run'],
    ['stale', 'holds', { op: 'exists', args: ['src/a.ts#run'] }, { stale: true }, false, 'typescript:src/a.ts#run'],
    ['stale-mismatch', 'contradicted', { op: 'exists', args: ['missing.ts'] }, { stale: true }, true],
    ['artifact', 'holds', { op: 'exists', args: ['src/a.ts'] }, { time: 'forward', reason: 'location only', stale: true }, true, 'file:src/a.ts'],
    ['partial', 'holds', { op: 'exists', args: ['src/a.ts'] }, { time: 'forward', reason: 'partial: location only' }, false],
    ['literal', 'contradicted', { op: 'contains', args: ['missing.ts', 'src/a.ts'] }, {}, true],
    ['file', 'contradicted', { op: 'defines', args: ['src/a.ts', 'retired'] }, {}, true, 'file:src/a.ts'],
    ['test', 'contradicted', { op: 'tested_by', args: ['missing.ts', 'src/a.ts::test name'] }, {}, true, 'file:src/a.ts'],
    ['stale-unchecked', 'unchecked', undefined, { stale: true }, false],
    ['description', 'unchecked', undefined, { reason: 'not structural' }, false],
    ['pending', 'pending', undefined, {}, false]
  ];
  const groups = groupIntentClaims({ graph,
    claims: cases.map(([id, , predicate]) => ({ id, predicate })),
    statuses: cases.map(([claimId, value, , details]) => ({ claimId, value, ...details }))
  });
  assert.deepEqual(groups.map(group => [group.value, group.claims.map(item => item.id)]), [
    ['mismatch', ['mismatch', 'stale-mismatch', 'literal', 'file', 'test']],
    ['outdated', ['built', 'artifact']],
    ['open-plans', ['planned']],
    ['re-read', ['stale', 'stale-unchecked']],
    ['holds', ['partial']],
    ['unchecked', ['description', 'pending']]
  ]);
  const items = new Map(groups.flatMap(group => group.claims.map(item => [item.id, item])));
  for (const [id, , , , needsAttention, mapNode] of cases) {
    assert.equal(items.get(id).needsAttention, needsAttention, id);
    assert.equal(items.get(id).mapNode, mapNode, id);
  }
});

test('a fix prompt includes all evidence and hints without using an unverified line', () => {
  const claim = { doc: 'docs/design.md', quote: 'The UI lives in this file.', lines: [4, 7],
    predicate: { op: 'defines', args: ['ui.ts', 'render'] } };
  const status = { value: 'contradicted', unanchored: true,
    evidence: ['first observation', 'second observation'], hints: ['first suggestion', 'second suggestion'] };
  assert.equal(intentFixPrompt(claim, status), [
    'The project document docs/design.md says: "The UI lives in this file.".',
    'The architecture check defines(ui.ts, render) returned MISMATCH (contradicted).',
    'Evidence: first observation; second observation',
    'Hints: first suggestion; second suggestion',
    'Decide whether the document or the code is out of date. Make the smaller correct change to one of them, explain which and why, and do not change anything else.'
  ].join('\n'));
});

test('a shorthand resolution preserves partial verification and its prompt eligibility', () => {
  const claim = { time: 'forward', scope: 'part', predicate: { op: 'contains', args: ['ci.yml', 'check'] } };
  const status = { value: 'holds', reason: 'resolved bare name ci.yml -> config/ci.yml; partial: predicate holds' };
  assert.equal(intentLabel(status, claim), 'PLANNED, PARTIALLY VERIFIED');
  assert.equal(intentFixPrompt(claim, status), undefined);
});

const evaluation = path.resolve(__dirname, '../../../Master Thesis/evaluation');
const report = path.join(evaluation, 'scripts/render_report.py');
const pilots = [
  ['codeboarding', 'claims/gold-annotator.json', 'intent-gold-at-a8ac0af.json'],
  ['codeboarding', 'claims/gold-annotator.json', 'intent-claims-gold.json'],
  ['codeboarding', 'claims/extractor-v1.json', 'intent-claims-codex.clean.json'],
  ['codeboarding', 'claims/extractor-v2.json', 'intent-claims-codex-v2.clean.json'],
  ['a3se', 'claims/gold-annotator.json', 'intent-gold-at-a8ac0af.json'],
  ['a3se', 'claims/gold-annotator.json', 'intent-gold-at-7cc5d9e.json'],
  ['a3se', 'claims/extractor-v3.json', 'intent-extractor-v3-at-7cc5d9e.json'],
  ['a3se', 'claims/extractor-v3.json', 'intent-extractor-v3-at-f5338f9.json'],
  ['a3se', 'claims/extractor-v4.json', 'intent-extractor-v4-at-937c75e.json']
];

for (const [pilot, claimsFile, resultFile] of pilots) {
  test('intent labels match the Python report for ' + pilot + ' ' + resultFile,
    { skip: !existsSync(report) && 'requires the adjacent thesis evaluation checkout' }, () => {
      const pilotPath = path.join(evaluation, 'pilots', '2026-11-21-' + pilot);
      const claimsPath = path.join(pilotPath, claimsFile);
      const resultPath = path.join(pilotPath, 'results', resultFile);
      const raw = readFileSync(claimsPath, 'utf8');
      const { claims } = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
      const { statuses } = JSON.parse(readFileSync(resultPath, 'utf8'));
      const markdown = execFileSync('python3', ['-I', report, pilot, claimsPath, resultPath], { encoding: 'utf8' });
      const expected = [...markdown.matchAll(/^- \*\*(.+?)\*\* /gm)].map(match => match[1]);
      const items = new Map(groupIntentClaims({ claims, statuses })
        .flatMap(group => group.claims.map(claim => [claim.id, claim])));
      const valueOrder = ['contradicted', 'not built', 'holds', 'unchecked'];
      // Compare the labels in the standalone report's status order.
      const actual = [...statuses].sort((a, b) => {
        const left = items.get(a.claimId).doc;
        const right = items.get(b.claimId).doc;
        return valueOrder.indexOf(a.value) - valueOrder.indexOf(b.value) ||
          Number(b.time === 'forward') - Number(a.time === 'forward') ||
          (left < right ? -1 : left > right ? 1 : 0);
      }).map(status => items.get(status.claimId).label);
      assert.equal(expected.length, statuses.length);
      assert.deepEqual(actual, expected);
    });
}
