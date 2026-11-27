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
  const lines = status.lines ?? (status.anchor?.line ? [status.anchor.line] : claim.lines);
  const entry = {
    claimId: claim.id, quote: quote.length > 200 ? quote.slice(0, 199).trimEnd() + '…' : quote,
    doc: typeof claim.doc === 'string' ? claim.doc : undefined, lines, docKind: documentKind(claim.doc),
    kind: claim.kind, time: status.time ?? claim.time ?? 'current', status: status.value, reason: status.reason
  };
  if (status.unanchored || status.anchor === null || !localPath(entry.doc) ||
      !Number.isSafeInteger(lines?.[0]) || lines[0] < 1) entry.unanchored = true;
  if (typeof status.stale === 'boolean') entry.stale = status.stale;
  return entry;
}

function addMember(index, key, member) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(member);
}

function evidenceLocation(value, knownFile) {
  if (knownFile(value)) return { file: value };
  // Match the longest known file path, since repository filenames can contain colons.
  for (let end = value.lastIndexOf(':'); end > 0; end = value.lastIndexOf(':', end - 1)) {
    const file = value.slice(0, end);
    if (!knownFile(file)) continue;
    const suffix = value.slice(end + 1);
    const line = Number(suffix.match(/^(\d+)(?:: |$)/u)?.[1]);
    if (Number.isSafeInteger(line) && line > 0) return { file, line };
    if (suffix.startsWith(' ')) return { file };
  }
  const manifest = value.replace(/ scripts\..+$/u, '');
  if (knownFile(manifest)) return { file: manifest };
}

function attributeClaims(unified, intent, analysis = unified.intentAnalysis) {
  const nodes = new Map(unified.nodes.filter(node => node.revisionSide !== 'base').map(node => [node.id, node]));
  const lineages = new Map();
  function lineage(id) {
    if (!nodes.has(id)) return [];
    if (!lineages.has(id)) lineages.set(id, [id, ...lineage(nodes.get(id).parent)]);
    return lineages.get(id);
  }
  const byDepth = (a, b) => lineage(b).length - lineage(a).length || a.localeCompare(b, 'en', { numeric: true });
  const files = new Map();
  const methods = new Map();
  for (const node of nodes.values()) {
    for (const file of (node.files ?? []).filter(localPath)) addMember(files, file, node.id);
    for (const method of node.methods ?? []) addMember(methods, method, node.id);
  }
  const folders = new Map();
  for (const file of new Set([...files.keys(), ...(analysis?.files.keys() ?? [])])) {
    for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
      addMember(folders, file.slice(0, end + 1), file);
    }
  }
  const knownFile = file => files.has(file) || analysis?.files.has(file);
  const fileOwners = file => [...(files.get(file) ?? [])];
  const methodsIn = file => (analysis?.files.get(file)?.methods ?? []).map(id => analysis.methods.get(id));

  function folderScope(folder) {
    const paths = folders.get(folder);
    if (!paths) return;
    let candidates;
    for (const file of paths) {
      const covering = new Set(fileOwners(file).flatMap(lineage));
      candidates = candidates ? candidates.filter(id => covering.has(id)) : [...covering];
      if (!candidates.length) return;
    }
    return candidates.sort(byDepth)[0];
  }

  function fileScope(file) {
    const owners = fileOwners(file);
    const ancestors = new Set(owners.flatMap(id => lineage(id).slice(1)));
    const [first, ...rest] = owners.filter(id => !ancestors.has(id)).map(lineage);
    return first?.find(id => rest.every(chain => chain.includes(id)));
  }

  function methodOwner(method) {
    const owner = analysis.ownerOfMethod(method.id);
    if (owner && nodes.has('cb:' + owner)) return 'cb:' + owner;
    // A runtime box can absorb the component that originally contained the method.
    return [...(methods.get(method.id) ?? [])].sort(byDepth)[0];
  }

  function symbolOwner(file, name) {
    const candidates = methodsIn(file);
    const exact = candidates.find(method => method.qualifiedName === name);
    if (exact) return methodOwner(exact);
    // CodeBoarding qualifies names with the module, while claim operands are relative to the file.
    const module = file.replace(/\.[^./]+$/u, '').replaceAll('/', '.');
    const inModule = candidates.find(method => method.qualifiedName === module + '.' + name);
    if (inModule) return methodOwner(inModule);
    const matches = candidates.filter(method => method.qualifiedName.endsWith('.' + name));
    if (matches.length === 1) return methodOwner(matches[0]);
  }

  function symbolOperand(operand, separator) {
    for (let end = operand.lastIndexOf(separator); end > 0; end = operand.lastIndexOf(separator, end - 1)) {
      const file = operand.slice(0, end);
      if (!knownFile(file)) continue;
      const name = operand.slice(end + separator.length);
      return symbolOwner(file, separator === '::' ? name.replaceAll('::', '.') : name);
    }
  }

  function evidenceLineOwner(file, line) {
    const candidates = methodsIn(file).filter(method => method.start <= line && line <= method.end)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start) || b.start - a.start ||
        a.id.localeCompare(b.id, 'en', { numeric: true }));
    return (candidates[0] && methodOwner(candidates[0])) ?? fileScope(file);
  }

  const byBox = new Map();
  const statuses = new Map(intent.statuses.map(status => [status.claimId, status]));
  for (const claim of intent.claims) {
    const status = statuses.get(claim.id);
    if (!status) continue;
    const matches = new Map();
    const add = (id, basis) => { if (id) addMember(matches, id, basis); };
    const operandReason = status.operandReason ?? status.reason;
    if (operandReason !== 'no predicate' && operandReason !== 'ambiguous bare name' &&
        !operandReason?.startsWith('two readings: ')) {
      const args = status.resolvedArgs ?? claim.predicate?.args;
      for (const { operand, separator } of claimPathOperands(claim, args)) {
        if (claim.predicate.op === 'defines') add(symbolOwner(operand, args[1]), 'symbol');
        else if (operand.endsWith('/')) add(folderScope(operand), 'folder');
        // Try exact paths first because repository filenames can contain a symbol separator.
        else if (knownFile(operand)) for (const id of fileOwners(operand)) add(id, 'file');
        else if (separator) add(symbolOperand(operand, separator), 'symbol');
      }
    }
    for (const item of status.evidence ?? []) {
      if (typeof item !== 'string') continue;
      const text = knownFile(item) ? item : item.replace(/^checked: /u, '');
      for (const value of knownFile(text) ? [text] : text.split(' -> ')) {
        const location = evidenceLocation(value, knownFile);
        if (!location) continue;
        const { file, line } = location;
        if (line) add(evidenceLineOwner(file, line), 'evidence line');
        else add(fileScope(file), 'evidence file');
      }
    }
    const entry = claimEntry(claim, status);
    const evidencePriority = basis => basis.has('evidence line') ? 2 : basis.has('evidence file') ? 1 : 0;
    const ranked = [...matches].sort(([a, basisA], [b, basisB]) =>
      evidencePriority(basisB) - evidencePriority(basisA) || byDepth(a, b));
    for (const [id, basis] of ranked.slice(0, 5)) {
      if (!byBox.has(id)) byBox.set(id, []);
      const linkedBy = [...basis].some(value => ['file', 'folder', 'symbol'].includes(value)) ? 'operand' : 'evidence';
      byBox.get(id).push({ ...entry, linkedBy, attribution: [...basis] });
    }
  }
  return byBox;
}

function projectIntent(unified, intent, analysis) {
  if (!intent.available) return;
  const byBox = attributeClaims(unified, intent, analysis);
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
