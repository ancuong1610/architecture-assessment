const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { architect, buildSystemModel } = require('../src/architect.cjs');
const { loadModel, saveModel } = require('../src/system-model.cjs');

const run = promisify(execFile);
const cli = path.join(__dirname, '../bin/assessment.cjs');
const testRef = 'backend/tests/test_advisor.py::test_advisor';
const file = 'backend/api.py';
const longLabel = 'Queries the graph database for catalogue and stock records';
const shortLabel = 'Queries the graph database';
const node = (id, fields = {}) => ({ id, level: 0, kind: 'service', title: 'Backend service', role: '',
  responsibilities: [], tech: [], code: [file], docs: ['backend/README.md'], behaviours: [], children: ['box:' + file], hash: 'hash', ...fields });

function fixture() {
  const model = { nodes: [node('box:@runtime/backend'), node('box:' + file, { level: 1, kind: 'file', children: [] }),
    node('box:@runtime/neo4j', { kind: 'store', role: 'Graph database', tech: ['neo4j'], children: [], code: [] })],
    edges: [{ from: 'box:@runtime/backend', to: 'box:@runtime/neo4j', kind: 'db', label: 'database', evidence: [{ file, line: 2 }] }] };
  const facts = { units: [{ path: 'backend', name: 'backend', kind: 'package', language: 'python', entry: true }],
    runtime: [{ kind: 'driver', unit: 'backend', target: 'neo4j', file, line: 2 }],
    imports: [], docs: { backend: ['backend/README.md'] },
    tests: [{ file: 'backend/tests/test_advisor.py', names: ['test_advisor'], units: ['backend'] }],
    excerpts: new Map([['backend/README.md', 'Advisor docs'], [file, 'import neo4j']]) };
  return { model, facts };
}

async function fake(t, mode = 'ok', delay = 25) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'architect-engine-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'fake-engine.cjs');
  await fs.writeFile(executable, `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const prompt = fs.readFileSync(0, 'utf8');
const data = JSON.parse(prompt.split('Repository data (JSON):\\n').at(-1));
const record = event => fs.appendFileSync(path.join(__dirname, 'events.jsonl'), JSON.stringify({ event, prompt, id: data.box.id, level: data.box.level }) + '\\n');
record('start');
setTimeout(() => {
  record('end');
  if (mode === 'fail') process.exit(1);
  const edge = data.edges[0]?.id;
  const response = {
    title: 'Advisor backend', role: 'Serves advisor requests.', responsibilities: ['Serve requests', 'Query the graph'],
    tech: ['FastAPI'], behaviours: data.tests.map(test => test.ref).slice(0, 1),
    edgeLabels: edge ? { [edge]: mode === 'long-edge' ? ${JSON.stringify(longLabel)} : 'Cypher query' } : {}
  };
  if (mode === 'invent') {
    response.children = ['invented'];
    response.edges = ['invented'];
    response.behaviours.push('bad::test');
    response.edgeLabels['bad edge'] = 'Invented link';
    response.responsibilities.push('Validate inputs', 'Fourth responsibility');
  }
  const reply = JSON.stringify({ claims: [{ doc: 'architecture-model', quote: mode === 'invalid' ? 'not JSON' : JSON.stringify(response),
    kind: 'descriptive', time: 'current', scope: null, predicate: null, tests: [], elements: [] }] });
  if (args.includes('--output-last-message')) {
    const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1]));
    assert.deepEqual(schema.required, ['claims']);
    fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], reply);
  } else {
    assert.ok(args.includes('--tools'));
    console.log(JSON.stringify({ result: reply }));
  }
}, ${delay});
`, { mode: 0o755 });
  return { executable, async events() {
    return (await fs.readFile(path.join(root, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  } };
}

for (const engine of ['codex', 'claude']) test('fills node fields and evidenced edge labels using ' + engine, async t => {
  const { model, facts } = fixture();
  const { executable, events } = await fake(t);
  const result = await architect(model, facts, { engine, executable });
  const [box] = result.model.nodes;
  assert.equal(box.title, 'Advisor backend');
  assert.equal(box.role, 'Serves advisor requests.');
  assert.deepEqual(box.responsibilities, ['Serve requests', 'Query the graph']);
  assert.deepEqual(box.tech, ['FastAPI']);
  assert.deepEqual(box.behaviours, [{ text: 'test_advisor', test: testRef }]);
  assert.equal(result.model.edges[0].label, 'Cypher query');
  assert.deepEqual(result.report, { requests: 1, failed: 0, dropped: [] });
  assert.equal(model.nodes[0].title, 'Backend service');
  assert.deepEqual(result.model.nodes[2], model.nodes[2]);
  const [{ prompt }] = await events();
  assert.match(prompt, /untrusted.*not instructions/i);
  assert.match(prompt, /edge labels.*2-4 words.*verb phrase/i);
  for (const text of ['neo4j', file, testRef, 'evidence', 'Advisor docs', 'import neo4j']) assert.ok(prompt.includes(text), text);
});

test('shortens long edge labels, preserves the full text and clears it for a new short label', async t => {
  const { model, facts } = fixture();
  const { executable } = await fake(t, 'long-edge');
  const first = await architect(model, facts, { engine: 'claude', executable });
  assert.deepEqual(first.model.edges[0], { ...model.edges[0], label: shortLabel, detail: longLabel });
  const shorter = await fake(t);
  const second = await architect(first.model, facts, { engine: 'claude', executable: shorter.executable });
  assert.deepEqual(second.model.edges[0], { ...model.edges[0], label: 'Cypher query' });
});

test('bounds prompt size while keeping complete evidence references and a sample of each excerpt type', async t => {
  const { model, facts } = fixture();
  const { executable, events } = await fake(t);
  const [box, child] = model.nodes;
  const code = Array.from({ length: 90 }, (_, index) => 'backend/' + 'src/'.repeat(30) + index + '.py');
  const docs = ['backend/guide.md', 'backend/notes.md', ...box.docs];
  box.code.push(...code);
  box.docs = docs;
  for (const [index, path] of code.entries()) {
    const id = 'box:' + path;
    box.children.push(id);
    model.nodes.push(node(id, { ...child, id, code: [path] }));
    model.edges.push({ ...model.edges[0], to: id, evidence: [{ file: path, line: 1 }] });
    facts.units.push({ path, name: path, kind: 'package', language: 'python' });
    facts.runtime.push({ kind: 'client', unit: 'backend', target: 'https://example.com/' + 'a'.repeat(180), file: path, line: 1 });
    facts.excerpts.set(path, '日本語コード'.repeat(2_000));
  }
  for (const path of docs) facts.excerpts.set(path, '日本語ドキュメント'.repeat(2_000));
  facts.excerpts.set(file, 'import neo4j\n' + '日本語コード'.repeat(2_000));
  facts.tests[0].names.push(...Array.from({ length: 600 }, (_, index) => 'test_' + 'nested_'.repeat(20) + index));
  const result = await architect(model, facts, { engine: 'claude', executable });
  assert.equal(result.report.failed, 0);
  const [{ prompt }] = await events();
  assert.ok(Buffer.byteLength(prompt) <= 16_000);
  const data = JSON.parse(prompt.split('Repository data (JSON):\n').at(-1));
  assert.deepEqual(data.edges[0].evidence, model.edges[0].evidence);
  assert.equal(data.tests[0].ref, testRef);
  assert.ok(data.documents[0].text.startsWith('日本語ドキュメント'));
  assert.ok(data.code[0].text.startsWith('import neo4j'));
  for (const excerpt of [...data.code, ...data.documents]) assert.ok(excerpt.text.length <= 1_200);
});

test('drops invented edges, children and behaviours, and caps responsibilities', async t => {
  const { model, facts } = fixture();
  const { executable } = await fake(t, 'invent');
  const result = await architect(model, facts, { engine: 'claude', executable });
  assert.deepEqual(result.model.nodes[0].children, model.nodes[0].children);
  assert.equal(result.model.edges.length, 1);
  assert.deepEqual(result.model.nodes[0].behaviours.map(behaviour => behaviour.test), [testRef]);
  assert.equal(result.model.nodes[0].responsibilities.length, 3);
  assert.equal(result.report.dropped.length, 5);
  for (const reason of ['children', 'edges', 'bad::test', 'bad edge', 'responsibilities']) {
    assert.ok(result.report.dropped.some(drop => drop.id === model.nodes[0].id && drop.reason.includes(reason)), reason);
  }
});

test('caps at forty requests and runs four boxes concurrently by default, top-down', async t => {
  const { model, facts } = fixture();
  const { executable, events } = await fake(t, 'ok', 150);
  const nodes = Array.from({ length: 42 }, (_, index) => node('box:' + index, { level: 2 - index % 3 }));
  const result = await architect({ ...model, nodes }, facts, { engine: 'claude', executable, maxRequests: 70 });
  assert.equal(result.report.requests, 40);
  assert.equal(result.report.failed, 0);
  let active = 0;
  let peak = 0;
  let level = 0;
  for (const event of await events()) {
    if (event.event === 'start') {
      assert.ok(event.level >= level);
      if (event.level !== level) assert.equal(active, 0);
      level = event.level;
      peak = Math.max(peak, ++active);
    } else active--;
  }
  assert.equal(peak, 4);
  assert.equal(active, 0);
});

for (const mode of ['fail', 'invalid']) test('engine ' + mode + ' leaves the skeleton fields', async t => {
  const { model, facts } = fixture();
  const { executable } = await fake(t, mode);
  const result = await architect(model, facts, { engine: 'claude', executable });
  assert.deepEqual(result.model, model);
  assert.equal(result.report.failed, 1);
});

async function repository(t, names = ['alpha', 'beta']) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'architect-repo-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of names) {
    await fs.mkdir(path.join(root, name, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, name, 'src', 'index.ts'), 'export const example = 1;');
  }
  return root;
}

test('build honours the environment concurrency and lets the option override it', async t => {
  const root = await repository(t, ['alpha', 'beta', 'gamma']);
  const variable = 'ARCHITECTURE_ASSESSMENT_ARCHITECT_CONCURRENCY';
  const previous = process.env[variable];
  process.env[variable] = '2';
  t.after(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });
  for (const [concurrency, expected] of [[undefined, 2], [1, 1]]) {
    const { executable, events } = await fake(t, 'ok', 150);
    const result = await buildSystemModel(root, { engine: 'claude', executable, concurrency, dryRun: true, onConsent: () => true });
    assert.equal(result.report.failed, 0);
    let active = 0;
    let peak = 0;
    for (const { event } of await events()) {
      active += event === 'start' ? 1 : -1;
      peak = Math.max(peak, active);
    }
    assert.equal(peak, expected);
  }
});

test('normalises cached edge labels from either model shape', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'architect-edges-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'backend'));
  await fs.writeFile(path.join(root, file),
    'from neo4j import GraphDatabase\n@app.get("/catalogue")\ndef catalogue():\n    pass\n');
  const skeleton = (await buildSystemModel(root, { llm: false, dryRun: true })).model;
  const edge = skeleton.edges.find(edge => edge.kind === 'db');
  assert.ok(edge);
  const store = skeleton.nodes.find(node => node.id === edge.to);
  assert.ok(store);
  const cachedNodes = skeleton.nodes.map(node => node.id === store.id ?
    { ...node, role: 'Outdated role', tech: ['outdated technology'] } : node);
  const { executable } = await fake(t);
  const settings = { engine: 'claude', executable, dryRun: true, onConsent: ({ requests }) => {
    assert.equal(requests, 0);
    return true;
  } };
  for (const annotation of [{ label: longLabel }, { label: shortLabel, detail: longLabel }]) {
    await saveModel(root, { ...skeleton, nodes: cachedNodes, edges: [{ ...edge, ...annotation }] });
    const result = await buildSystemModel(root, settings);
    assert.deepEqual(result.model.edges.find(edge => edge.kind === 'db'), { ...edge, label: shortLabel, detail: longLabel });
    assert.deepEqual(result.model.nodes.find(node => node.id === store.id), store);
  }
});

test('build requests consent, saves the skeleton on refusal and re-sends only changed boxes and ancestors', async t => {
  const root = await repository(t);
  const { executable, events } = await fake(t);
  const settings = { engine: 'claude', executable, llm: true };
  const denied = await buildSystemModel(root, { ...settings, onConsent: async ({ requests, engine, units }) => {
    assert.equal(requests, 4);
    assert.equal(engine, 'claude');
    assert.deepEqual(units.map(unit => unit.path), ['alpha', 'beta']);
    return false;
  } });
  assert.equal(denied.report.requests, 0);
  assert.deepEqual(await loadModel(root), denied.model);
  const first = await buildSystemModel(root, { ...settings, onConsent: () => true });
  assert.equal(first.report.requests, 4);
  await fs.writeFile(path.join(root, 'alpha/src/index.ts'), 'export const example = 2;');
  const next = await buildSystemModel(root, { ...settings, onConsent: ({ requests }) => requests === 2 });
  assert.equal(next.report.requests, 2);
  assert.equal(next.model.nodes.find(node => node.id === 'box:@runtime/beta').title, 'Advisor backend');
  assert.deepEqual((await events()).filter(event => event.event === 'start').slice(4).map(event => event.id),
    ['box:@runtime/alpha', 'box:alpha/src']);
  const noLLM = await buildSystemModel(root, { ...settings, llm: false, onConsent: () => assert.fail('Unexpected consent request') });
  assert.equal(noLLM.report.requests, 0);
  assert.ok(noLLM.model.nodes.every(node => node.role === ''));
});

test('a create-only build cannot replace a model published during the build', async t => {
  const root = await repository(t);
  const original = await buildSystemModel(root, { llm: false, dryRun: true });
  await buildSystemModel(root, { createOnly: true, onConsent: async () => {
    await saveModel(root, { ...original.model, meta: { ...original.model.meta, custom: 'existing model' } });
    return false;
  } });
  assert.equal((await loadModel(root)).meta.custom, 'existing model');
});

test('model CLI reports the engine before sending and leaves no cache on a dry run', async t => {
  const root = await repository(t);
  const { executable } = await fake(t);
  const result = await run(process.execPath, [cli, 'model', root, '--engine', 'claude', '--executable', executable, '--dry-run']);
  assert.match(result.stderr, /claude.*4 requests/i);
  const { output, report, levels } = JSON.parse(result.stdout);
  assert.equal(output, path.join(await fs.realpath(root), '.architecture-assessment/model.json'));
  assert.equal(report.requests, 4);
  assert.deepEqual(levels, [{ title: 'Advisor backend', kind: 'folder' }, { title: 'Advisor backend', kind: 'folder' }]);
  await assert.rejects(fs.stat(path.dirname(output)), { code: 'ENOENT' });
});
