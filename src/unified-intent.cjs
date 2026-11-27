'use strict';

const { claimPathOperands } = require('./intent.cjs');
const { localFile, localPath, snapshot } = require('./snapshot.cjs');
const { CLAIMS, readCurrentIntent } = require('./turns.cjs');

function documentKind(doc) {
  const segments = (typeof doc === 'string' ? doc : '').toLowerCase().split('/');
  const file = segments.pop();
  if (segments.includes('decisions') || segments.includes('adr') || /^(adr|dr)-/.test(file)) return 'decision';
  if (segments.includes('requirements')) return 'requirement';
  if (['agents.md', 'claude.md', '.cursorrules'].includes(file)) return 'agent-rules';
  if (segments.includes('plans') || segments.includes('specs') || /^(spec|plan).*\.md$/.test(file)) return 'plan/spec';
  return 'other';
}

function claimEntry(claim, status) {
  const quote = String(claim.quote ?? claim.text ?? '').replace(/\s+/gu, ' ').trim();
  const entry = {
    claimId: claim.id, quote: quote.length > 200 ? quote.slice(0, 199).trimEnd() + '…' : quote,
    doc: typeof claim.doc === 'string' ? claim.doc : undefined, lines: status.lines ?? claim.lines, docKind: documentKind(claim.doc),
    kind: claim.kind, time: status.time ?? claim.time ?? 'current', status: status.value, reason: status.reason
  };
  if (status.unanchored) entry.unanchored = true;
  if (typeof status.stale === 'boolean') entry.stale = status.stale;
  return entry;
}

function attributeClaims(unified, intent) {
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  const depths = new Map();
  function depth(node) {
    if (!depths.has(node.id)) depths.set(node.id, nodes.has(node.parent) ? 1 + depth(nodes.get(node.parent)) : 0);
    return depths.get(node.id);
  }
  const index = new Map();
  for (const node of nodes.values()) {
    if (node.revisionSide === 'base') continue;
    depth(node);
    for (const file of (node.files ?? []).filter(localPath)) {
      for (let key = file; key; key = key.slice(0, key.lastIndexOf('/', key.length - 2) + 1)) {
        if (!index.has(key)) index.set(key, new Set());
        index.get(key).add(node.id);
      }
    }
  }

  function operandBoxes(operand, separator) {
    if (index.has(operand)) return index.get(operand);
    // Try exact paths first because repository filenames can contain a symbol separator.
    if (separator === '::') return index.get(operand.split('::', 1)[0]) ?? [];
    if (separator === '#') {
      for (let end = operand.lastIndexOf('#'); end > 0; end = operand.lastIndexOf('#', end - 1)) {
        if (index.has(operand.slice(0, end))) return index.get(operand.slice(0, end));
      }
    }
    return [];
  }

  function evidencePaths(evidence) {
    if (index.has(evidence)) return [evidence];
    return evidence.replace(/^checked: /u, '').split(' -> ').map(path =>
      index.has(path) ? path : path.replace(/:\d+(?:: .*)?$|: .*$| scripts\..+$/u, ''));
  }

  const byBox = new Map();
  const statuses = new Map(intent.statuses.map(status => [status.claimId, status]));
  for (const claim of intent.claims) {
    const status = statuses.get(claim.id);
    if (!status) continue;
    const matches = new Map();
    const operandReason = status.operandReason ?? status.reason;
    if (operandReason !== 'no predicate' && operandReason !== 'ambiguous bare name' &&
        !operandReason?.startsWith('two readings: ')) {
      for (const { operand, separator } of claimPathOperands(claim, status.resolvedArgs)) {
        for (const id of operandBoxes(operand, separator)) matches.set(id, 'operand');
      }
    }
    for (const item of status.evidence ?? []) {
      if (typeof item !== 'string') continue;
      for (const path of evidencePaths(item)) {
        for (const id of index.get(path) ?? []) if (!matches.has(id)) matches.set(id, 'evidence');
      }
    }
    const entry = claimEntry(claim, status);
    const deepest = [...matches].sort(([a], [b]) => depths.get(b) - depths.get(a) || a.localeCompare(b, 'en', { numeric: true }));
    for (const [id, linkedBy] of deepest.slice(0, 5)) {
      if (!byBox.has(id)) byBox.set(id, []);
      byBox.get(id).push({ ...entry, linkedBy });
    }
  }
  return byBox;
}

function projectIntent(unified, intent) {
  if (!intent.available) return;
  const byBox = attributeClaims(unified, intent);
  const linked = new Set([...byBox.values()].flatMap(entries => entries.map(entry => entry.claimId)));
  const claims = new Map(intent.claims.map(claim => [claim.id, claim]));
  const totals = { holds: 0, contradicted: 0, 'not built': 0, unchecked: 0, pending: 0 };
  const unlinked = [];
  let unlinkedCount = 0;
  for (const status of intent.statuses) {
    const claim = claims.get(status.claimId);
    if (!claim) continue;
    totals[status.value]++;
    if (linked.has(claim.id)) continue;
    unlinkedCount++;
    if (unlinked.length < 20) unlinked.push(claimEntry(claim, status));
  }
  return { byBox: Object.fromEntries(byBox), totals, unlinked, linkedCount: linked.size, unlinkedCount };
}

async function loadUnifiedIntent(root, unified, options) {
  if (!await localFile(root, CLAIMS)) return;
  const graph = await snapshot(root, { ...options, loadFocus: false });
  return projectIntent(unified, await readCurrentIntent(root, graph));
}

module.exports = { attributeClaims, documentKind, projectIntent, loadUnifiedIntent };
