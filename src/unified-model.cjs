'use strict';

const runtimePrefix = 'box:@runtime/';
const runtimeGroup = runtimePrefix + '@supporting';
const outside = 'box:@cb-outside';
const shared = 'box:@cb-shared';
const componentId = id => 'cb:' + id;
const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
const unique = values => [...new Set(values)].sort(byId);
const edgeKey = (from, to, kind) => JSON.stringify([from, to, kind]);

function ancestors(nodes, id) {
  const path = [];
  for (let node = nodes.get(id); node; node = nodes.get(node.parent)) path.push(node.id);
  return path;
}

function commonAncestor(nodes, ids) {
  const [first, ...rest] = unique(ids).map(id => ancestors(nodes, id));
  return first?.find(id => rest.every(path => path.includes(id)));
}

function addProjection(projections, from, to, rows) {
  if (!from || !to || from === to) return;
  const key = JSON.stringify([from, to]);
  if (!projections.has(key)) projections.set(key, { from, to, rows: [] });
  const projection = projections.get(key);
  for (const row of rows) projection.rows.push(row);
}

const sortProjections = projections => [...projections.values()].sort((a, b) =>
  byId(a.from, b.from) || byId(a.to, b.to));
const byLocation = (a, b) => byId(a.file ?? '', b.file ?? '') || (a.line ?? 0) - (b.line ?? 0) ||
  (a.column ?? 0) - (b.column ?? 0) || byId(a.from?.id ?? '', b.from?.id ?? '') ||
  byId(a.to?.id ?? '', b.to?.id ?? '') || byId(a.side ?? '', b.side ?? '');
const hasLine = site => site.file && Number.isSafeInteger(site.line) && site.line > 0;

function composeUnified({ model, analysis, componentBoxes }) {
  const nodes = new Map();
  const hasRuntime = model?.meta?.runtimeDetected === true;
  const runtime = hasRuntime ? (model.nodes ?? []).filter(node => node.id.startsWith(runtimePrefix))
    .sort((a, b) => byId(a.id, b.id)) : [];
  const runtimeIds = new Set(runtime.map(node => node.id));
  const parents = new Map(runtime.flatMap(node => (node.children ?? [])
    .filter(id => runtimeIds.has(id)).map(id => [id, node.id])));
  const scopes = [];
  const sharedFiles = new Set();
  const sharedId = runtimePrefix + '@shared';
  for (const node of runtime) {
    const files = unique(node.code ?? []);
    nodes.set(node.id, {
      id: node.id, parent: parents.get(node.id) ?? null, kind: node.kind, title: node.title,
      description: node.role ?? '', files, methods: [], canExpand: false, source: 'runtime', split: false
    });
    const folder = node.id.slice(runtimePrefix.length);
    if (node.id === sharedId) {
      for (const file of files) sharedFiles.add(file);
    } else if (['app', 'service', 'folder', 'package'].includes(node.kind) && folder && !folder.startsWith('@')) {
      scopes.push({ id: node.id, folder });
    }
  }
  scopes.sort((a, b) => (b.folder === '.' ? 0 : b.folder.length) - (a.folder === '.' ? 0 : a.folder.length) ||
    byId(a.id, b.id));
  const ownerByFile = new Map([...analysis.files.keys()].map(file => [
    file, sharedFiles.has(file) ? sharedId : scopes.find(({ folder }) => folder === '.' ||
      file === folder || file.startsWith(folder + '/'))?.id
  ]));

  const ownedFiles = new Map();
  for (const [file, owner] of ownerByFile) {
    if (!owner || owner === sharedId) continue;
    if (!ownedFiles.has(owner)) ownedFiles.set(owner, []);
    ownedFiles.get(owner).push(file);
  }
  for (const { id } of scopes) {
    const node = nodes.get(id);
    const owned = ownedFiles.get(id) ?? [];
    node.files = unique([...node.files, ...owned]);
    node.methods = unique(owned.flatMap(file => analysis.files.get(file)?.methods ?? []));
  }

  const covers = new Map();
  function keep(component, parent, split) {
    const { id, title, description, files, methods, keyEntities } = component;
    const key = componentId(id);
    covers.set(id, [key]);
    nodes.set(key, {
      id: key, parent, kind: 'component', title, description, files, methods, keyEntities,
      canExpand: component.children.length > 0, source: 'codeboarding', split
    });
    for (const child of component.children) keep(analysis.components.get(child), key, false);
    return [key];
  }

  function cover(id) {
    const component = analysis.components.get(id);
    const counts = new Map();
    for (const file of component.files) {
      const owner = ownerByFile.get(file);
      if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }
    const [best] = [...counts].sort(([a, countA], [b, countB]) => countB - countA || byId(a, b));
    if (!best) return keep(component, outside, false);
    const [owner, count] = best;
    if (count === component.files.length) return keep(component, owner, false);
    // Preserve the full membership of a leaf when its files fall under different owners.
    if (!component.children.length) return keep(component, owner, true);
    const members = component.children.flatMap(cover);
    covers.set(id, members);
    return members;
  }

  for (const id of analysis.roots) {
    if (hasRuntime) cover(id);
    else keep(analysis.components.get(id), null, false);
  }
  // Flatten a runtime box whose only child is a component with children, repeatedly.
  const replaced = new Map();
  for (const owner of runtime) {
    const box = nodes.get(owner.id);
    for (;;) {
      const kids = [...nodes.values()].filter(node => node.parent === box.id);
      const [only] = kids;
      if (kids.length !== 1 || only.source !== 'codeboarding' ||
        ![...nodes.values()].some(node => node.parent === only.id)) break;
      for (const node of nodes.values()) if (node.parent === only.id) node.parent = box.id;
      if (box.componentDescription === undefined) box.componentDescription = only.description;
      if (only.keyEntities?.length) box.keyEntities = (box.keyEntities ?? []).concat(only.keyEntities);
      nodes.delete(only.id);
      replaced.set(only.id, box.id);
      for (const [id, members] of covers) covers.set(id, unique(members.map(member => member === only.id ? box.id : member)));
    }
  }
  const resolved = id => { while (replaced.has(id)) id = replaced.get(id); return id; };

  // Provisional group so common ancestors behave as before; members are reclassified below.
  const outsideMembers = [...nodes.values()].filter(node => node.parent === outside);
  if (outsideMembers.length) {
    nodes.set(outside, {
      id: outside, parent: null, kind: 'folder', title: '', description: '', files: [], methods: [],
      canExpand: true, source: 'codeboarding', split: false
    });
  }
  function callEndpoint(component, ref) {
    const leaf = analysis.ownerOfMethod(ref?.id);
    if (leaf) return resolved(componentId(leaf));
    return commonAncestor(nodes, covers.get(component) ?? []);
  }
  const relations = analysis.relations.map(relation => {
    const projections = new Map();
    for (const edge of relation.edges) {
      addProjection(projections, callEndpoint(relation.from, edge.from), callEndpoint(relation.to, edge.to),
        edge.sites.map(site => ({ ...site, from: edge.from, to: edge.to })));
    }
    if (!relation.edges.length) {
      addProjection(projections, callEndpoint(relation.from), callEndpoint(relation.to), []);
    }
    return { ...relation, kind: 'calls', projections: sortProjections(projections) };
  });

  const insideRuntime = id => ancestors(nodes, id).some(a => runtimeIds.has(a) && a !== runtimeGroup && !a.startsWith(runtimeGroup + '/'));
  const called = new Set();
  for (const relation of relations) {
    for (const { from, to } of relation.projections) {
      if (insideRuntime(from)) for (const member of outsideMembers) {
        if (ancestors(nodes, to).includes(member.id)) called.add(member.id);
      }
    }
  }
  nodes.delete(outside);
  const groups = [
    [shared, 'Shared code', 'Called from the running system', outsideMembers.filter(node => called.has(node.id))],
    [outside, 'No calls from the running system',
      'Static analysis found no calls into this code from the apps and services',
      outsideMembers.filter(node => !called.has(node.id))]
  ];
  for (const [id, title, description, members] of groups) {
    if (!members.length) continue;
    for (const member of members) member.parent = id;
    nodes.set(id, {
      id, parent: null, kind: 'folder', title, description,
      files: unique(members.flatMap(node => node.files)), methods: unique(members.flatMap(node => node.methods)),
      canExpand: true, source: 'codeboarding', split: false
    });
  }
  const children = new Map();
  for (const node of nodes.values()) {
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }
  for (const node of nodes.values()) {
    const members = children.get(node.id) ?? [];
    node.children = members.map(child => child.id).sort(byId);
    node.canExpand = members.length > 0;
  }

  // The runtime model includes copies already lifted to Supporting. Use the actual endpoints so expansion can lift them once.
  const runtimeEndpoint = id => runtimeIds.has(id) && id !== runtimeGroup && !id.startsWith(runtimeGroup + '/');
  const flows = hasRuntime ? (model.edges ?? []).filter(flow => runtimeEndpoint(flow.from) && runtimeEndpoint(flow.to))
    .map(flow => {
      const evidence = (flow.evidence ?? []).map(site => {
        // A legacy HTTP location in the destination's own scope is target evidence.
        return flow.kind === 'http' && !site.side && hasLine(site) && ownerByFile.get(site.file) === flow.to ?
          { ...site, side: 'to' } : site;
      }).sort(byLocation);
      const projections = new Map();
      function attributed(site, endpoint) {
        if (!hasLine(site)) return;
        const candidates = analysis.ownerOfLine(site.file, site.line).map(id => resolved(componentId(id)))
          .filter(id => ancestors(nodes, id).includes(endpoint));
        return commonAncestor(nodes, candidates);
      }
      const targetSites = evidence.filter(site => site.side === 'to');
      const otherSites = evidence.filter(site => site.side !== 'to');
      // The runtime flow does not pair individual caller and target sites. Use their common target.
      const target = commonAncestor(nodes, targetSites.map(site => attributed(site, flow.to)).filter(Boolean));
      for (const site of otherSites) {
        const legacyTarget = !site.side && flow.kind !== 'http' ? attributed(site, flow.to) : undefined;
        addProjection(projections, attributed(site, flow.from) ?? flow.from, target ?? legacyTarget ?? flow.to,
          [site, ...targetSites]);
      }
      if (!otherSites.length) addProjection(projections, flow.from, target ?? flow.to, targetSites);
      const id = JSON.stringify([flow.from, flow.to, flow.kind, flow.label, evidence]);
      return { ...flow, id, evidence, projections: sortProjections(projections) };
    }).sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to) || byId(a.id, b.id)) : [];

  if (componentBoxes) for (const [id, boxes] of covers) componentBoxes.set(id, boxes);
  return {
    nodes: [...nodes.values()].sort((a, b) => byId(a.id, b.id)), relations, flows,
    description: analysis.description, metadata: analysis.metadata, coverage: analysis.coverage, undeclared: analysis.undeclared
  };
}

function visibleGraph(unified, { expanded = [], selected, selectedIds = selected ? [selected] : [], mode = 'focused' } = {}) {
  const open = new Set(expanded);
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  const visible = new Map();
  function visibleEnd(id) {
    if (!visible.has(id)) {
      const node = nodes.get(id);
      const parent = node?.parent && visibleEnd(node.parent);
      visible.set(id, parent && (parent !== node.parent || !open.has(parent)) ? parent : node?.id);
    }
    return visible.get(id);
  }
  const displayed = unified.nodes.filter(node => visibleEnd(node.id) === node.id)
    .map(node => ({ ...node, expanded: node.canExpand && open.has(node.id) }));
  const selection = new Set(selected ? displayed.filter(node => ancestors(nodes, node.id).includes(selected))
    .map(node => node.id) : []);
  const touchesSelection = id => selectedIds.some(selectedId => ancestors(nodes, id).includes(selectedId));
  // Links crossing an expanded selection's boundary still belong to that selected box.
  function direction(from, to) {
    if (from === selected) return 'outgoing';
    if (to === selected) return 'incoming';
    if (selection.has(from) !== selection.has(to)) return selection.has(from) ? 'outgoing' : 'incoming';
  }
  const merged = new Map();
  for (const member of [...unified.relations, ...unified.flows]) {
    for (const projection of member.projections) {
      const from = visibleEnd(projection.from);
      const to = visibleEnd(projection.to);
      if (!from || !to || from === to) continue;
      const siblings = nodes.get(from).parent === nodes.get(to).parent;
      const change = member.change;
      if (mode === 'changes' && (!change || change.status === 'unchanged') &&
          !touchesSelection(from) && !touchesSelection(to)) continue;
      if (mode !== 'changes' && member.kind === 'calls' && !siblings && mode !== 'all' &&
          !(mode === 'focused' && direction(from, to))) continue;
      const { kind } = member;
      const id = edgeKey(from, to, kind);
      if (!merged.has(id)) merged.set(id, { id, from, to, kind, labels: new Set(), members: new Set(),
        sites: new Map(), evidence: new Map(), statuses: new Set(), reasons: new Map() });
      const edge = merged.get(id);
      if (change) {
        if (change.status !== 'unchanged') edge.statuses.add(change.status);
        for (const reason of change.reasons) edge.reasons.set(JSON.stringify(reason), reason);
      }
      const label = kind === 'calls' ? member.label : member.detail || member.label;
      if (label) edge.labels.add(label);
      edge.members.add(member.id);
      const locations = kind === 'calls' ? edge.sites : edge.evidence;
      for (const row of projection.rows) {
        const key = JSON.stringify([row.file, row.line, row.column, row.from?.id, row.to?.id, row.side, row.revisionSide]);
        locations.set(key, row);
      }
    }
  }
  const edges = [...merged.values()].map(({ labels, members, sites, evidence, statuses, reasons, ...edge }) => {
    const ordered = unique(labels);
    return {
      ...edge, label: ordered.join(' / '), labels: ordered, count: members.size, members: unique(members),
      ...(unified.comparison && { change: { status: statuses.size > 1 ? 'modified' : [...statuses][0] ?? 'unchanged',
        reasons: [...reasons.values()] } }),
      sites: [...sites.values()].sort(byLocation).slice(0, 50), siteCount: sites.size,
      evidence: [...evidence.values()].sort(byLocation).slice(0, 50), evidenceCount: evidence.size
    };
  }).sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to) || byId(a.kind, b.kind));
  const numbered = edges.flatMap(edge => {
    const side = direction(edge.from, edge.to);
    if (!side) return [];
    const outgoing = side === 'outgoing';
    return [{ edge, outgoing, other: nodes.get(outgoing ? edge.to : edge.from) }];
  }).sort((a, b) => Number(b.outgoing) - Number(a.outgoing) ||
    byId(a.other.title, b.other.title) || byId(a.other.id, b.other.id) || byId(a.edge.id, b.edge.id));
  numbered.forEach(({ edge }, index) => { edge.number = index + 1; });
  return { nodes: displayed, edges };
}

const api = { composeUnified, visibleGraph };
if (typeof module === 'object' && module.exports) module.exports = api;
else globalThis.UnifiedModel = api;
