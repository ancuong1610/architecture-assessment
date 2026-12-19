'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildFileAnatomy } = require('../src/file-anatomy.cjs');

const samplelibDir = path.join(__dirname, 'fixtures', 'samplelib');
const samplelibAnalysis = JSON.parse(fs.readFileSync(path.join(samplelibDir, '.codeboarding', 'analysis.json'), 'utf8'));
const samplelibFlows = JSON.parse(fs.readFileSync(path.join(samplelibDir, '.architecture-assessment', 'flows.json'), 'utf8'));
// The cached analysis predates imports. Add the shape now emitted by the native engine.
samplelibAnalysis.files['src/demohub.py'].imports = {
  internal: ['src/demo_transport.py', 'src/transport.py'], external: ['bleak'], external_stdlib: ['asyncio']
};

test('buildFileAnatomy on SampleLib exposes DemoHub, module functions, uses and call neighbours', () => {
  const anatomy = buildFileAnatomy(samplelibAnalysis, samplelibFlows, 'src/demohub.py');
  assert.equal(anatomy.file, 'src/demohub.py');
  assert.deepEqual(anatomy.uses, {
    internal: ['src/demo_transport.py', 'src/transport.py'], external: ['bleak'], stdlib: ['asyncio']
  });

  const demoHub = anatomy.classes.find(item => item.name === 'DemoHub');
  assert.ok(demoHub);
  assert.equal(demoHub.line, 286);
  assert.deepEqual(demoHub.bases, []);
  assert.ok(demoHub.methods.length >= 20);
  assert.deepEqual(demoHub.methods.find(method => method.name === 'DemoHub.connect'), {
    id: 'sampleId0015', name: 'DemoHub.connect', line: 605, end: 700
  });
  assert.ok(!demoHub.methods.some(method => method.name.includes('write_latest')));
  assert.ok(anatomy.functions.some(fn => fn.name === '_validate_timeout' && fn.line === 1180));
  assert.ok(!anatomy.functions.some(fn => fn.name.startsWith('DemoHub.')));

  assert.ok(anatomy.innerCalls.some(call =>
    call.from === 'sampleId0001' && call.to === 'sampleId0013' && call.line === 997));
  assert.deepEqual(anatomy.callers, [
    { file: 'src/light.py', count: 1 }, { file: 'src/demo_motor.py', count: 2 }
  ]);
  assert.deepEqual(anatomy.callees.find(item => item.file === 'src/errors.py'), { file: 'src/errors.py', count: 23 });
});

test('buildFileAnatomy uses the nearest class, reads bases and de-duplicates call pairs', () => {
  const analysis = {
    files: {
      'src/child.py': {
        methods: {
          'src.child': [1, 56, 'MODULE', '', 'module'],
          Base: [2, 5, 'CLASS', '', 'base'],
          Child: [7, 50, 'CLASS', '', 'child'],
          'Child.run': [9, 20, 'METHOD', '', 'run'],
          'Child.run.inner': [10, 11, 'FUNCTION', '', 'inner'],
          'Child.Nested': [22, 30, 'CLASS', '', 'nested'],
          'Child.Nested.ping': [23, 29, 'METHOD', '', 'ping'],
          helper: [52, 55, 'FUNCTION', '', 'helper']
        },
        bases: { Child: ['Base', 'Mixin'] },
        imports: { internal: [], external: [], external_stdlib: [] }
      },
      'src/caller.py': {
        methods: {
          main: [1, 45, 'FUNCTION', '', 'caller'],
          other: [47, 50, 'FUNCTION', '', 'other']
        }
      },
      'src/service.py': { methods: { run: [1, 8, 'FUNCTION', '', 'service'] } }
    },
    edges: [
      ['caller', 'run', [[40, 0]], 'run'],
      ['run', 'service', [[12, 0]], 'run'],
      ['run', 'helper', [[12, 0]], 'helper']
    ]
  };
  const flows = { calls: [
    ['caller', 'run', 40],
    ['other', 'run', 49],
    ['helper', 'service', 54],
    ['helper', 'run', 53]
  ] };

  const anatomy = buildFileAnatomy(analysis, flows, './src/child.py');
  assert.deepEqual(anatomy.classes.find(item => item.name === 'Child'), {
    name: 'Child', bases: ['Base', 'Mixin'], line: 7,
    methods: [{ id: 'run', name: 'Child.run', line: 9, end: 20 }]
  });
  assert.deepEqual(anatomy.classes.find(item => item.name === 'Child.Nested').methods, [
    { id: 'ping', name: 'Child.Nested.ping', line: 23, end: 29 }
  ]);
  assert.deepEqual(anatomy.functions, [{ id: 'helper', name: 'helper', line: 52, end: 55 }]);
  assert.deepEqual(anatomy.innerCalls, [
    { from: 'run', to: 'helper', line: 12 }, { from: 'helper', to: 'run', line: 53 }
  ]);
  assert.deepEqual(anatomy.callers, [{ file: 'src/caller.py', count: 2 }]);
  assert.deepEqual(anatomy.callees, [{ file: 'src/service.py', count: 2 }]);
});

test('file-anatomy loads as a browser global and handles a missing file', () => {
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'file-anatomy.cjs'), 'utf8'), sandbox);
  assert.equal(typeof sandbox.FileAnatomy.buildFileAnatomy, 'function');
  const empty = sandbox.FileAnatomy.buildFileAnatomy({ files: {}, edges: [] }, [], 'missing.py');
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), {
    file: 'missing.py', uses: { internal: [], external: [], stdlib: [] },
    classes: [], functions: [], innerCalls: [], callers: [], callees: [], reach: [], helperCalls: []
  });
});

test('reach lists, per method and other file, the most-called callee name and how many calls go there', () => {
  const anatomy = buildFileAnatomy(samplelibAnalysis, samplelibFlows, 'src/demohub.py');
  const connect = anatomy.classes.find(item => item.name === 'DemoHub').methods.find(method => method.name === 'DemoHub.connect');
  const reach = anatomy.reach.filter(item => item.from === connect.id);
  assert.ok(reach.length >= 1);
  assert.ok(reach.every(item => item.file !== 'src/demohub.py' && typeof item.name === 'string' && item.name && item.count >= 1));
  assert.equal(new Set(reach.map(item => item.file)).size, reach.length, 'one entry per (method, other file)');
  // Every cross-file call of the file is covered, so the totals match the callees summary.
  for (const callee of anatomy.callees) {
    assert.equal(anatomy.reach.filter(item => item.file === callee.file).reduce((sum, item) => sum + item.count, 0), callee.count, callee.file);
  }
  assert.ok(anatomy.reach.some(item => item.file === 'src/errors.py' && /Error$/.test(item.name)));
});

test('reach credits calls made inside a nested function to the method that owns it', () => {
  const method = (name, line, type, id) => [line, line + 5, type, '', id];
  const analysis = {
    files: {
      'a.py': { methods: { A: method('A', 1, 'CLASS', 'A'), 'A.run': method('A.run', 2, 'METHOD', 'run'), 'A.run.inner': method('A.run.inner', 3, 'FUNCTION', 'inner') } },
      'b.py': { methods: { work: method('work', 1, 'FUNCTION', 'work'), other: method('other', 9, 'FUNCTION', 'other') } }
    },
    edges: [['inner', 'work', [[4, 0]]], ['run', 'work', [[2, 0]]], ['run', 'other', [[2, 0]]], ['run', 'inner', [[2, 0]]]]
  };
  const anatomy = buildFileAnatomy(analysis, [], 'a.py');
  assert.deepEqual(anatomy.reach, [{ from: 'run', file: 'b.py', name: 'work', count: 3 }]);
  assert.deepEqual(anatomy.helperCalls, [{ from: 'run', to: 'inner' }]);
});
