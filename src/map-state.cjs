const fs = require('node:fs/promises');
const path = require('node:path');
const { ensureAssessmentIgnored, assessmentTemporary } = require('./repository-hygiene.cjs');
const { qualifiedName } = require('./intent.cjs');
const { OPERATIONS, textOperands } = require('./intent-text.cjs');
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
  await ensureAssessmentIgnored(parent);
  if (!payload.nodes.length) {
    await fs.rm(target, { force: true });
    return;
  }
  const temporary = assessmentTemporary(parent, 'selection');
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

const BUILT_PLAN = 'PLANNED, NOW BUILT (document out of date)';
const PLAN_ARTIFACT = 'PLANNED, ARTIFACT EXISTS (plan itself not verified)';
const OPEN_WORK = 'OPEN WORK (planned, not built yet)';
const INTENT_GROUPS = ['mismatch', 'outdated', 'open-plans', 're-read', 'holds', 'unchecked'];

function intentLabel(status, claim) {
  const { value, reason } = status;
  const forward = (status.time === undefined ? claim.time : status.time) === 'forward';
  const partial = reason?.includes('location only');
  const partialCheck = reason?.startsWith('partial: ') ||
    (claim.scope === 'part' && OPERATIONS.has(claim.predicate?.op));
  if (value === 'holds' && partialCheck) return forward
    ? 'PLANNED, PARTIALLY VERIFIED' : 'HOLDS (partial claim)';
  if (value === 'holds' && forward) return partial
    ? PLAN_ARTIFACT
    : BUILT_PLAN;
  if (value === 'not built' || value === 'contradicted') return forward
    ? OPEN_WORK : 'MISMATCH (' + value + ')';
  if (value === 'holds' && partial) return 'HOLDS (location only, behaviour unchecked)';
  return value.toUpperCase();
}

function intentGroup(status, label) {
  if (status.value === 'contradicted' || status.value === 'not built') {
    return label === OPEN_WORK ? 'open-plans' : 'mismatch';
  }
  if (label === BUILT_PLAN || label === PLAN_ARTIFACT) return 'outdated';
  if (status.stale === true) return 're-read';
  return status.value === 'holds' ? 'holds' : 'unchecked';
}

function needsAttention(group) {
  return group === 'mismatch' || group === 'outdated';
}

function intentLine(claim, status) {
  const line = status.anchor?.line ?? status.lines?.[0] ?? claim.line ?? claim.lines?.[0];
  if (!status.unanchored && Number.isSafeInteger(line) && line > 0) return line;
}

function intentFixPrompt(claim, status) {
  if (!status) return;
  const label = intentLabel(status, claim);
  const group = intentGroup(status, label);
  if (!needsAttention(group)) return;
  const line = intentLine(claim, status);
  const location = claim.doc && (line === undefined ? claim.doc : `${claim.doc}:${line}`);
  const { op, args } = claim.predicate ?? {};
  return [
    location && claim.quote && `The project document ${location} says: "${claim.quote}".`,
    op && Array.isArray(args) && `The architecture check ${op}(${args.join(', ')}) returned ${label}.`,
    status.evidence?.length && `Evidence: ${status.evidence.join('; ')}`,
    status.hints?.length && `Hints: ${status.hints.join('; ')}`,
    group === 'outdated'
      ? 'Update the project document to reflect the verified state of the code. Explain what changed in the document and why.'
      : 'Decide whether the document or the code is out of date. Make the smaller correct change to one of them, explain which and why, and do not change anything else.'
  ].filter(Boolean).join('\n');
}

function intentNodeLookup(graph) {
  const files = new Map();
  const components = new Map();
  const symbols = new Map();
  for (const node of graph?.nodes ?? []) {
    if (node.kind === 'file') files.set(node.file, node.id);
    if (node.kind === 'component') components.set(node.id.slice('component:'.length) + '/', node.id);
    if (['function', 'class', 'method'].includes(node.kind)) symbols.set(`${node.file}#${qualifiedName(node)}`, node.id);
  }
  return predicate => {
    const { op, args } = predicate ?? {};
    if (!Array.isArray(args)) return;
    if (op === 'defines') return symbols.get(args.join('#')) ?? files.get(args[0]);
    const operands = OPERATIONS.has(op) ? textOperands(predicate) : args;
    for (const operand of operands) {
      if (typeof operand !== 'string') continue;
      const id = files.get(operand) ?? symbols.get(operand) ?? components.get(operand);
      if (id) return id;
      if (operand.endsWith('/')) {
        const file = [...files.keys()].find(file => file.startsWith(operand));
        if (file) return files.get(file);
      }
    }
  };
}

function groupIntentClaims({ claims, statuses, graph }) {
  const byId = new Map(claims.map(claim => [claim.id, claim]));
  const findMapNode = intentNodeLookup(graph);
  const groups = new Map(INTENT_GROUPS.map(value => [value, []]));
  for (const status of statuses) {
    const claim = byId.get(status.claimId);
    if (!claim) continue;
    const label = intentLabel(status, claim);
    const group = intentGroup(status, label);
    const attention = needsAttention(group);
    const showOnMap = attention || group === 'open-plans' || group === 're-read';
    groups.get(group).push({ ...status, time: status.time === undefined ? claim.time : status.time,
      id: claim.id, doc: claim.doc, quote: claim.quote, scope: claim.scope, predicate: claim.predicate,
      label, line: intentLine(claim, status), needsAttention: attention,
      mapNode: showOnMap ? findMapNode(status.resolvedArgs
        ? { ...claim.predicate, args: status.resolvedArgs } : claim.predicate) : undefined });
  }
  return [...groups].filter(([, items]) => items.length).map(([value, items]) => ({
    value, claims: items.sort((a, b) => Number(b.time === 'forward') - Number(a.time === 'forward') ||
      (a.doc < b.doc ? -1 : a.doc > b.doc ? 1 : 0))
  }));
}

module.exports = { selectionPayload, writeSelection, turnOverlay, intentLabel, intentFixPrompt, groupIntentClaims };
