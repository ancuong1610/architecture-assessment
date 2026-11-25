'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { localGit } = require('../src/architecture-history.cjs');
const { summaryInput, validateSummary, summariseWithEngine, waitForAgentSummary } = require('../src/branch-summary.cjs');
const { createCompareRepo, EXPECTED } = require('./fixtures/git-compare.cjs');

const id = 'box:api';
const flow = { from: id, to: 'box:db', kind: 'db', label: 'Writes records', status: 'added', evidence: { base: [], head: [] } };
const flowRef = `${id}->box:db:db`;
const compare = {
  branch: 'refs/heads/feature', base: 'a'.repeat(40), head: 'b'.repeat(40),
  diff: { boxes: [
    { id, title: 'API', status: 'changed', files: [{ path: 'api.js' }], kinds: ['code'],
      behaviours: { added: [{ text: 'writes records', test: 'api.test.js::writes records' }],
        removed: [{ text: 'stores drafts', test: 'api.test.js::stores drafts' }] } },
    { id: 'box:unchanged', status: 'unchanged' }
  ], flows: [flow] }
};

test('summary validation drops sentences with empty or unknown refs and trims to five', () => {
  const proposed = [
    { text: 'Unknown', refs: [id, 'box:unknown'] }, { text: 'No refs', refs: [] },
    { text: 'Unchanged box', refs: ['box:unchanged'] },
    { text: '\u0001\u202e' + '🚀'.repeat(301), refs: [flowRef, flowRef] },
    ...Array.from({ length: 6 }, (_, i) => ({ text: `Sentence ${i}`, refs: [id] }))
  ];
  const { sentences, dropped } = validateSummary({ sentences: proposed }, compare);
  assert.equal(sentences.length, 5);
  assert.equal(dropped, proposed.length - 5);
  assert.deepEqual(sentences[0], { text: '🚀'.repeat(300), refs: [flowRef], ai: true });
  assert.equal(sentences[4].text, 'Sentence 3');
  assert.ok(sentences.every(sentence => sentence.ai === true));
});

test('declined consent never calls the runner', async () => {
  for (const approval of [false, undefined, 'yes']) {
    const result = await summariseWithEngine(compare, { engine: 'codex',
      onConsent: request => {
        assert.deepEqual(Object.keys(request), ['engine', 'bytes', 'includesCode']);
        assert.equal(request.engine, 'codex');
        assert.equal(request.includesCode, false);
        return approval;
      },
      run: () => assert.fail('declining consent must never call runEngine') });
    assert.equal(result, undefined);
  }
});

test('semantic summary omits hunks by default and includes changed test names and up to 50 subjects', async () => {
  const commits = Array.from({ length: 55 }, (_, i) => `Commit ${i}`);
  const input = await summaryInput(compare, { commits });
  assert.equal(input.boxes[0].title, 'API');
  assert.equal(input.boxes.length, 1);
  assert.equal(input.flows[0].key, flowRef);
  assert.deepEqual(input.tests, { added: ['writes records'], removed: ['stores drafts'] });
  assert.deepEqual(input.commits, commits.slice(0, 50));
  assert.ok(!Object.hasOwn(input, 'code'));
  let bytes;
  const result = await summariseWithEngine(compare, { engine: 'claude', includeCode: false, commits,
    onConsent: request => { bytes = request.bytes; return true; },
    run: (engine, prompt, options) => {
      assert.equal(engine, 'claude');
      assert.equal(bytes, Buffer.byteLength(prompt));
      assert.doesNotMatch(prompt, /Git diff excerpts|diff --git|@@/);
      assert.match(prompt, /writes records/);
      assert.deepEqual(options.schema.required, ['sentences']);
      return { sentences: [{ text: 'Adds record writes.', refs: [flowRef] }] };
    }
  });
  assert.deepEqual(result, { sentences: [{ text: 'Adds record writes.', refs: [flowRef], ai: true }], dropped: 0 });
});

test('opted-in code is limited to selected committed file hunks and 6 KiB', async t => {
  const { root, commits } = await createCompareRepo(t);
  await localGit(root, ['switch', '-c', 'excerpt', EXPECTED.a.branch]);
  await fs.writeFile(path.join(root, 'large.js'), 'export const value = "' + 'é'.repeat(7000) + '";\n');
  await localGit(root, ['add', '--', 'large.js']);
  await localGit(root, ['-c', 'commit.gpgSign=false', 'commit', '-m', 'Add large source file']);
  const head = (await localGit(root, ['rev-parse', 'HEAD'])).trim();
  const input = await summaryInput({ ...compare, base: commits.main, head, files: [{ path: 'large.js' }] },
    { includeCode: true, root });
  assert.match(input.code, /\n@@ /);
  assert.match(input.code, /\+export const value/);
  assert.doesNotMatch(input.code, /bookings|�/);
  assert.ok(Buffer.byteLength(input.code) > 6000 && Buffer.byteLength(input.code) <= 6144);
});

test('agent polling expires at five minutes and ignores artifacts from an earlier comparison', async () => {
  const started = 1000;
  let time = started;
  let polls = 0;
  const timings = { started, now: () => time, sleep: async ms => { time += ms; } };
  const old = { branch: compare.branch, base: compare.base, head: compare.head, comparedAt: started - 1,
    sentences: [{ text: 'Old summary.', refs: [id] }] };
  const timeout = await waitForAgentSummary('/fixture', compare, { ...timings, read: async () => { polls++; return old; } });
  assert.equal(timeout, undefined);
  assert.equal(time - started, 5 * 60 * 1000);
  assert.equal(polls, 300);
  time = started;
  const ready = await waitForAgentSummary('/fixture', compare, { ...timings, read: async () => ({ ...old, comparedAt: time }) });
  assert.equal(ready.sentences[0].ai, true);
});
