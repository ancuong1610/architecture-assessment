'use strict';

const path = require('node:path');
const { localGit, changedLines } = require('./architecture-history.cjs');
const { changedFilesFromNameStatus } = require('./model-diff.cjs');
const { loadModel } = require('./system-model.cjs');
const { modelAt } = require('./model-at.cjs');
const { analysisAt } = require('./cb-at-commit.cjs');
const { diffAnalyses, descendantStatus } = require('./cb-compare.cjs');
const { composeUnified } = require('./unified-model.cjs');

function mergedStatus(first, second) {
  if (first === 'unchanged') return second;
  if (second === 'unchanged' || first === second) return first;
  if (first === 'regrouped') return second;
  if (second === 'regrouped') return first;
  return 'modified';
}

function composeComparison(base, head, lines) {
  const diff = diffAnalyses(base.analysis, head.analysis, { changedLines: lines });
  const beforeBoxes = new Map();
  const afterBoxes = new Map();
  const before = composeUnified({ model: base.model, analysis: base.analysis, componentBoxes: beforeBoxes });
  const result = composeUnified({ model: head.model, analysis: head.analysis, componentBoxes: afterBoxes });
  const nodes = new Map(result.nodes.map(node => [node.id, node]));
  const remap = new Map(before.nodes.filter(node => nodes.has(node.id))
    .map(node => [node.id, node.id]));
  const hasRuntimeComparison = base.model?.meta?.runtimeDetected && head.model?.meta?.runtimeDetected;
  if (hasRuntimeComparison) {
    const beforeRuntime = new Set(before.nodes.filter(node => node.source === 'runtime').map(node => node.id));
    for (const node of result.nodes) if (node.source === 'runtime' && !beforeRuntime.has(node.id)) {
      node.change = { status: 'added', reasons: [{ kind: 'added', name: node.title, detail: 'Runtime box added' }] };
    }
    for (const node of before.nodes) if (node.source === 'runtime' && !nodes.has(node.id)) {
      nodes.set(node.id, { ...node, children: [], canExpand: false, revisionSide: 'base',
        change: { status: 'deleted', reasons: [{ kind: 'removed', name: node.title, detail: 'Runtime box removed' }] } });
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
    node.change = { status: mergedStatus(previous.status, change.status),
      reasons: [...previous.reasons, ...change.reasons], renamedFrom: change.renamedFrom ?? previous.renamedFrom };
  }

  const ghosts = [];
  for (const component of diff.components.values()) {
    const { status, reasons, renamedFrom, baseId, headId } = component;
    const change = { status, reasons, renamedFrom };
    const boxId = headId === undefined ? 'cb:' + component.id : commonBox(afterBoxes.get(headId) ?? []);
    if (!boxId) continue;
    if (headId === undefined) {
      const parent = component.parent === null ? null : diff.components.get(component.parent)?.headId === undefined
        ? 'cb:' + component.parent : commonBox(afterBoxes.get(component.parent) ?? []) ?? null;
      const ghost = { id: boxId, parent, title: component.title, description: component.description,
        source: 'codeboarding', kind: 'component', files: component.files, methods: component.methods,
        keyEntities: component.keyEntities, children: [], canExpand: false, revisionSide: 'base', change };
      nodes.set(boxId, ghost);
      ghosts.push(ghost);
    } else {
      mark(nodes.get(boxId), change);
    }
    for (const previous of beforeBoxes.get(baseId) ?? []) {
      if (beforeBoxes.get(baseId).length !== 1 || previous.startsWith('box:@runtime/')) continue;
      remap.set(previous, boxId);
    }
  }
  for (const ghost of ghosts) {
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
    if ((status === 'modified' && node.change.status !== 'modified') ||
        (status === 'regrouped' && node.change.status === 'unchanged')) {
      node.change.status = status;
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
  function deletedMember(member, change) {
    const projections = member.projections.map(projection => ({
      from: mapBase(projection.from), to: mapBase(projection.to),
      rows: projection.rows.map(row => ({ ...row, revisionSide: 'base' }))
    })).filter(({ from, to }) => from && to && from !== to);
    return { ...member, id: 'deleted:' + member.id, projections, change };
  }
  const headRelations = new Map(diff.relations.flatMap(change => change.headIds.map(id => [id, change])));
  const deletedRelations = new Map(diff.relations.filter(change => change.status === 'deleted')
    .flatMap(change => change.baseIds.map(id => [id, change])));
  const publicChange = ({ status, reasons }) => ({ status, reasons });
  result.relations = result.relations.map(relation => ({ ...relation, change: publicChange(headRelations.get(relation.id)) }));
  for (const relation of before.relations) {
    const change = deletedRelations.get(relation.id);
    if (change) result.relations.push(deletedMember(relation, publicChange(change)));
  }
  result.flows = compareFlows(before.flows, result.flows, deletedMember);
  result.comparison = { base: base.label, head: head.label };
  return result;
}

function compareFlows(before, after, deletedMember) {
  const key = flow => JSON.stringify([flow.from, flow.to, flow.kind]);
  const index = flows => {
    const groups = new Map();
    for (const flow of flows) {
      const id = key(flow);
      if (!groups.has(id)) groups.set(id, new Map());
      for (const site of flow.evidence) {
        const siteId = JSON.stringify([site.file, site.line, site.endLine, site.side, site.kind, site.target]);
        groups.get(id).set(siteId, site);
      }
    }
    return groups;
  };
  const base = index(before);
  const head = index(after);
  const changes = new Map();
  for (const id of new Set([...base.keys(), ...head.keys()])) {
    const previous = base.get(id);
    const next = head.get(id);
    const reasons = [];
    for (const [from, to, kind, side] of [[next, previous, 'added', 'head'], [previous, next, 'removed', 'base']]) {
      for (const [siteId, site] of from ?? []) {
        if (!to?.has(siteId)) reasons.push({ kind, side, name: site.detail ?? site.kind ?? 'Runtime evidence',
          file: site.file, line: site.line });
      }
    }
    const status = !previous ? 'added' : !next ? 'deleted' : reasons.length ? 'modified' : 'unchanged';
    changes.set(id, { status, reasons });
  }
  return [...after.map(flow => ({ ...flow, change: changes.get(key(flow)) })),
    ...before.filter(flow => !head.has(key(flow))).map(flow => deletedMember(flow, changes.get(key(flow))))];
}

async function comparisonLines(root, base, head) {
  if (base === head) return new Map();
  const [top, names] = await Promise.all([
    localGit(root, ['rev-parse', '--show-toplevel']),
    localGit(root, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
      '--relative', base, head, '--'], { maxBuffer: 64 * 1024 * 1024 })
  ]);
  const directory = top.replace(/\r?\n$/, '');
  const prefix = path.relative(directory, root).split(path.sep).join('/');
  const files = changedFilesFromNameStatus(names).filter(file => file.status === 'M').map(file => file.path);
  return changedLines(directory, prefix, head, base, files);
}

async function branchComparison(root, { base, head, baseLabel, headLabel }, options) {
  const { signal, pythonOptions, onProgress } = options;
  async function side(commit, label, role) {
    signal?.throwIfAborted();
    onProgress?.(role === 'base' ? 'Analyzing the merge base…' : 'Analyzing the branch head…');
    const [analysis, historical] = await Promise.all([
      analysisAt(root, commit, options),
      modelAt(root, commit, { pythonOptions }).catch(() => null)
    ]);
    const model = historical?.meta?.runtimeDetected ? historical : await loadModel(root).catch(() => null) ?? historical;
    return { root, commit, label, analysis, model };
  }
  // The engine owns its language servers. Run the two committed trees in order.
  const before = await side(base, baseLabel, 'base');
  const after = base === head ? { ...before, label: headLabel } : await side(head, headLabel, 'head');
  const lines = await comparisonLines(root, base, head);
  signal?.throwIfAborted();
  return { base: before, head: after, lines };
}

module.exports = { composeComparison, branchComparison, comparisonLines };
