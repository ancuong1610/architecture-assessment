'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnalysis } = require('../src/cb-analysis.cjs');
const {
  buildStructuralModel,
  visibleStructuralGraph,
  extractDocstring,
  traceCandidates,
  traceFromSymbol
} = require('../src/structural-model.cjs');

const samplelibDir = path.join(__dirname, 'fixtures', 'samplelib');
const samplelibAnalysis = parseAnalysis(
  fs.readFileSync(path.join(samplelibDir, '.codeboarding', 'analysis.json'), 'utf8')
);
const samplelibFlows = JSON.parse(
  fs.readFileSync(path.join(samplelibDir, '.architecture-assessment', 'flows.json'), 'utf8')
);

test('buildStructuralModel on SampleLib produces one src container with 10 peer file nodes and call edges', () => {
  const structural = buildStructuralModel(samplelibAnalysis, samplelibFlows);
  const folders = structural.nodes.filter(n => n.kind === 'folder');
  const files = structural.nodes.filter(n => n.kind === 'file');

  assert.equal(folders.length, 1);
  assert.equal(folders[0].id, 'dir:src');
  assert.equal(folders[0].name, 'src');
  assert.equal(folders[0].path, 'src');
  assert.equal(folders[0].parent, null);

  assert.equal(files.length, 10);
  for (const file of files) {
    assert.equal(file.parent, 'dir:src');
    assert.equal(file.id, 'file:' + file.path);
    assert.equal(typeof file.fanIn, 'number');
    assert.equal(typeof file.fanOut, 'number');
    assert.ok(Array.isArray(file.symbols));
  }

  // SampleLib has cross-file calls: e.g., src/demohub.py calls src/demo_transport.py, src/diagnostics.py, src/errors.py
  assert.ok(structural.edges.length > 0, 'has cross-file edges');
  const hasEdge = (from, to) => structural.edges.some(e => e.from === 'file:' + from && e.to === 'file:' + to && e.count > 0);
  assert.ok(hasEdge('src/demohub.py', 'src/demo_transport.py'));
  assert.ok(hasEdge('src/demohub.py', 'src/diagnostics.py'));
  assert.ok(hasEdge('src/demohub.py', 'src/errors.py'));
  assert.ok(!structural.edges.some(e => e.from === e.to), 'no self-edges');

  // Fan-in / fan-out match the file edges.
  const demohub = files.find(f => f.path === 'src/demohub.py');
  const errors = files.find(f => f.path === 'src/errors.py');
  assert.ok(demohub.fanOut >= 3);
  assert.ok(errors.fanIn >= 1);
  assert.equal(errors.fanOut, 0);

  // Symbols omit MODULE pseudo-symbol and keep classes/functions/methods with line numbers.
  assert.ok(demohub.symbols.some(s => s.name === 'DemoHub' && s.line === 286));
  assert.ok(!demohub.symbols.some(s => s.kind === 'MODULE'));
});

test('buildStructuralModel nests multi-level folders exactly as on disk and merges imports', () => {
  const analysis = {
    files: new Map([
      ['app/api/routes.js', { file: 'app/api/routes.js', methods: ['m1'] }],
      ['app/core/service.js', { file: 'app/core/service.js', methods: ['m2'] }],
      ['app/core/repo.js', { file: 'app/core/repo.js', methods: ['m3'] }],
      ['index.js', { file: 'index.js', methods: ['m4'] }]
    ]),
    methods: new Map([
      ['m1', { id: 'm1', qualifiedName: 'handle', file: 'app/api/routes.js', start: 1, end: 10, type: 'FUNCTION' }],
      ['m2', { id: 'm2', qualifiedName: 'run', file: 'app/core/service.js', start: 1, end: 10, type: 'FUNCTION' }],
      ['m3', { id: 'm3', qualifiedName: 'query', file: 'app/core/repo.js', start: 1, end: 10, type: 'FUNCTION' }],
      ['m4', { id: 'm4', qualifiedName: 'main', file: 'index.js', start: 1, end: 10, type: 'FUNCTION' }]
    ]),
    edges: [
      { id: 'e1', from: { id: 'm1', file: 'app/api/routes.js' }, to: { id: 'm2', file: 'app/core/service.js' }, sites: [{ line: 5 }] },
      { id: 'e2', from: { id: 'm2', file: 'app/core/service.js' }, to: { id: 'm3', file: 'app/core/repo.js' }, sites: [{ line: 6 }] }
    ]
  };
  const structural = buildStructuralModel(analysis, [], {
    imports: [
      { fromFile: 'index.js', toFile: 'app/api/routes.js' },
      { fromFile: 'app/api/routes.js', toFile: 'app/core/repo.js' }
    ]
  });

  const byId = new Map(structural.nodes.map(n => [n.id, n]));
  assert.equal(byId.get('dir:app').parent, null);
  assert.equal(byId.get('dir:app/api').parent, 'dir:app');
  assert.equal(byId.get('dir:app/core').parent, 'dir:app');
  assert.equal(byId.get('file:app/api/routes.js').parent, 'dir:app/api');
  assert.equal(byId.get('file:index.js').parent, null);

  // Collapsed top-level view: index.js -> dir:app (1 edge), internal edges inside app are hidden.
  const collapsed = visibleStructuralGraph(structural, { expanded: new Set() });
  assert.deepEqual(collapsed.nodes.map(n => n.id).sort(), ['dir:app', 'file:index.js']);
  assert.deepEqual(collapsed.edges.map(e => [e.from, e.to, e.count]), [['file:index.js', 'dir:app', 1]]);

  // Expanding dir:app shows dir:app/api and dir:app/core; edges from api -> core aggregate to count 2!
  const mid = visibleStructuralGraph(structural, { expanded: new Set(['dir:app']) });
  assert.deepEqual(mid.nodes.map(n => n.id).sort(), ['dir:app', 'dir:app/api', 'dir:app/core', 'file:index.js']);
  const apiToCore = mid.edges.find(e => e.from === 'dir:app/api' && e.to === 'dir:app/core');
  assert.ok(apiToCore);
  assert.equal(apiToCore.count, 2);

  // Expanding everything shows all file-level edges directly.
  const full = visibleStructuralGraph(structural, { expanded: new Set(['dir:app', 'dir:app/api', 'dir:app/core']) });
  assert.equal(full.edges.length, 4);
});

test('extractDocstring reads first paragraph from Python and JS/TS files', () => {
  assert.equal(
    extractDocstring('a.py', '#!/usr/bin/env python3\n# comment\n"""First line\nsecond line.\n\nSecond paragraph."""\nimport os\n'),
    'First line second line.'
  );
  assert.equal(
    extractDocstring('b.js', "'use strict';\n/**\n * Builds the graph.\n *\n * More details.\n */\nfunction x() {}\n"),
    'Builds the graph.'
  );
  assert.equal(
    extractDocstring('c.ts', '// Line one\n// line two\n\nconst x = 1;\n'),
    'Line one line two'
  );
  assert.equal(extractDocstring('d.py', 'import os\nx = 1\n'), '');
});

test('traceCandidates puts detected entries first and traceFromSymbol builds file-lifeline sequence up to maxDepth', () => {
  // Build callGraph shape like unified-tab.cjs callGraphOf()
  const methods = [...samplelibAnalysis.methods.values()].map(({ id, qualifiedName, file, start, end, type }) =>
    [id, qualifiedName, file, start, end, type]
  );
  const seen = new Set(samplelibAnalysis.edges.map(e => e.id));
  const edges = samplelibAnalysis.edges.map(e => [e.from.id, e.to.id, e.sites[0]?.line ?? 0]);
  for (const [from, to, line] of samplelibFlows.calls) {
    const key = JSON.stringify([from, to]);
    if (samplelibAnalysis.methods.has(from) && samplelibAnalysis.methods.has(to) && !seen.has(key)) {
      seen.add(key);
      edges.push([from, to, line]);
    }
  }
  const callGraph = { methods, edges };

  const candidates = traceCandidates(callGraph, samplelibFlows);
  assert.ok(candidates.length > 20);
  assert.equal(candidates[0].isEntry, true);
  assert.equal(candidates[0].name, 'DemoHub');
  assert.ok(!candidates.some(c => c.kind === 'MODULE'));

  // Trace from DemoHub.connect
  const connect = candidates.find(c => c.qualifiedName === 'DemoHub.connect');
  assert.ok(connect, 'DemoHub.connect is a trace candidate');
  const trace = traceFromSymbol(callGraph, connect.id, { maxDepth: 8 });
  assert.equal(trace.startedFrom, 'trace');
  assert.ok(trace.nodes.length >= 2, 'reaches multiple files');
  assert.equal(trace.nodes[0].file, 'src/demohub.py');
  assert.equal(trace.nodes[0].kind, 'file');
  assert.ok(trace.nodes.some(n => n.file === 'src/demo_transport.py'));
  assert.ok(trace.edges.length >= 2);
  assert.ok(trace.nodes.every(n => n.depth <= 8));
});

test('structure tree order and ignore rules match the Project tab', () => {
  const { buildFolderTree } = require('../src/project-tree.cjs');
  const files = ['zeta.md', 'README.md', 'src/b.js', 'src/a.js', 'src/lib/x.js', 'test/t.js', 'docs/g.md',
    'app/m.js', '.architecture-assessment/out.json'];
  const model = buildStructuralModel({ files: {}, edges: [] }, [], { files });
  const topIds = model.nodes.filter(n => n.parent === null).map(n => n.path);
  const treeRows = buildFolderTree(files.filter(f => !f.startsWith('.architecture-assessment'))).rows.map(r => r.path);
  const rootFiles = ['README.md', 'zeta.md'];
  assert.deepEqual(topIds, [...treeRows, ...rootFiles]);
  assert.ok(!model.nodes.some(n => n.path.startsWith('.architecture-assessment')));
  const src = model.nodes.find(n => n.path === 'src');
  assert.deepEqual(src.children, ['dir:src/lib', 'file:src/a.js', 'file:src/b.js']);
  assert.equal(src.fileCount, 3);
});

test('folder cards carry the Project tab one-line description when cached', () => {
  const model = buildStructuralModel({ files: {}, edges: [] }, [], {
    files: ['src/a.js', 'docs/g.md'], descriptions: { src: 'The code.' } });
  assert.equal(model.nodes.find(n => n.path === 'src').description, 'The code.');
  assert.equal(model.nodes.find(n => n.path === 'docs').description, undefined);
});

test('visible graph lists folders before files, and a collapsed folder aggregates its arrows', () => {
  const model = buildStructuralModel({ files: {}, edges: [] }, [], {
    files: ['a.js', 'lib/x.js', 'lib/y.js', 'b.js'],
    imports: [['a.js', 'lib/x.js'], ['a.js', 'lib/y.js'], ['lib/x.js', 'b.js']] });
  const graph = visibleStructuralGraph(model, { expanded: new Set() });
  assert.deepEqual(graph.nodes.map(n => n.id), ['dir:lib', 'file:a.js', 'file:b.js']);
  assert.deepEqual(graph.edges.map(e => [e.from, e.to, e.count]),
    [['dir:lib', 'file:b.js', 1], ['file:a.js', 'dir:lib', 2]]);
});

test('top level shows the real repo layout; folders without analysed code are quiet cards', () => {
  const analysis = { files: { 'src/a.py': { methods: { f: [1, 2, 'FUNCTION', 'h', 'm1'] } } }, edges: [] };
  const files = ['src/a.py', 'docs/guide.md', 'tests/test_a.py', 'example/run.py', 'README.md', '.github/ci.yml', '.speckit/x.md'];
  const model = buildStructuralModel(analysis, [], { files });
  const top = model.nodes.filter(n => n.parent === null).map(n => n.path);
  assert.deepEqual(top, ['docs', 'example', 'src', 'tests', 'README.md']);
  const by = path => model.nodes.find(n => n.path === path);
  assert.equal(by('src').analysed, true);
  assert.equal(by('docs').analysed, false);
  assert.equal(by('docs').quietLabel, 'not analysed: docs');
  assert.equal(by('tests').quietLabel, 'not analysed: tests');
  assert.equal(by('example').quietLabel, 'not analysed: examples');
  assert.equal(by('src').quietLabel, undefined);
  assert.deepEqual(by('docs').children, ['file:docs/guide.md']);
  assert.ok(!model.nodes.some(n => n.path.startsWith('.github')));
});

test('every file node gets a role (errors, entry, transport, data, device, test or module); folders are folders', () => {
  const structural = buildStructuralModel(samplelibAnalysis, samplelibFlows);
  const role = file => structural.nodes.find(n => n.path === file).role;
  assert.equal(role('src/errors.py'), 'errors');
  assert.equal(role('src/__init__.py'), 'entry');
  assert.equal(role('src/demohub.py'), 'entry', 'the file with the highest fan-out in its folder is the entry');
  assert.equal(role('src/hub_info.py'), 'data');
  assert.equal(role('src/port_info.py'), 'data');
  assert.equal(role('src/transport.py'), 'transport');
  assert.equal(role('src/diagnostics.py'), 'data');
  assert.equal(role('src/light.py'), 'device', 'it calls into the entry file');
  assert.equal(structural.nodes.find(n => n.id === 'dir:src').role, 'folder');
});

test('roles read class bases, test names and plain data classes', () => {
  const method = (id, name, file, type) => [id, { id, qualifiedName: name, file, start: 1, end: 5, type }];
  const analysis = {
    files: new Map([
      ['pkg/problems.py', { file: 'pkg/problems.py', methods: ['a', 'b'], bases: ['Exception', 'ValueError'] }],
      ['pkg/shapes.py', { file: 'pkg/shapes.py', methods: ['c', 'd'] }],
      ['pkg/engine.py', { file: 'pkg/engine.py', methods: ['e', 'f'] }],
      ['pkg/test_engine.py', { file: 'pkg/test_engine.py', methods: ['g'] }],
      ['pkg/main.py', { file: 'pkg/main.py', methods: ['h'] }]
    ]),
    methods: new Map([
      method('a', 'Boom', 'pkg/problems.py', 'CLASS'), method('b', 'Bang', 'pkg/problems.py', 'CLASS'),
      method('c', 'Point', 'pkg/shapes.py', 'CLASS'), method('d', 'Point.dist', 'pkg/shapes.py', 'METHOD'),
      method('e', 'Engine', 'pkg/engine.py', 'CLASS'), method('f', 'run', 'pkg/engine.py', 'FUNCTION'),
      method('g', 'test_it', 'pkg/test_engine.py', 'FUNCTION'), method('h', 'main', 'pkg/main.py', 'FUNCTION')
    ]),
    edges: []
  };
  const structural = buildStructuralModel(analysis);
  const role = file => structural.nodes.find(n => n.path === file).role;
  assert.equal(role('pkg/problems.py'), 'errors', 'classes whose bases end in Error or Exception');
  assert.equal(role('pkg/shapes.py'), 'data', 'only classes with at most two methods');
  assert.equal(role('pkg/engine.py'), 'module');
  assert.equal(role('pkg/test_engine.py'), 'test');
  assert.equal(role('pkg/main.py'), 'entry');
});

test('structural edges carry the most-called target and a ×count label; mutual edges merge into one bidirectional edge', () => {
  const structural = buildStructuralModel(samplelibAnalysis, samplelibFlows);
  const edge = (from, to) => structural.edges.find(e => e.from === 'file:' + from && e.to === 'file:' + to);
  const toErrors = edge('src/demohub.py', 'src/errors.py');
  assert.match(toErrors.label, /^[A-Za-z_]\w*(\(\))? ×23$/);
  assert.equal(toErrors.top, toErrors.label.replace(/ ×\d+$/, ''));
  const graph = visibleStructuralGraph(structural, { expanded: new Set(['dir:src']) });
  const between = (a, b) => graph.edges.filter(e => [e.from, e.to].sort().join() === ['file:' + a, 'file:' + b].sort().join());
  const mutual = between('src/light.py', 'src/demohub.py');
  assert.equal(mutual.length, 1, 'one edge for both directions');
  assert.equal(mutual[0].bidirectional, true);
  assert.match(mutual[0].label, / ⇄ /);
  assert.equal(mutual[0].count, 3);
  assert.equal(between('src/demohub.py', 'src/errors.py')[0].bidirectional, undefined);
  assert.match(between('src/demohub.py', 'src/errors.py')[0].label, / ×23$/);
});

// The real engine output of SampleLib (shape of .codeboarding/analysis.json + flows.json), with the per-file bases and imports
// the host reads from the raw file (the parsed analysis drops them).
const realDir = path.join(__dirname, 'fixtures', 'samplelib-real');
const realRaw = JSON.parse(fs.readFileSync(path.join(realDir, 'analysis.json'), 'utf8'));
const realAnalysis = parseAnalysis(JSON.stringify(realRaw));
const realFlows = JSON.parse(fs.readFileSync(path.join(realDir, 'flows.json'), 'utf8'));
const realExtras = Object.fromEntries(Object.entries(realRaw.files).map(([file, entry]) =>
  [file, { ...(entry.imports && { imports: entry.imports }), ...(entry.bases && { bases: entry.bases }) }]));
const realModel = () => buildStructuralModel(realAnalysis, realFlows, { extras: realExtras });

test('real SampleLib roles come from exception bases, re-exports, fan-in/out, data-only files and names', () => {
  const structural = realModel();
  const role = file => structural.nodes.find(n => n.path === file).role;
  assert.equal(role('src/errors.py'), 'errors');
  assert.equal(role('src/demohub.py'), 'entry', 'what __init__ re-exports and the file with the most outgoing reach');
  assert.equal(role('src/__init__.py'), 'entry');
  for (const file of ['src/hub_info.py', 'src/port_info.py', 'src/diagnostics.py']) assert.equal(role(file), 'data', file);
  for (const file of ['src/demo_transport.py', 'src/transport.py']) assert.equal(role(file), 'transport', file);
  for (const file of ['src/light.py', 'src/demo_motor.py']) assert.equal(role(file), 'device', file);
  const src = structural.nodes.filter(n => n.kind === 'file' && n.path.startsWith('src/'));
  assert.equal(src.filter(n => n.role === 'module').length, 0, 'no file is left as a plain Module');
});

test('a file full of exception classes is errors, but a worker file that merely declares some is not', () => {
  const rows = (file, names) => Object.fromEntries(names.map(([name, start, type]) => [name, [start, start + 3, type, 'h', file + name]]));
  const analysis = { files: {
    'a/oops.py': { methods: rows('o', [['Oops', 1, 'CLASS'], ['SubOops', 10, 'CLASS']]), bases: { Oops: ['Exception'], SubOops: ['Oops'] } },
    'a/worker.py': { methods: rows('w', [['Failure', 1, 'CLASS'], ['Worker', 10, 'CLASS'], ['Worker.run', 12, 'METHOD'], ['Worker.stop', 16, 'METHOD'],
      ['go', 20, 'FUNCTION'], ['halt', 25, 'FUNCTION']]), bases: { Failure: ['Exception'] } }
  }, edges: [] };
  const model = buildStructuralModel(analysis, [], { extras: {} });
  const role = file => model.nodes.find(n => n.path === file).role;
  assert.equal(role('a/oops.py'), 'errors');
  assert.notEqual(role('a/worker.py'), 'errors');
});

test('real SampleLib edges name the callees that cross them: top two by count, raises for exceptions, one edge per pair', () => {
  const structural = realModel();
  const edge = (from, to) => structural.edges.find(e => e.from === 'file:' + from && e.to === 'file:' + to);
  assert.equal(edge('src/demohub.py', 'src/errors.py').label, 'raises ×23');
  assert.equal(edge('src/demohub.py', 'src/hub_info.py').label, 'HubInfo ×1');
  const toBleak = edge('src/demohub.py', 'src/demo_transport.py');
  assert.match(toBleak.label, /^\w+ · \w+ ×6$/, 'two callee names and the count');
  assert.deepEqual(toBleak.names.length, 2);
  for (const e of structural.edges) {
    assert.doesNotMatch(e.label, /imports/, `${e.from} -> ${e.to} must name something real`);
    assert.doesNotMatch(e.label, /\(\)/, 'short names, no call parentheses');
  }
  const graph = visibleStructuralGraph(structural, { expanded: new Set(['dir:src']) });
  const mutual = graph.edges.filter(e => [e.from, e.to].sort().join() === ['file:src/demohub.py', 'file:src/light.py'].join());
  assert.equal(mutual.length, 1);
  assert.equal(mutual[0].bidirectional, true);
  assert.match(mutual[0].label, /^\w+ ⇄ \w+$/, 'one name each way, no counts');
  assert.doesNotMatch(mutual[0].label, /imports/);
  const folderEdges = visibleStructuralGraph(structural, { expanded: new Set() }).edges;
  assert.ok(folderEdges.every(e => !/imports/.test(e.label)));
});
