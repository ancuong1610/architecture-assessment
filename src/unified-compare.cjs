'use strict';

const path = require('node:path');
const { localGit, changedLines } = require('./architecture-history.cjs');
const { changedFilesFromNameStatus } = require('./model-diff.cjs');
const { testFile } = require('./system-facts.cjs');
const { localPath } = require('./snapshot.cjs');
const { modelAt } = require('./model-at.cjs');
const { analysisAt, healthAt } = require('./cb-at-commit.cjs');
const { diffAnalyses, descendantStatus, rollupStatus, gitEvidence, callEvidence, evidenceChange, hasLine } =
  require('./cb-compare.cjs');
const { composeUnified, rankComponentFiles, parseManifest } = require('./unified-model.cjs');

function mergedStatus(first, second) {
  if (first === 'unchanged') return second;
  if (second === 'unchanged' || first === second) return first;
  if (first === 'runtime-unavailable' || second === 'runtime-unavailable') {
    const other = first === 'runtime-unavailable' ? second : first;
    return other === 'content-unknown' ? 'runtime-unavailable' : other;
  }
  if (first === 'content-unknown') return second;
  if (second === 'content-unknown') return first;
  if (first === 'regrouped') return second;
  if (second === 'regrouped') return first;
  return 'modified';
}

const runtimePrefix = 'box:@runtime/';
const runtimeState = model =>
  model?.meta?.runtimeDetected === true ? 'detected' : model?.meta?.runtimeDetected === false ? 'not-detected' : 'unavailable';
const memberKey = (from, to, kind) => JSON.stringify([from, to, kind]);

function runtimeChange(model, node, status, side) {
  const original = model.nodes.find(value => value.id === node.id);
  const unit = node.id.slice(runtimePrefix.length);
  const files = new Set(original?.runtimeEvidence ?? []);
  // Older skeletons persist the establishing files and commit facts separately.
  // Only use a fact when both the establishing file and the detector's identity agree.
  const located = site => localPath(site.file) && hasLine(site);
  function knownFact(fact) {
    if (!files.has(fact.file) || !located(fact)) return false;
    if (node.kind === 'service') {
      return fact.kind === 'route' && fact.unit === unit && fact.detail !== 'UI' ||
        fact.kind === 'compose' && fact.detail?.type === 'build' && fact.target === unit;
    }
    if (node.kind !== 'store' && node.kind !== 'external') return false;
    if (fact.kind === 'compose' && fact.detail?.type === 'image' && typeof fact.target === 'string') {
      const image = fact.target.split('/').at(-1).split(/[:@]/, 1)[0];
      return (image === 'mongo' ? 'mongodb' : image) === unit;
    }
    return fact.target === unit && (node.kind === 'store' ? fact.kind === 'driver' ||
      fact.kind === 'queue' && unit === 'redis' : ['llm', 'storage'].includes(fact.kind));
  }
  const entry = ['app', 'actor'].includes(node.kind) ? model.edges
    .filter(edge => edge.kind === 'runs' && (node.kind === 'app' ? edge.to : edge.from) === node.id)
    .flatMap(edge => edge.evidence ?? []).find(site => files.has(site.file) && located(site)) : undefined;
  const anchor = original?.establishingSites?.find(located) ?? model.facts?.runtime?.find(knownFact) ?? entry;
  const kind = status === 'added' ? 'added' : 'removed';
  return { status, reasons: [{ kind, name: node.title,
    ...(anchor ? { file: anchor.file, line: anchor.line, side, detail: 'Runtime detection evidence' } :
      { detail: 'Difference between detected models' }) }] };
}

// Distinct directed call arrows at level 0 (top boxes) and level 1 (their children), as "from -> to" keys.
function arrowsOf(unified) {
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  const chain = id => {
    const path = [];
    for (let node = nodes.get(id); node; node = nodes.get(node.parent)) path.unshift(node);
    return path;
  };
  const arrows = new Map();
  for (const relation of unified.relations) for (const { from, to } of relation.projections) {
    const a = chain(from);
    const b = chain(to);
    for (const depth of [1, 2]) {
      const source = a[Math.min(depth, a.length) - 1];
      const target = b[Math.min(depth, b.length) - 1];
      if (!source || !target || source.id === target.id) continue;
      arrows.set(JSON.stringify([source.id, target.id]), `${source.title} → ${target.title}`);
    }
  }
  return arrows;
}

// Arrows of the normal map that safe-static analysis of the same source tree does not resolve.
// Safe mode never launches project tooling, so cross-package calls can be missing.
function safeModeLoss(normal, base, before) {
  const same = normal?.analysis?.metadata?.source_tree_hash;
  if (!same || same !== base.analysis?.metadata?.source_tree_hash || !base.commit) return null;
  const full = composeUnified({ ...base, analysis: normal.analysis, model: base.runtimeModel ?? base.model });
  const safe = arrowsOf(before);
  const missing = [...arrowsOf(full)].filter(([key]) => !safe.has(key)).map(([, label]) => label);
  return { arrows: missing.length, examples: missing.slice(0, 3) };
}

function composeComparison(base, head, lines, { normal } = {}) {
  const git = gitEvidence(lines);
  const diff = diffAnalyses(base.analysis, head.analysis, { changedLines: lines, fileComparison: lines === undefined });
  const beforeBoxes = new Map();
  const afterBoxes = new Map();
  const before = composeUnified({ ...base, model: base.runtimeModel ?? base.model, componentBoxes: beforeBoxes });
  const beforeNodes = new Map(before.nodes.map(node => [node.id, node]));
  const result = composeUnified({ ...head, model: head.runtimeModel ?? head.model, componentBoxes: afterBoxes });
  const nodes = new Map(result.nodes.map(node => [node.id, node]));
  const remap = new Map(before.nodes.filter(node => nodes.has(node.id)).map(node => [node.id, node.id]));
  const runtime = { base: runtimeState(base.model), head: runtimeState(head.model) };
  const hasRuntimeComparison = runtime.base !== 'unavailable' && runtime.head !== 'unavailable';
  const unavailable = { status: 'runtime-unavailable', reasons: [{
    kind: 'runtime-unavailable', detail: 'Runtime comparison is unavailable on one or both sides'
  }] };
  if (hasRuntimeComparison) {
    const beforeRuntime = new Set(before.nodes.filter(node => node.source === 'runtime').map(node => node.id));
    for (const node of result.nodes) if (node.source === 'runtime' && !beforeRuntime.has(node.id)) {
      node.change = runtimeChange(head.model, node, 'added', 'head');
    }
    for (const node of before.nodes) if (node.source === 'runtime' && !nodes.has(node.id)) {
      nodes.set(node.id, { ...node, children: [], canExpand: false, revisionSide: 'base',
        change: runtimeChange(base.model, node, 'deleted', 'base') });
      remap.set(node.id, node.id);
    }
    for (const node of nodes.values()) if (node.source === 'runtime' && node.revisionSide === 'base' && node.parent) {
      const parent = nodes.get(node.parent);
      if (parent) {
        parent.children.push(node.id);
        parent.canExpand = true;
      } else {
        node.parent = null;
      }
    }
  } else {
    for (const node of result.nodes) if (node.source === 'runtime') node.change = { ...unavailable, reasons: [...unavailable.reasons] };
  }

  function commonBox(ids) {
    const [first, ...rest] = ids;
    const lineage = id => {
      const parents = [];
      for (let node = nodes.get(id); node; node = nodes.get(node.parent)) parents.push(node.id);
      return parents;
    };
    const paths = rest.map(lineage);
    return lineage(first).find(id => paths.every(parents => parents.includes(id)));
  }

  function mark(node, change) {
    if (!node.change) {
      node.change = change;
      return;
    }
    const previous = node.change;
    const status = ['added', 'deleted'].includes(previous.status) && node.source === 'runtime' ?
      previous.status : mergedStatus(previous.status, change.status);
    const renames = [...(previous.renames ?? []), ...(change.renames ?? [])];
    node.change = { status, reasons: [...previous.reasons, ...change.reasons],
      ...(renames.length && { renames }),
      formation: change.formation ?? previous.formation,
      ...(change.membership && { membership: change.membership, source: change.source }) };
  }

  const ghosts = [];
  let rankBaseFiles;
  for (const component of diff.components.values()) {
    const { status, reasons, renamedFrom, baseId, headId, membership, source, formation } = component;
    const change = { status, reasons, membership, source, formation,
      ...(renamedFrom !== undefined && { renames: [{ base: renamedFrom, head: component.title }] }) };
    const boxId = headId === undefined ? 'cb:' + component.id : commonBox(afterBoxes.get(headId) ?? []);
    if (!boxId || headId === undefined && !beforeBoxes.get(baseId)?.length) continue;
    if (headId === undefined) {
      const parent = component.parent === null ? null : diff.components.get(component.parent)?.headId === undefined
        ? 'cb:' + component.parent : commonBox(afterBoxes.get(component.parent) ?? []) ?? null;
      const ghost = { id: boxId, parent: null, title: component.title, description: component.description,
        source: 'codeboarding', kind: 'component', files: component.files, methods: component.methods,
        keyEntities: component.keyEntities, children: [], canExpand: false, revisionSide: 'base', change };
      if (!ghost.keyEntities?.length && ghost.files.length) {
        rankBaseFiles ??= rankComponentFiles(base.analysis, base.siteKinds);
        ghost.mostCalledFiles = rankBaseFiles(ghost.files, ghost.methods);
      }
      nodes.set(boxId, ghost);
      ghosts.push({ ghost, baseId, fallbackParent: parent });
    } else {
      const node = nodes.get(boxId);
      if (node.source === 'runtime' && change.status === 'added') change.status = 'modified';
      mark(node, change);
    }
    for (const previous of beforeBoxes.get(baseId) ?? []) {
      if (beforeBoxes.get(baseId).length !== 1 || previous.startsWith('box:@runtime/')) continue;
      remap.set(previous, boxId);
    }
  }
  for (const { ghost, baseId, fallbackParent } of ghosts) {
    // A split logical component can be projected under a different runtime box from its siblings.
    for (let id = beforeNodes.get('cb:' + baseId)?.parent; id; id = beforeNodes.get(id)?.parent) {
      const mapped = remap.get(id);
      if (!nodes.has(mapped)) continue;
      ghost.parent = mapped;
      break;
    }
    if (!ghost.parent && nodes.has(fallbackParent)) ghost.parent = fallbackParent;
    const parent = nodes.get(ghost.parent);
    if (parent) {
      parent.children.push(ghost.id);
      parent.canExpand = true;
    }
  }
  // Containers created by the runtime projection also show changes to the boxes they contain.
  function rollup(node) {
    const children = node.children.map(id => nodes.get(id));
    for (const child of children) rollup(child);
    const changed = children.filter(child => child.change.status !== 'unchanged');
    node.change ??= { status: 'unchanged', reasons: [] };
    const status = descendantStatus(changed.map(child => child.change.status));
    const rolledUp = rollupStatus(node.change.status, status, node.change.formation);
    if (rolledUp !== node.change.status) {
      node.change.status = rolledUp;
      for (const child of changed) {
        if (node.change.reasons.some(reason => reason.kind === 'child' && reason.name === child.title &&
            reason.status === child.change.status)) continue;
        const { file, line, side } = child.change.reasons.find(reason => reason.file) ?? {};
        node.change.reasons.push({ kind: 'child', name: child.title, status: child.change.status, file, line, side });
      }
    }
  }
  result.nodes = [...nodes.values()];
  for (const node of result.nodes) if (node.parent === null) rollup(node);

  const mapBase = id => remap.get(id);
  const relationChanges = ['baseIds', 'headIds'].map(side =>
    new Map(diff.relations.flatMap(change => change[side].map(id => [id, change]))));
  const relationGroup = change => memberKey(change.from, change.to, 'calls');
  const publicChange = ({ status, reasons }) => ({ status, reasons });
  result.relations = compareMembers(before.relations, result.relations, mapBase,
    (relation, side) => relationGroup(relationChanges[side === 'base' ? 0 : 1].get(relation.id)),
    callEvidence(base.analysis, head.analysis, git),
    (group, side) => publicChange(relationChanges[side === 'base' ? 0 : 1].get(group[0].id)));

  if (hasRuntimeComparison) {
    const flowGroup = flow => memberKey(flow.from, flow.to, flow.kind);
    const evidence = runtimeFlowEvidence(before.flows, result.flows, git);
    result.flows = compareMembers(before.flows, result.flows, mapBase, flowGroup, evidence);
  } else {
    result.flows = result.flows.map(flow => ({ ...flow, change: unavailable, projections: flow.projections.map(projection =>
      ({ ...projection, change: unavailable, presence: { base: null, head: true } })) }));
  }
  result.comparison = { base: base.label, head: head.label, safeModeLoss: safeModeLoss(normal, base, before) };
  result.runtimeComparison = runtime;
  return result;
}

function runtimeFlowEvidence(before, after, git) {
  const rows = flow => flow.evidence.map(site => ({ ...site,
    flowEndpoints: memberKey(flow.from, flow.to, flow.kind), flowLabel: flow.label }));
  const key = (site, side) => JSON.stringify([site.flowEndpoints, site.flowLabel, git.fileKey(site.file, side),
    git.lineKey(site.file, site.line, side), git.lineKey(site.file, site.endLine, side), site.kind, site.target]);
  const siteIndex = (flows, side) => new Set(flows.flatMap(rows).filter(hasLine).map(site => key(site, side)));
  return { key, rows, allBefore: siteIndex(before, 'base'), allAfter: siteIndex(after, 'head'),
    name: site => typeof site.detail === 'string' ? site.detail : site.kind ?? 'Runtime evidence',
    supportingLine: (site, side) => testFile.test(site.file) ? undefined : git.siteChange(site, side) };
}

// Compare the evidence assigned to each displayed endpoint pair as well as the member itself.
function compareMembers(before, after, mapBase, groupKey, evidence, changeForGroup) {
  function group(members, side) {
    const groups = new Map();
    for (const member of members) {
      const id = groupKey(member, side);
      if (!groups.has(id)) groups.set(id, { members: [], projections: new Map(), rows: [] });
      const entry = groups.get(id);
      entry.members.push(member);
      if (evidence.rows) entry.rows.push(...evidence.rows(member));
      for (const projection of member.projections) {
        const from = side === 'base' ? mapBase(projection.from) : projection.from;
        const to = side === 'base' ? mapBase(projection.to) : projection.to;
        if (!from || !to || from === to) continue;
        const key = memberKey(from, to, member.kind);
        if (!entry.projections.has(key)) entry.projections.set(key, { from, to, rows: [], items: [] });
        const combined = entry.projections.get(key);
        const rows = evidence.rows ? evidence.rows({ ...member, evidence: projection.rows }) : projection.rows;
        combined.rows.push(...rows);
        combined.items.push({ member, projection });
      }
    }
    return groups;
  }
  const oldGroups = group(before, 'base');
  const newGroups = group(after, 'head');
  const result = [];
  for (const id of new Set([...newGroups.keys(), ...oldGroups.keys()])) {
    const previous = oldGroups.get(id);
    const next = newGroups.get(id);
    const change = changeForGroup ? changeForGroup((next ?? previous).members, next ? 'head' : 'base') :
      evidenceChange(previous?.rows ?? [], next?.rows ?? [], evidence, !!previous, !!next);
    const projections = new Map();
    for (const key of new Set([...(next?.projections.keys() ?? []), ...(previous?.projections.keys() ?? [])])) {
      const oldProjection = previous?.projections.get(key);
      const newProjection = next?.projections.get(key);
      const presence = { base: !!oldProjection, head: !!newProjection };
      const projectionChange = evidenceChange(oldProjection?.rows ?? [], newProjection?.rows ?? [],
        evidence, presence.base, presence.head);
      const { from, to } = newProjection ?? oldProjection;
      for (const { member, projection } of (newProjection ?? oldProjection).items) {
        const side = presence.head ? 'head' : 'base';
        const memberId = side === 'head' ? member.id : 'deleted:' + member.id;
        if (!projections.has(memberId)) projections.set(memberId, []);
        const rows = side === 'head' ? projection.rows : projection.rows.map(row => ({ ...row, revisionSide: 'base' }));
        const previousRows = member.kindCounts && presence.base && presence.head ?
          oldProjection.items.find(item => item.member.id === member.id)?.projection.rows ?? oldProjection.rows : undefined;
        projections.get(memberId).push({ ...projection, from, to, rows, presence, change: projectionChange,
          ...(previousRows && { baseRows: previousRows.map(row => ({ ...row, revisionSide: 'base' })) }) });
      }
    }
    const oldMembers = new Map(previous?.members.map(member => [member.id, member]));
    for (const member of next?.members ?? []) {
      const old = oldMembers.get(member.id) ?? (previous?.members.length === 1 ? previous.members[0] : undefined);
      result.push({ ...member, change, projections: projections.get(member.id) ?? [],
        ...(old?.kindCounts && { baseLabel: old.label, baseKindCounts: old.kindCounts }) });
    }
    for (const member of previous?.members ?? []) {
      const memberId = 'deleted:' + member.id;
      if (!next || projections.has(memberId)) {
        result.push({ ...member, id: memberId, change, projections: projections.get(memberId) ?? [] });
      }
    }
  }
  return result;
}

async function renamedLines(root, base, head, prefix, file, signal) {
  const fullPath = name => prefix ? prefix + '/' + name : name;
  const patch = await localGit(root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--text',
    '--unified=0', '--inter-hunk-context=0', base + ':' + fullPath(file.from), head + ':' + fullPath(file.path), '--'],
  { signal, maxBuffer: 12 * 1024 * 1024 });
  const ranges = { before: [], after: [] };
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const [before, removed, after, added] = hunk.slice(1).map(value => Number(value ?? 1));
    if (removed) ranges.before.push([before, before + removed - 1]);
    if (added) ranges.after.push([after, after + added - 1]);
  }
  return ranges;
}

async function comparisonLines(root, base, head, { signal } = {}) {
  let files = [];
  let lines = new Map();
  if (base !== head) {
    const [top, names] = await Promise.all([
      localGit(root, ['rev-parse', '--show-toplevel'], { signal }),
      localGit(root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', '--relative',
        '--ignore-submodules=none', base, head, '--'], { signal, maxBuffer: 64 * 1024 * 1024 })
    ]);
    const directory = top.replace(/\r?\n$/, '');
    const prefix = path.relative(directory, root).split(path.sep).join('/');
    files = changedFilesFromNameStatus(names);
    const modified = files.filter(file => file.status === 'M').map(file => file.path);
    lines = await changedLines(directory, prefix, head, base, modified, { signal });
    for (const file of files) if (file.status === 'R') {
      lines.set(file.path, await renamedLines(directory, base, head, prefix, file, signal));
    }
  }
  signal?.throwIfAborted();
  return Object.defineProperty(lines, 'changedFiles', { value: files });
}

function reverseComparisonLines(lines) {
  if (!lines) return undefined;
  const renames = new Map();
  const files = lines.changedFiles?.map(file => {
    if (file.status === 'R') {
      renames.set(file.path, file.from);
      return { status: 'R', path: file.from, from: file.path };
    }
    const status = file.status === 'A' ? 'D' : file.status === 'D' ? 'A' : file.status;
    return { ...file, status };
  });
  const reversed = new Map([...lines].map(([file, { before, after }]) =>
    [renames.get(file) ?? file, { before: after, after: before }]));
  return Object.defineProperty(reversed, 'changedFiles', { value: files });
}

const MAX_MANIFESTS = 200;
const MAX_MANIFEST_BYTES = 256 * 1024;

// package.json files of one committed tree, so Shared code can be decided where no calls were resolved.
async function manifestsAt(root, commit, signal) {
  try {
    const listing = await localGit(root, ['ls-tree', '-r', '-z', '--name-only', commit, '--'],
      { signal, maxBuffer: 64 * 1024 * 1024 });
    const files = listing.split('\0').filter(file => /(?:^|\/)package\.json$/.test(file) &&
      !/(?:^|\/)node_modules\//.test(file)).slice(0, MAX_MANIFESTS);
    const parsed = await Promise.all(files.map(async file => {
      try {
        const text = await localGit(root, ['show', commit + ':./' + file], { signal, maxBuffer: MAX_MANIFEST_BYTES });
        return parseManifest(file, text);
      } catch (error) {
        signal?.throwIfAborted();
        return null;
      }
    }));
    return parsed.filter(Boolean);
  } catch (error) {
    signal?.throwIfAborted();
    return [];
  }
}

async function branchComparison(root, { base, head, baseLabel, headLabel }, options = {}) {
  const { signal, pythonOptions, onProgress } = options;
  async function side(commit, label, role) {
    signal?.throwIfAborted();
    onProgress?.(role === 'base' ? 'Analyzing the merge base…' : 'Analyzing the branch head…');
    const [analysis, historical] = await Promise.allSettled([
      analysisAt(root, commit, { ...options, python: pythonOptions?.pythonExecutable || undefined, onProgress }),
      modelAt(root, commit, { pythonOptions, signal, describeFromWorkspace: false })
    ]);
    signal?.throwIfAborted();
    if (analysis.status === 'rejected') throw analysis.reason;
    const model = historical.status === 'fulfilled' ? historical.value : null;
    const manifests = await manifestsAt(root, commit, signal);
    // The same commit was just analysed, so this reuses its run. No usable report is "no health", never a failed compare.
    const health = await healthAt(root, commit, { ...options, python: pythonOptions?.pythonExecutable || undefined })
      .catch(error => { signal?.throwIfAborted(); return null; });
    return { root, commit, label, analysis: analysis.value, model, manifests, health, runtimeState: runtimeState(model) };
  }
  // Run the two committed trees in order.
  const before = await side(base, baseLabel, 'base');
  const after = base === head ? { ...before, label: headLabel } : await side(head, headLabel, 'head');
  const lines = await comparisonLines(root, base, head, { signal });
  return { base: before, head: after, lines };
}

module.exports = { manifestsAt, composeComparison, branchComparison, comparisonLines, reverseComparisonLines };
