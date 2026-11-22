const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { SELECTION } = require('./snapshot.cjs');

function selectionPayload(graph, ids) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const selected = [];
  for (const id of new Set(ids)) {
    const node = nodes.get(id);
    if (!node) continue;
    const { label, file, line } = node;
    selected.push({ id, label, file, line });
    if (selected.length === 50) break;
  }
  return { fingerprint: graph.fingerprint, nodes: selected };
}

async function writeSelection(root, payload) {
  const target = path.join(root, SELECTION);
  const parent = path.dirname(target);
  if (payload.nodes.length) {
    await fs.mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
  try {
    if (await fs.realpath(parent) !== parent || !(await fs.lstat(parent)).isDirectory()) {
      throw new Error('The selection folder must be inside the workspace and cannot be a symlink.');
    }
  } catch (error) {
    if (error.code === 'ENOENT' && !payload.nodes.length) return;
    throw error;
  }
  if (!payload.nodes.length) {
    await fs.rm(target, { force: true });
    return;
  }
  const temporary = path.join(parent, '.selection-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(payload) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function turnOverlay(turn, graph) {
  if (!turn) return null;
  const { index, endedAt, fingerprint, attribution } = turn;
  const entries = ['added', 'changed', 'removed'].flatMap(change =>
    (turn[change] ?? []).map(node => ({ node, change })));
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  for (const { node } of entries) nodes.set(node.id, node);
  const affected = new Map(entries.map(({ node }) => [node.id, new Set()]));
  const sources = new Set(['agent', 'human', 'mixed', 'unconfirmed']);
  const files = Object.entries(attribution ?? {}).flatMap(([file, record]) => sources.has(record?.source)
    ? [{ file, source: record.source, ambiguous: record.ambiguous === true }] : []);
  const byFile = new Map(files.map(entry => [entry.file, entry]));
  for (const { node } of entries) {
    const record = byFile.get(node.file);
    if (!record) continue;
    const seen = new Set();
    for (let id = node.id; nodes.has(id) && !seen.has(id); id = nodes.get(id).parent) {
      seen.add(id);
      affected.get(id)?.add(record);
    }
  }
  return { index, endedAt, fingerprint, files, nodes: entries.map(({ node, change }) => {
    const records = [...affected.get(node.id)];
    const observed = new Set(records.map(record => record.source));
    const mixed = observed.has('mixed') || (observed.has('agent') && observed.has('human'));
    const source = mixed ? 'mixed' : observed.size === 1 ? records[0].source : 'unconfirmed';
    return { node, change, source, ambiguous: records.some(record => record.ambiguous) };
  }) };
}

function intentLabel(status, claim) {
  const { value, reason } = status;
  const forward = (status.time === undefined ? claim.time : status.time) === 'forward';
  const partial = reason?.includes('location only');
  if (value === 'holds' && reason?.startsWith('partial: ')) return forward
    ? 'PLANNED, PARTIALLY VERIFIED' : 'HOLDS (partial claim)';
  if (value === 'holds' && forward) return partial
    ? 'PLANNED, ARTIFACT EXISTS (plan itself not verified)'
    : 'PLANNED, NOW BUILT (document out of date)';
  if (value === 'not built' || value === 'contradicted') return forward
    ? 'OPEN WORK (planned, not built yet)' : 'MISMATCH (' + value + ')';
  if (value === 'holds' && partial) return 'HOLDS (location only, behaviour unchecked)';
  return value.toUpperCase();
}

function groupIntentClaims({ claims, statuses }) {
  const byId = new Map(claims.map(claim => [claim.id, claim]));
  const groups = new Map(['contradicted', 'not built', 'holds', 'unchecked', 'pending'].map(value => [value, []]));
  for (const status of statuses) {
    const claim = byId.get(status.claimId);
    const group = groups.get(status.value);
    if (!claim || !group) continue;
    const line = status.unanchored ? undefined : (status.anchor?.line ?? claim.lines?.[0]);
    group.push({ ...status, id: claim.id, doc: claim.doc, quote: claim.quote, predicate: claim.predicate,
      label: intentLabel(status, claim), line: Number.isSafeInteger(line) && line > 0 ? line : undefined });
  }
  return [...groups].filter(([, items]) => items.length).map(([value, items]) => ({
    value, claims: items.sort((a, b) => Number(b.time === 'forward') - Number(a.time === 'forward') ||
      (a.doc < b.doc ? -1 : a.doc > b.doc ? 1 : 0))
  }));
}

module.exports = { selectionPayload, writeSelection, turnOverlay, intentLabel, groupIntentClaims };
