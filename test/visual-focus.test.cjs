const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HISTORY_VIEW, historyFingerprint, historyFocus, publishFocus } = require('../src/visual-focus.cjs');

test('publishes a visual answer only for the exact historical comparison', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'architecture-history-focus-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const graph = { revision: head, history: { head, base }, nodes: [{ id: 'node' }], edges: [] };
  const draft = path.join(root, 'draft.json');
  const answer = { title: 'Agent explanation', summary: 'Evidence from the selected commit.', nodes: ['node'] };
  await fs.writeFile(draft, JSON.stringify({ version: 1, ...answer }));
  await assert.rejects(publishFocus(root, graph, draft), /fingerprint/);
  await fs.writeFile(draft, JSON.stringify({ version: 1, fingerprint: historyFingerprint(graph), ...answer }));
  assert.deepEqual(await publishFocus(root, graph, draft), { focus: HISTORY_VIEW, nodes: 1 });
  assert.deepEqual(await historyFocus(root, graph), answer);
  assert.equal(await historyFocus(root, { ...graph, history: { head, base: 'c'.repeat(40) } }), undefined);
  assert.equal(await historyFocus(root, { ...graph, nodes: [{ id: 'other' }] }), undefined);
});
