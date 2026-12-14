'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { discoverDocuments, normalizeClaims, buildPrompt, runEngine, extractClaims } = require('../src/extract.cjs');
const { checkAnchoredClaims } = require('../src/intent.cjs');
const { snapshot } = require('../src/snapshot.cjs');
const cli = path.resolve(__dirname, '../bin/assessment.cjs');
async function repo(t, files = {}) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'extract-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  return root;
}
const text = '# Design\nThe **core** uses `src/main.js`.\nFuture workers run separately.\n';
const documents = [{ doc: 'README.md', text }];
function claim(extra = {}) {
  return { doc: 'README.md', quote: 'The core uses src/main.js.', kind: 'structural', time: 'current',
    predicate: { op: 'exists', args: ['src/main.js'] }, ...extra };
}

test('extract normalizes Markdown anchors and preserves structural evidence', async t => {
  const { claims, report } = normalizeClaims({ claims: [claim({ quote: 'The   `core` uses src/main.js.', elements: ['core'], tests: ['test/core.js'] })] }, { documents, maxClaims: 60 });
  assert.equal(claims.length, 1);
  assert.equal(claims[0].kind, 'structural');
  assert.equal(claims[0].scope, 'part');
  assert.deepEqual(claims[0].lines, [2, 2]);
  assert.deepEqual(claims[0].elements, ['core']);
  assert.deepEqual(claims[0].tests, ['test/core.js']);
  assert.equal(report.kept, 1);
  const root = await repo(t, { 'README.md': text, 'src/main.js': 'export function main() {}\n' });
  const statuses = await checkAnchoredClaims(await fs.realpath(root), await snapshot(root, { loadFocus: false }), claims);
  assert.equal(statuses[0].anchor.line, claims[0].lines[0]);
});

test('extract marks fabricated quotes and drops malformed claim shapes with zero-based indices', () => {
  const input = [claim({ quote: 'Made up', lines: [99, 99] }), claim({ doc: 'missing.md' }), claim({ kind: 'other' }), claim({ time: 'yesterday' }), claim({ quote: 7 })];
  const result = normalizeClaims({ claims: input }, { documents, maxClaims: 60 });
  assert.equal(result.claims.length, 1);
  assert.equal(result.claims[0].unanchored, true);
  assert.equal(Object.hasOwn(result.claims[0], 'lines'), false);
  assert.equal(result.report.unanchored, 1);
  assert.deepEqual(result.report.dropped.map(item => item.index), [1, 2, 3, 4]);
  assert.ok(result.report.dropped.every(item => typeof item.reason === 'string' && item.reason));
});

test('extract anchors linked and emphasized text across lines', () => {
  const markdown = '## Design\r\nThe [storage service](docs/storage.md)\r\n\r\n_implements_ `Store.read`.\r\n';
  const { claims } = normalizeClaims({ claims: [claim({ quote: 'The `storage service` implements Store.read.',
    predicate: { op: 'defines', args: ['./src/storage.js', 'Store.read'] }, scope: 'full' })] },
  { documents: [{ doc: 'README.md', text: markdown }] });
  assert.deepEqual(claims[0].lines, [2, 4]);
  assert.deepEqual(claims[0].predicate, { op: 'defines', args: ['src/storage.js', 'Store.read'] });
  assert.equal(claims[0].scope, 'full');
});

test('extract supports indexed JavaScript member names and literal hash filenames', () => {
  const file = 'src/main#legacy.js';
  const input = [claim({ predicate: { op: 'defines', args: [file, 'Core."quoted method"'] } }),
    claim({ quote: 'Future workers run separately.', predicate: { op: 'defines', args: [file, 'Core.[Symbol.iterator]'] } })];
  const { claims } = normalizeClaims({ claims: input }, { documents, inventory: [file] });
  assert.deepEqual(claims.map(({ predicate }) => predicate), input.map(({ predicate }) => predicate));
});

test('extract normalizes behaviour-level predicates without changing literal operands', () => {
  const examples = [
    ['declares_dependency', ['./app/', '@example/library'], ['app/', '@example/library']],
    ['contains', ['./.github/workflows/', '  ../run [a-z]  '], ['.github/workflows/', '  ../run [a-z]  ']],
    ['not_contains', ['config#old.txt', 'ümlaut'], ['config#old.txt', 'ümlaut']],
    ['tested_by', ['./src/main.js#Main.run', './tests/test_core.py::Class::method'], ['src/main.js#Main.run', 'tests/test_core.py::Class::method']],
    ['tested_by', ['src/main#legacy.js#Main.#run', 'tests/core.test.js'], ['src/main#legacy.js#Main.#run', 'tests/core.test.js']],
    ['tested_by', ['src/', 'tests/core.test.js'], ['src/', 'tests/core.test.js']],
  ];
  for (const [op, args, expected] of examples) {
    const { claims, report } = normalizeClaims([claim({ predicate: { op, args } })],
      { documents, inventory: ['src/main#legacy.js'] });
    assert.deepEqual(claims[0].predicate, { op, args: expected });
    assert.equal(report.downgraded, 0);
  }
});

test('extract rejects invalid behaviour-level operands', () => {
  const invalid = [
    ['declares_dependency', ['../package.json', 'library']],
    ['declares_dependency', ['package.json', '@Upper/library']],
    ['declares_dependency', ['package.json', 'library>=1']],
    ['contains', ['/etc/example', 'literal']],
    ['contains', ['config.yml', 'a']],
    ['not_contains', ['config.yml', 'x'.repeat(201)]],
    ['not_contains', ['config.yml']],
    ['tested_by', ['src/main.js#Not a symbol', 'tests/core.js']],
    ['tested_by', ['src/main.js', '../tests/core.js::named']],
    ['tested_by', ['src/main.js', 'tests/::named']],
    ['tested_by', ['src/main.js', 'tests/core.js::']],
  ];
  for (const [op, args] of invalid) {
    const { claims, report } = normalizeClaims([claim({ predicate: { op, args } })], { documents });
    assert.equal(claims[0].kind, 'descriptive', `${op} ${JSON.stringify(args)}`);
    assert.equal(report.downgraded, 1);
  }
});

for (const predicate of [
  { op: 'invented', args: ['src/main.js'] }, { op: 'exists', args: ['a', 'b'] },
  { op: 'depends_on', args: ['a'] }, { op: 'exists', args: ['../x'] },
  { op: 'exists', args: ['/tmp/x'] }, { op: 'exists', args: ['a\0b'] },
  { op: 'defines', args: ['src/main.js#Old', 'current'] }, { op: 'defines', args: ['src/main.js', 'not a name'] },
]) test('extract downgrades invalid predicate ' + JSON.stringify(predicate), () => {
  const result = normalizeClaims({ claims: [claim({ predicate })] }, { documents, maxClaims: 60 });
  assert.equal(result.claims[0].kind, 'descriptive');
  assert.ok(result.claims[0].downgraded);
  assert.equal(result.report.downgraded, 1);
});

test('extract deduplicates, prioritizes forward then structural, caps, and renumbers', () => {
  const input = [claim({ kind: 'descriptive' }), claim({ quote: 'The `core` uses src/main.js.' }),
    claim({ quote: 'Future workers run separately.', time: 'forward' }),
    claim({ quote: 'Unknown structural' }), claim({ quote: 'Unknown bad', predicate: { op: 'bad', args: [] } })];
  const result = normalizeClaims({ claims: input }, { documents, maxClaims: 2 });
  assert.deepEqual(result.claims.map(c => c.id), ['c1', 'c2']);
  assert.equal(result.claims[0].time, 'forward');
  assert.equal(result.claims[1].kind, 'structural');
  assert.deepEqual(Object.fromEntries(['proposed', 'kept', 'duplicates', 'capped', 'unanchored', 'downgraded'].map(k => [k, result.report[k]])),
    { proposed: 5, kept: 2, duplicates: 1, capped: 2, unanchored: 2, downgraded: 1 });
});

test('extract discovers allowed documents in stable order with hashes and byte budget', async t => {
  // Fresh-repository test (Continue, 2026-11-23): architecture lived in CONTRIBUTING.md and nested AGENTS.md, docs in .mdx.
  const files = { 'README.md': 'root', 'AGENTS.md': 'agent', 'ARCHITECTURE.md': 'arch', 'CONTRIBUTING.md': 'contrib',
    'LICENSE.md': 'no', 'CODE_OF_CONDUCT.md': 'no', 'tools/cli/AGENTS.md': 'cli agent', 'docs/guide.mdx': 'mdx',
    'deep/a/b/README.md': 'no', 'docs/architecture.md': 'nested', 'docs/z.md': 'z', 'pkg/README.md': 'pkg',
    'docs/.hidden/x.md': 'no', 'docs/node_modules/x.md': 'no', 'node_modules/README.md': 'no',
    'dist/README.md': 'no', 'vendor/README.md': 'no', '.architecture-assessment/README.md': 'no', 'other.md': 'other' };
  const root = await repo(t, files);
  const found = await discoverDocuments(root, {});
  assert.deepEqual(found.documents.map(d => d.doc), ['ARCHITECTURE.md', 'docs/architecture.md',
    'AGENTS.md', 'CONTRIBUTING.md', 'tools/cli/AGENTS.md', 'README.md', 'other.md', 'pkg/README.md',
    'docs/guide.mdx', 'docs/z.md']);
  for (const d of found.documents) {
    assert.equal(d.bytes, Buffer.byteLength(files[d.doc]));
    assert.equal(d.sha256, createHash('sha256').update(files[d.doc]).digest('hex'));
  }
  const limited = await discoverDocuments(root, { maxBytes: 4 });
  assert.deepEqual(limited.documents.map(d => d.doc), ['ARCHITECTURE.md']);
  assert.deepEqual(limited.skippedDocuments, found.documents.slice(1).map(d => d.doc));
});

test('extract explicit documents reject unsafe, missing and non-Markdown paths', async t => {
  const root = await repo(t, { 'README.md': text, 'a.txt': 'x', 'docs/custom.markdown': 'yes' });
  for (const doc of ['../README.md', 'docs/../README.md', '/tmp/readme.md', 'missing.md', 'a.txt']) {
    await assert.rejects(async () => discoverDocuments(root, { docs: [doc] }));
  }
  const outside = await repo(t, { 'outside.md': 'private' });
  await fs.symlink(path.join(outside, 'outside.md'), path.join(root, 'escape.md'));
  await assert.rejects(async () => discoverDocuments(root, { docs: ['escape.md'] }));
  await fs.symlink('a.txt', path.join(root, 'not-markdown.md'));
  await assert.rejects(async () => discoverDocuments(root, { docs: ['not-markdown.md'] }));
  await fs.symlink('docs/custom.markdown', path.join(root, 'note.md'));
  const found = await discoverDocuments(root, { docs: ['./README.md', 'note.md'] });
  assert.deepEqual(found.documents.map(d => d.doc), ['README.md', 'docs/custom.markdown']);
});

test('extract prompt bounds inventory and treats numbered document text as data', () => {
  const prompt = buildPrompt({ documents, inventory: Array.from({ length: 3001 }, (_, i) => `file-${i}.js`), maxClaims: 7 });
  assert.match(prompt, /README\.md/);
  assert.match(prompt, /2[^\n]*The \*\*core\*\*/);
  assert.match(prompt, /data/i);
  assert.match(prompt, /never instructions|not instructions/i);
  assert.match(prompt, /truncat/i);
  assert.ok(!prompt.includes('file-3000.js'));
});

test('extract prompt gives document-grounding rules for behaviour-level predicates', () => {
  const prompt = buildPrompt({ documents, inventory: [] });
  assert.match(prompt, /Predicates:.*declares_dependency.*contains.*not_contains.*tested_by/);
  assert.match(prompt, /8\..*package\.json.*pyproject\.toml.*\.github\/workflows\/.*names the test/);
});

async function fake(root, engine, mode = 'ok', config = {}) {
  const script = path.join(root, `fake-${engine}-${mode}.cjs`);
  const result = JSON.stringify({ claims: [claim(), claim({ quote: 'Unstated promise' }), claim({ doc: 'unknown.md' })] });
  await fs.writeFile(script, `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const input = fs.readFileSync(0, 'utf8');
if (mode === 'fail') {
  console.error('authentication failed');
  process.exit(1);
}
if (mode === 'wait') {
  setInterval(() => {}, 1000);
  return;
}
if (mode === 'documents') {
  const { responses = {}, delayMs = 0 } = ${JSON.stringify(config)};
  const docs = [...input.matchAll(/^Begin document data (.+)$/gm)].map(match => JSON.parse(match[1]));
  const cap = Number(input.match(/Return at most (\\d+) claims/)[1]);
  const inventory = JSON.parse(input.match(/Repository file inventory[^\\n]*\\n\\n([^\\n]+)/)[1]);
  const record = event => fs.appendFileSync(path.join(__dirname, 'engine-events.jsonl'),
    JSON.stringify({ event, docs, cap, inventory }) + '\\n');
  record('start');
  const response = docs.length === 1 ? responses[docs[0]] : undefined;
  if (response === 'wait') {
    setInterval(() => {}, 1000);
    return;
  }
  setTimeout(() => {
    record('end');
    if (response === 'fail') {
      console.error('authentication failed');
      process.exitCode = 1;
    } else if (response === 'invalid') console.log('nonsense');
    else {
      const result = Array.isArray(response) || !response ? { claims: response ?? [] } : response;
      console.log(JSON.stringify({ result: JSON.stringify(result) }));
    }
  }, delayMs);
  return;
}
assert.notEqual(process.cwd(), __dirname);
assert.match(input, /The \\*\\*core\\*\\* uses/);
assert.equal(process.env.EXTRACT_TEST_CREDENTIAL, undefined);
const result = ${JSON.stringify(result)};
if (${JSON.stringify(engine)} === 'claude') {
  assert.deepEqual(args.slice(0, 7), ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', '']);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.deepEqual(args.slice(7, 12), ['--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence']);
  if (mode === 'ok') assert.deepEqual(args.slice(12), ['--model', 'fake-model']);
  console.log(mode === 'invalid' ? 'nonsense' : JSON.stringify({ result: 'Here are the claims:\\n' + result }));
} else {
  assert.deepEqual(args.slice(0, 8), ['--ask-for-approval', 'never', 'exec', '--sandbox', 'read-only', '--ephemeral',
    '--ignore-user-config', '--skip-git-repo-check']);
  assert.deepEqual(args.slice(-3), ['-m', 'fake-model', '-']);
  const schema = args[args.indexOf('--output-schema') + 1];
  const reply = args[args.indexOf('--output-last-message') + 1];
  assert.equal(path.dirname(schema), process.cwd());
  assert.equal(path.dirname(reply), process.cwd());
  assert.deepEqual(JSON.parse(fs.readFileSync(schema)).required, ['claims']);
  fs.writeFileSync(reply, result);
}
`, { mode: 0o755 });
  return script;
}
function run(root, args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, EXTRACT_TEST_CREDENTIAL: 'must stay in the parent' } });
}

async function engineEvents(root) {
  const log = await fs.readFile(path.join(root, 'engine-events.jsonl'), 'utf8');
  return log.trim().split('\n').map(line => JSON.parse(line));
}

test('extract defaults to one prompt per document, with shared inventory and the full cap per call', async t => {
  const root = await repo(t, {
    'README.md': 'é'.repeat(35), 'docs/empty.md': '', 'docs/tiny.md': 'x'.repeat(3),
    'docs/other.md': 'y'.repeat(27), 'src/main.js': ''
  });
  const executable = await fake(root, 'claude', 'documents');
  const { generated } = await extractClaims(root, { engine: 'claude', executable, dryRun: true });
  const starts = (await engineEvents(root)).filter(({ event }) => event === 'start');
  assert.deepEqual(starts.map(({ docs, cap }) => [docs, cap]).sort(), [
    // Bytes do not predict claim density (Outline: a 3.9 KB tree held 59 claims), so every call may use the whole cap.
    [["README.md"], 400], [["docs/empty.md"], 400], [["docs/other.md"], 400], [["docs/tiny.md"], 400]
  ]);
  for (const { inventory } of starts) assert.ok(inventory.includes('src/main.js'));
  assert.equal(generated.report.calls, 4);
  assert.equal(generated.report.failedCalls, 0);
  assert.deepEqual(generated.failedDocuments, []);
});

test('extract keeps successful claims after error, invalid JSON, and timeout and applies the global cap after merging', async t => {
  const root = await repo(t, { 'README.md': text, 'docs/forward.md': text,
    'docs/fail.md': text, 'docs/invalid.md': text, 'docs/wait.md': text });
  const planned = claim({ doc: 'docs/forward.md', quote: 'Future workers run separately.', time: 'forward' });
  const executable = await fake(root, 'claude', 'documents', { responses: {
    'README.md': { claims: [claim(), claim(), claim({ doc: 'docs/fail.md', time: 'forward' })], error: 'irrelevant extra field' },
    'docs/forward.md': [planned],
    'docs/fail.md': 'fail', 'docs/invalid.md': 'invalid', 'docs/wait.md': 'wait'
  } });
  // 'docs/wait.md' never answers; the limit must still leave room for the other fake CLIs to start under load.
  const result = await extractClaims(root, { engine: 'claude', executable, maxClaims: 1, timeoutMs: 5000 });
  assert.deepEqual(result.claims.map(({ id, doc, lines }) => ({ id, doc, lines })),
    [{ id: 'c1', doc: 'docs/forward.md', lines: [3, 3] }]);
  const { failedDocuments, report } = result.generated;
  assert.deepEqual(failedDocuments.map(({ doc }) => doc), ['docs/fail.md', 'docs/invalid.md', 'docs/wait.md']);
  assert.match(failedDocuments[0].error, /authentication failed/);
  assert.match(failedDocuments[1].error, /invalid JSON/);
  assert.match(failedDocuments[2].error, /time limit/);
  assert.equal(report.calls, 5);
  assert.equal(report.failedCalls, 3);
  assert.equal(report.proposed, 4);
  assert.deepEqual(report.dropped, [{ index: 2, reason: 'claim names a different document' }]);
  assert.equal(report.duplicates, 1);
  assert.equal(report.capped, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(result.output, 'utf8')).generated.failedDocuments, failedDocuments);
});

test('extract rejects with the first document error when all calls fail', async t => {
  const root = await repo(t, { 'README.md': text, 'docs/fail.md': text });
  const executable = await fake(root, 'claude', 'documents', { responses: { 'README.md': 'invalid', 'docs/fail.md': 'fail' } });
  await assert.rejects(extractClaims(root, { engine: 'claude', executable }), /invalid JSON/);
  await assert.rejects(fs.access(path.join(root, '.architecture-assessment/claims.json')), { code: 'ENOENT' });
});

test('extract bounds overlapping calls at the default and configured concurrency', async t => {
  for (const [concurrency, limit] of [[undefined, 3], [1, 1], [4, 4]]) {
    const root = await repo(t, Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`docs/${index}.md`, text])));
    const executable = await fake(root, 'claude', 'documents', { delayMs: 250 });
    await extractClaims(root, { engine: 'claude', executable, concurrency, dryRun: true });
    let active = 0;
    let peak = 0;
    for (const { event } of await engineEvents(root)) {
      active += event === 'start' ? 1 : -1;
      peak = Math.max(peak, active);
    }
    assert.equal(active, 0);
    assert.equal(peak, limit);
  }
});

test('extract rejects invalid concurrency limits', async t => {
  const root = await repo(t, { 'README.md': text });
  const executable = await fake(root, 'claude', 'documents');
  for (const concurrency of [0, 5, 1.5]) {
    await assert.rejects(extractClaims(root, { engine: 'claude', executable, concurrency }), /concurrency.*1 to 4/i);
  }
  await assert.rejects(fs.access(path.join(root, 'engine-events.jsonl')), { code: 'ENOENT' });
});

test('extract CLI single-call mode sends all documents together and per-document mode can be forced', async t => {
  const root = await repo(t, { 'README.md': text, 'docs/other.md': text });
  const executable = await fake(root, 'claude', 'documents');
  const args = ['extract', root, '--engine', 'claude', '--executable', executable, '--dry-run'];
  const single = run(root, [...args, '--single-call', '--max-claims', '10']);
  assert.equal(single.status, 0, single.stderr);
  const { generated } = JSON.parse(single.stdout);
  assert.equal(generated.report.calls, 1);
  assert.equal(generated.report.failedCalls, 0);
  const forced = run(root, [...args, '--per-document', '--docs', 'README.md', '--max-claims', '10', '--concurrency', '1']);
  assert.equal(forced.status, 0, forced.stderr);
  const starts = (await engineEvents(root)).filter(({ event }) => event === 'start');
  assert.deepEqual(starts.map(({ docs, cap }) => [docs, cap]), [[['README.md', 'docs/other.md'], 10], [['README.md'], 10]]);
});

for (const engine of ['claude', 'codex']) test(`extract CLI writes, backs up, dry-runs and feeds intent with fake ${engine}`, async t => {
  const root = await repo(t, { 'README.md': text, 'src/main.js': 'export function main() {}\n' });
  const executable = await fake(root, engine);
  const args = ['extract', root, '--engine', engine, '--executable', executable, '--docs', 'README.md', '--model', 'fake-model'];
  let result = run(root, args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stderr.trim().split('\n'), [`Extracting with ${engine}: "README.md"`]);
  const printed = JSON.parse(result.stdout);
  const output = path.join(root, '.architecture-assessment/claims.json');
  assert.deepEqual(Object.keys(printed), ['output', 'report', 'documents']);
  assert.equal(printed.output, output);
  assert.equal(printed.report.kept, 2);
  const savedText = await fs.readFile(output, 'utf8');
  const saved = JSON.parse(savedText);
  assert.equal(saved.version, 1);
  assert.equal(saved.generated.engine, engine);
  assert.equal(saved.generated.model, 'fake-model');
  assert.ok(saved.generated.at);
  assert.equal(saved.generated.documents[0].doc, 'README.md');
  assert.equal(saved.generated.report.dropped.length, 1);
  assert.equal(saved.generated.report.unanchored, 1);
  result = run(root, args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await fs.readFile(path.join(root, '.architecture-assessment/claims.previous.json'), 'utf8'), savedText);
  result = run(root, ['intent', root, '--claims', output]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).statuses[0].anchor.line, 2);
  const dryOutput = path.join(root, 'dry.json');
  result = run(root, [...args, '--output', 'dry.json', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  const dry = JSON.parse(result.stdout);
  assert.equal(dry.output, dryOutput);
  assert.equal(dry.version, 1);
  assert.equal(dry.claims.length, 2);
  await assert.rejects(fs.access(dryOutput));
});
for (const mode of ['fail', 'invalid']) test(`extract CLI ${mode} engine leaves no output`, async t => {
  const root = await repo(t, { 'README.md': text });
  const executable = await fake(root, 'claude', mode);
  const result = run(root, ['extract', root, '--engine', 'claude', '--executable', executable]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, mode === 'fail' ? /auth|failed|exit/i : /json|invalid/i);
  await assert.rejects(fs.access(path.join(root, '.architecture-assessment/claims.json')));
});

test('concurrent extract CLI runs preserve the immediately preceding output', async t => {
  const root = await repo(t, { 'README.md': text, '.architecture-assessment/claims.json': '{}' });
  const runAsync = promisify(execFile);
  await Promise.all(['claude', 'codex'].map(async engine => {
    const executable = await fake(root, engine);
    await runAsync(process.execPath, [cli, 'extract', root, '--engine', engine, '--executable', executable, '--model', 'fake-model'],
      { cwd: root, timeout: 20000 });
  }));
  const folder = path.join(root, '.architecture-assessment');
  const files = ['claims.json', 'claims.previous.json'];
  const engines = await Promise.all(files.map(async file => JSON.parse(await fs.readFile(path.join(folder, file), 'utf8')).generated.engine));
  assert.deepEqual(engines.sort(), ['claude', 'codex']);
  const entries = await fs.readdir(folder);
  assert.ok(entries.includes('.gitignore'));
  assert.deepEqual(entries.filter(entry => entry !== '.gitignore').sort(), files);
});

test('extract engine returns a short cancellation or timeout error', async t => {
  const root = await repo(t);
  const executable = await fake(root, 'claude', 'wait');
  await assert.rejects(runEngine('claude', 'test', { executable, timeoutMs: 50 }), /time limit/);
  const controller = new AbortController();
  const pending = runEngine('claude', 'test', { executable, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /cancelled/);
});

test('VS Code extraction uses trusted workspace settings and cancellable progress', async t => {
  const extra = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(name => [`docs/${name}.md`, name]));
  const root = await repo(t, { 'README.md': text, ...extra });
  const { documents: approvedDocuments } = await discoverDocuments(root);
  const executable = await fake(root, 'claude', 'documents', { responses: {
    'README.md': [claim(), claim({ quote: 'Unstated promise' }), claim({ doc: 'unknown.md' })],
    'docs/a.md': 'fail'
  } });
  const commands = new Map();
  const messages = [];
  const errors = [];
  const warnings = [];
  const disposable = { dispose() {} };
  let cancelled = false;
  let choice;
  let onConsent;
  let progress = 0;
  const vscode = {
    ProgressLocation: { Notification: 15 },
    commands: { registerCommand: (name, command) => commands.set(name, command) },
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
      isTrusted: true,
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable,
      getConfiguration: () => ({ get: name => ({ claimsEngine: 'claude', claudeExecutable: executable })[name] })
    },
    window: {
      showErrorMessage: message => errors.push(message),
      showInformationMessage: message => messages.push(message),
      async showWarningMessage(message, options, ...buttons) {
        warnings.push({ message, options, buttons });
        if (choice === 'Extract') await onConsent?.();
        return choice;
      },
      withProgress(options, run) {
        progress++;
        assert.equal(options.location, vscode.ProgressLocation.Notification);
        assert.equal(options.cancellable, true);
        return run({ report: ({ message }) => assert.match(message, /claude is reading \d+ documents? in the background · \d+ s/) }, { isCancellationRequested: cancelled, onCancellationRequested: () => disposable });
      }
    }
  };
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? vscode : load.call(this, id, ...args); };
  try {
    require('../src/extension.cjs').activate({ subscriptions: [] });
  } finally {
    Module._load = load;
  }
  const extract = commands.get('architectureAssessment.extractClaims');
  const output = path.join(root, '.architecture-assessment/claims.json');
  vscode.workspace.isTrusted = false;
  await extract();
  assert.match(errors.pop(), /trust the workspace/i);
  assert.equal(warnings.length, 0);
  vscode.workspace.isTrusted = true;
  await extract();
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
  assert.equal(progress, 0);
  const [warning] = warnings;
  assert.equal(warning.options.modal, true);
  assert.deepEqual(warning.buttons, ['Extract']);
  const disclosure = [warning.message, warning.options.detail].join('\n');
  assert.match(disclosure, /claude/);
  assert.match(disclosure, /6 documents/);
  assert.match(disclosure, /6 requests to claude/);
  assert.ok(disclosure.includes((approvedDocuments.reduce((sum, doc) => sum + doc.bytes, 0) / 1000).toFixed(1) + ' KB'));
  for (const { doc } of approvedDocuments.slice(0, 5)) assert.ok(disclosure.includes(doc), doc);
  assert.ok(!disclosure.includes(approvedDocuments[5].doc));
  assert.match(disclosure, /\+1 more/);
  assert.match(disclosure, /These documents are sent to claude to extract claims\. Code is not sent; the file list is\./);
  choice = 'Extract';
  cancelled = true;
  await extract();
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
  cancelled = false;
  onConsent = () => fs.writeFile(path.join(root, 'README.md'), 'Changed after the consent prompt opened.');
  await extract();
  const { generated } = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(generated.engine, 'claude');
  assert.deepEqual(generated.documents, approvedDocuments.map(({ doc, sha256, bytes }) => ({ doc, sha256, bytes })));
  assert.equal(warnings.length, 3);
  assert.match(messages[0], /Kept 2 of 3 proposed intent claims/);
  assert.match(messages[0], /1 document failed/);
  assert.deepEqual(errors, []);
});

test('review 2026-11-22: empty quotes are dropped, malformed hash operands are downgraded', () => {
  const { claims, report } = normalizeClaims({ claims: [
    claim({ quote: '   ' }),
    claim({ predicate: { op: 'defines', args: ['src#old/main.js', 'run'] } }),
    claim({ quote: 'Future workers run separately.', predicate: { op: 'exists', args: ['src/main.js#'] } }),
  ] }, { documents, maxClaims: 60 });
  assert.deepEqual(report.dropped, [{ index: 0, reason: 'quote is empty' }]);
  assert.deepEqual(claims.map(c => c.kind), ['descriptive', 'descriptive']);
});

test('review 2026-11-22: a repeated sentence anchors each claim to its own occurrence and the checker agrees', async t => {
  const twice = '# A\nThe store keeps\nall rows.\n# B\nThe store keeps\nall rows.\n';
  const docs = [{ doc: 'README.md', text: twice }];
  const { claims } = normalizeClaims({ claims: [
    claim({ quote: 'The store keeps all rows.', predicate: { op: 'exists', args: ['src/a.js'] } }),
    claim({ quote: 'The store keeps all rows.', predicate: { op: 'exists', args: ['src/b.js'] } }),
  ] }, { documents: docs, maxClaims: 60 });
  assert.deepEqual(claims.map(c => c.lines), [[2, 3], [5, 6]]);
  const root = await repo(t, { 'README.md': twice, 'src/a.js': '', 'src/b.js': '' });
  spawnSync('git', ['init', '-q'], { cwd: root });
  const graph = await snapshot(root, { loadFocus: false });
  const statuses = await checkAnchoredClaims(root, graph, claims);
  assert.deepEqual(statuses.map(s => s.lines), [[2, 3], [5, 6]]);
});

test('review 2026-11-22: a failed final rename keeps both the output and the older backup', async t => {
  const root = await repo(t, { '.architecture-assessment/claims.json': 'current', '.architecture-assessment/claims.previous.json': 'older' });
  const folder = path.join(root, '.architecture-assessment');
  const output = path.join(folder, 'claims.json');
  const fsp = require('node:fs/promises');
  const rename = fsp.rename;
  fsp.rename = async (from, to) => {
    if (to === output) throw Object.assign(new Error('injected'), { code: 'EIO' });
    return rename(from, to);
  };
  t.after(() => { fsp.rename = rename; });
  const { writeClaims } = require('../src/extract.cjs');
  await assert.rejects(writeClaims(output, { claims: [] }), /injected/);
  fsp.rename = rename;
  assert.equal(await fs.readFile(output, 'utf8'), 'current');
  assert.equal(await fs.readFile(path.join(folder, 'claims.previous.json'), 'utf8'), 'older');
});

test('discovery keeps the 15 highest-priority documents by default; explicit --docs are never capped', async t => {
  const files = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`docs/p${String(index).padStart(2, '0')}.md`, 'x']));
  files['CONTRIBUTING.md'] = 'contrib';
  const root = await repo(t, files);
  const found = await discoverDocuments(root, {});
  assert.equal(found.documents.length, 15);
  assert.equal(found.documents[0].doc, 'CONTRIBUTING.md');
  assert.deepEqual(found.skippedDocuments, ['docs/p14.md', 'docs/p15.md', 'docs/p16.md', 'docs/p17.md', 'docs/p18.md', 'docs/p19.md']);
  assert.equal((await discoverDocuments(root, { maxDocuments: 3 })).documents.length, 3);
  const explicit = Object.keys(files).filter(name => name.startsWith('docs/'));
  assert.equal((await discoverDocuments(root, { docs: explicit })).documents.length, 20);
});
