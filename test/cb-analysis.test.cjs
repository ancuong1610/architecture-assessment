'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseAnalysis, readAnalysis } = require('../src/cb-analysis.cjs');
const { analysis } = require('./fixtures/unified-map.cjs');

test('indexes v1 methods, components, entities and coverage', () => {
  const parsed = parseAnalysis(JSON.stringify(analysis));
  assert.equal(parsed.metadata.repo_name, 'example');
  assert.equal(parsed.coverage.analyzed, 7);
  assert.deepEqual(parsed.roots, ['2', '10', '11']);
  assert.deepEqual(parsed.components.get('2').files, ['api/routes.js', 'web/handlers.js']);
  assert.deepEqual(parsed.components.get('2').methods, ['inner', 'outer', 'route']);
  const handlers = parsed.components.get('2.1');
  assert.equal(handlers.parent, '2');
  assert.equal(handlers.depth, 1);
  assert.equal(handlers.canExpand, true);
  assert.deepEqual(handlers.children, ['2.1.2', '2.1.10']);
  assert.deepEqual(parsed.components.get('2.1.2').keyEntities, [
    { qualifiedName: 'outer', file: 'web/handlers.js', line: 1, endLine: 20 },
    { qualifiedName: 'unlocated', file: null, line: null, endLine: null }
  ]);
  assert.deepEqual(parsed.methods.get('inner'), {
    id: 'inner', qualifiedName: 'inner', file: 'web/handlers.js', start: 4, end: 12, type: 'FUNCTION', hash: 'method-hash'
  });
});

test('files method edges in root leaf relations and at the first divergent scope', () => {
  const parsed = parseAnalysis(analysis);
  const find = label => parsed.relations.find(relation => relation.label === label);
  const nested = find('calls API');
  const root = find('dispatches');
  assert.equal(nested.scope, '2');
  assert.equal(root.scope, null);
  assert.equal(nested.edges[0], root.edges[0]);
  assert.equal(root.edges[0].label, 'Calls the endpoint');
  assert.deepEqual(root.edges[0].sites, [{ file: 'web/handlers.js', line: 7, column: 2 }]);
  assert.deepEqual(nested.keyEdges[0].to, {
    id: 'route', qualifiedName: 'route', file: 'api/routes.js', line: 8, endLine: 15
  });
  assert.equal(nested.keyEdges[0].label, 'Nested rationale');
  assert.equal(root.keyEdges[0].label, 'Root rationale');
  assert.deepEqual(find('invokes tooling').edges, []);
  assert.equal(find('runs tool').edges[0].from.id, 'inner');
  assert.deepEqual(find('documents endpoint').edges, []);
  assert.equal(parsed.undeclared, 1);
});

test('uses the innermost method owner and preserves all file owners when no span matches', () => {
  const parsed = parseAnalysis(analysis);
  assert.equal(parsed.ownerOfMethod('inner'), '2.1.10');
  assert.equal(parsed.ownerOfMethod('missing'), undefined);
  assert.deepEqual(parsed.ownerOfLine('web/handlers.js', 5), ['2.1.10']);
  assert.deepEqual(parsed.ownerOfLine('web/handlers.js', 2), ['2.1.2']);
  assert.deepEqual(parsed.ownerOfLine('web/handlers.js', 35), ['2.1.2', '2.1.10']);
  assert.deepEqual(parsed.ownersOfFile('web/handlers.js'), ['2.1.2', '2.1.10']);
  assert.deepEqual(parsed.ownersOfFile('missing.js'), []);
});

test('names the version or missing field in validation errors', () => {
  assert.throws(() => parseAnalysis({ ...analysis, metadata: { ...analysis.metadata, format_version: 'v2' } }),
    /metadata\.format_version/);
  assert.throws(() => parseAnalysis({ ...analysis, files: undefined }), /files must be an object/);
  assert.throws(() => parseAnalysis({ ...analysis, edges: [['missing', 'route', []]] }), /edges\[0\]\[0\]/);
});

test('reads v1 JSON from disk', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-analysis-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'analysis.json');
  await fs.writeFile(file, JSON.stringify(analysis));
  assert.deepEqual((await readAnalysis(file)).roots, ['2', '10', '11']);
});

test('rejects symlink and oversized analysis files before reading JSON', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-analysis-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'analysis.json');
  await fs.writeFile(file, JSON.stringify(analysis));
  const alias = path.join(directory, 'alias.json');
  await fs.symlink(file, alias);
  await assert.rejects(readAnalysis(alias), /symlink|ELOOP/);
  await fs.truncate(file, 64 * 1024 * 1024);
  await assert.rejects(readAnalysis(file), /size limit/);
});

test('rejects invalid evidence coordinates, hash types and excessive nesting', () => {
  const bad = structuredClone(analysis);
  bad.edges[0][2] = [[-1, 0]];
  assert.throws(() => parseAnalysis(bad), /line, column/);
  bad.edges[0][2] = [[1, 0]];
  Object.values(bad.files)[0].content_hash = { hash: 'invalid' };
  assert.throws(() => parseAnalysis(bad), /content_hash/);
  const deep = JSON.stringify(analysis).replace(/}$/, ',"extra":' + '['.repeat(150) + '0' + ']'.repeat(150) + '}');
  assert.throws(() => parseAnalysis(deep), /nesting limit/);
});
