'use strict';

const runtimePrefix = 'box:@runtime/';
const runtimeGroup = runtimePrefix + '@supporting';
const outside = 'box:@cb-outside';
const shared = 'box:@cb-shared';
const componentId = id => 'cb:' + id;
const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
const unique = values => [...new Set(values)].sort(byId);
const edgeKey = (from, to, kind) => JSON.stringify([from, to, kind]);
const testDirectory = /(?:^|\/)(?:tests|__tests__)\//i;
const namedTestPath = /(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|\.(?:test|spec)\.(?:jsx?|tsx?|mjs|cjs|py|go|java|kt|rb|cs)$|(?:^|\/)src\/test\/.*\.(?:java|kt)$/i;
const isNamedTest = file => namedTestPath.test(file) || /(?:Tests?\.java|Test\.kt)$/.test(file);
// Test support (setup, helpers, mocks, runner config) is proof, never a box.
const supportName = /^(?:conftest\.py|test[-_.]?(?:utils?|helpers?|fixtures?|support|setup)[-_.].*|setup[-_.]?tests?\..*|(?:vitest|jest|playwright|cypress|karma|mocha|wdio)\.(?:setup|config)\..*|.*(?:vitest|jest|matchers).*\.d\.ts)$/i;
const supportDirectory = /(?:^|\/)(?:__mocks__|__fixtures__|__helpers__|test-utils|testutils)\//i;
const testSupportFile = file => supportName.test(file.split('/').at(-1)) || supportDirectory.test(file);
const evidenceOnlyFile = file => isNamedTest(file) || testDirectory.test(file) || testSupportFile(file) ||
  /(?:^|\/)test\//i.test(file) || /\.(?:md|mdx|rst|adoc|puml)$/i.test(file);

// Role of a file that sits directly in a folder, by basename without extension.
const fileRoles = [
  ['App shell', ['root', '_app', 'layout']],
  ['Entry point', ['server', 'serve', 'wsgi', 'asgi']],
  ['Route table', ['routes']],
  ['Translations', ['i18n']],
  ['Configuration', ['settings', 'config']],
  ['Errors', ['errors', 'exceptions']],
  ['Schemas', ['schemas', 'schema']]
];
function fileRole(file) {
  const base = file.split('/').at(-1);
  const dot = base.lastIndexOf('.');
  const name = (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  const frontend = ['ts', 'tsx', 'js', 'jsx'].includes(ext);
  if (name === 'app') return ext === 'tsx' || ext === 'jsx' ? 'App shell' : ext === 'py' ? 'Entry point' : undefined;
  if (name === 'main') return frontend || ['mjs', 'py'].includes(ext) ? 'Entry point' : undefined;
  if (name === 'index') return frontend ? 'Entry point' : undefined;
  return fileRoles.find(([, names]) => names.includes(name))?.[0];
}
const looseTitle = /^Loose Files(?: in (.+))?$/;
function commonFolder(files) {
  const dirs = files.map(file => file.split('/').slice(0, -1));
  const [first = []] = dirs;
  let length = 0;
  while (length < first.length && dirs.every(dir => dir[length] === first[length])) length++;
  return first.slice(0, length).join('/');
}
const folderLabel = folder => (folder.split('/').at(-1) || 'Root').replace(/[_-]+/g, ' ')
  .replace(/\b\w/g, letter => letter.toUpperCase());
function looseBucket(component, files) {
  if (!looseTitle.test(component.title) || !files.length) return {};
  const folder = commonFolder(files);
  const names = files.map(file => file.split('/').at(-1));
  const title = files.length === 1 ? (fileRole(files[0]) ? fileRole(files[0]) + ' \u00b7 ' + names[0] : names[0]) :
    folderLabel(folder) + ' \u00b7 top-level files';
  const listed = names.slice(0, 6).map((name, index) => fileRole(files[index]) ?
    `${name} (${fileRole(files[index]).toLowerCase()})` : name).join(', ') +
    (names.length > 6 ? `, and ${names.length - 6} more` : '');
  const description = component.description?.trim() ? component.description :
    `Files directly in ${folder || '.'}/, not in a subfolder: ${listed}.`;
  return { title, description, analysisTitle: component.title };
}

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
  byId(a.to?.id ?? '', b.to?.id ?? '') || byId(a.side ?? '', b.side ?? '') ||
  byId(a.revisionSide ?? '', b.revisionSide ?? '');
const hasLine = site => site.file && Number.isSafeInteger(site.line) && site.line > 0;

const callKindCounts = sites => {
  const counts = { call: 0, render: 0, reference: 0, unknown: 0 };
  for (const site of sites) counts[site.kind]++;
  return counts;
};

function rankComponentFiles(analysis, siteKinds) {
  const incoming = new Map();
  for (const { from, to, sites } of analysis.edges) {
    const count = siteKinds ? sites.filter(site => siteKinds.get(site) === 'call').length : sites.length;
    if (!from.file || !to.file || !count) continue;
    if (!incoming.has(to.id)) incoming.set(to.id, new Map());
    const callers = incoming.get(to.id);
    callers.set(from.id, (callers.get(from.id) ?? 0) + count);
  }
  return (files, methods) => {
    const indexed = [...new Set(files)].filter(file => analysis.files.has(file) && !evidenceOnlyFile(file));
    // Two components can own different methods in the same file.
    const members = new Set(methods.length ? methods : indexed.flatMap(file => analysis.files.get(file).methods));
    return indexed.map(file => {
      const fileMethods = analysis.files.get(file).methods;
      let calls = 0;
      for (const method of fileMethods) {
        if (!members.has(method)) continue;
        for (const [caller, count] of incoming.get(method) ?? []) if (!members.has(caller)) calls += count;
      }
      return { file, calls, methods: fileMethods.length };
    }).sort((a, b) => b.calls - a.calls || b.methods - a.methods || byId(a.file, b.file))
      .slice(0, 5).map(({ file }) => file);
  };
}

function composeUnified({ model, analysis, componentBoxes, siteKinds, readmeDescription }) {
  const nodes = new Map();
  const hasRuntime = model?.meta?.runtimeDetected === true;
  const sharedId = runtimePrefix + '@shared';
  const explicitShared = hasRuntime && model.nodes?.find(node => node.id === sharedId);
  const sharedFiles = new Set(explicitShared?.code);
  const runtime = hasRuntime ? (model.nodes ?? []).filter(node => node.id !== sharedId && node.id.startsWith(runtimePrefix))
    .sort((a, b) => byId(a.id, b.id)) : [];
  const runtimeIds = new Set(runtime.map(node => node.id));
  const parents = new Map(runtime.flatMap(node => (node.children ?? [])
    .filter(id => runtimeIds.has(id)).map(id => [id, node.id])));
  const scopes = [];
  for (const node of runtime) {
    const files = unique(node.code ?? []);
    nodes.set(node.id, {
      id: node.id, parent: parents.get(node.id) ?? null, kind: node.kind, title: node.title,
      description: node.role ?? '', files, methods: [], canExpand: false, source: 'runtime', split: false
    });
    const folder = node.id.slice(runtimePrefix.length);
    if (['app', 'service', 'folder', 'package'].includes(node.kind) && folder && !folder.startsWith('@')) {
      scopes.push({ id: node.id, folder });
    }
  }
  scopes.sort((a, b) => (b.folder === '.' ? 0 : b.folder.length) - (a.folder === '.' ? 0 : a.folder.length) ||
    byId(a.id, b.id));
  const ownerByFile = new Map([...analysis.files.keys()].map(file => [
    file, sharedFiles.has(file) ? undefined : scopes.find(({ folder }) => folder === '.' ||
      file === folder || file.startsWith(folder + '/'))?.id
  ]));

  const ownedFiles = new Map();
  for (const [file, owner] of ownerByFile) {
    if (!owner) continue;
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
  const hidden = new Set([...analysis.components.values()].filter(component =>
    component.files.length && component.files.every(evidenceOnlyFile)).map(component => component.id));
  const hiddenSupport = new Set();
  for (const component of analysis.components.values()) if (hidden.has(component.id)) {
    for (const file of component.files) if (testSupportFile(file) && !isNamedTest(file)) hiddenSupport.add(file);
  }
  function keep(component, parent, split) {
    const { id, keyEntities } = component;
    if (hidden.has(id)) return [];
    const key = componentId(id);
    const files = component.files.filter(file => !evidenceOnlyFile(file));
    const supportFiles = unique(component.files.filter(file => testSupportFile(file) && !isNamedTest(file)));
    const dropped = new Set(component.files.filter(file => evidenceOnlyFile(file))
      .flatMap(file => analysis.files.get(file)?.methods ?? []));
    const kept = new Set(files.flatMap(file => analysis.files.get(file)?.methods ?? []));
    const methods = component.methods.filter(method => !dropped.has(method) || kept.has(method));
    covers.set(id, [key]);
    nodes.set(key, {
      id: key, parent, kind: 'component', title: component.title, description: component.description,
      files, methods, keyEntities, ...looseBucket(component, files),
      ...(supportFiles.length && { supportFiles }),
      canExpand: component.children.length > 0, source: 'codeboarding', split
    });
    for (const child of component.children) keep(analysis.components.get(child), key, false);
    return [key];
  }

  function cover(id) {
    if (hidden.has(id)) return [];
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
  for (const file of hiddenSupport) {
    const owner = nodes.get(ownerByFile.get(file));
    if (owner) owner.supportFiles = unique([...(owner.supportFiles ?? []), file]);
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
    if (leaf) {
      const id = resolved(componentId(leaf));
      return nodes.has(id) ? id : undefined;
    }
    return commonAncestor(nodes, covers.get(component) ?? []);
  }
  const relations = analysis.relations.map(relation => {
    const projections = new Map();
    const classifyEdges = edges => !siteKinds ? edges : edges.map(edge => ({ ...edge,
      sites: edge.sites.map(site => ({ ...site, kind: siteKinds.get(site) ?? 'unknown' }))
    }));
    const edges = classifyEdges(relation.edges);
    for (const edge of edges) {
      addProjection(projections, callEndpoint(relation.from, edge.from), callEndpoint(relation.to, edge.to),
        edge.sites.map(site => ({ ...site, from: edge.from, to: edge.to })));
    }
    if (!relation.edges.length) {
      addProjection(projections, callEndpoint(relation.from), callEndpoint(relation.to), []);
    }
    const counts = siteKinds && callKindCounts(edges.flatMap(edge => edge.sites));
    const label = counts?.call ? 'calls' : counts?.render ? 'renders' : 'references';
    return { ...relation, edges, ...(counts && { label, analysisLabel: relation.label,
      kindCounts: counts, keyEdges: classifyEdges(relation.keyEdges ?? []) }),
      kind: 'calls', hasCallSites: edges.some(edge => edge.sites.some(hasLine)),
      projections: sortProjections(projections) };
  });

  const insideRuntime = id => ancestors(nodes, id).some(a => runtimeIds.has(a) && a !== runtimeGroup && !a.startsWith(runtimeGroup + '/'));
  const outsideIds = new Set(outsideMembers.map(member => member.id));
  const called = new Set();
  for (const relation of relations) {
    for (const { from, to, rows } of relation.projections) {
      if (!rows.some(hasLine) || !insideRuntime(from)) continue;
      const member = ancestors(nodes, to).find(id => outsideIds.has(id));
      if (member) called.add(member);
    }
  }
  nodes.delete(outside);
  const { analyzed, total_files: total, not_analyzed: skipped } = analysis.coverage;
  const metric = value => Number.isFinite(value) ? value : 'not reported';
  const groups = [
    [explicitShared ? sharedId : shared, 'Shared code', 'Called from the running system',
      outsideMembers.filter(node => called.has(node.id))],
    [outside, 'No recorded calls from the running system',
      `Static analysis coverage is partial (${metric(analyzed)} analyzed of ${metric(total)} files, ${metric(skipped)} not analyzed).`,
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
  const location = ({ file, line }) => JSON.stringify([file, line]);
  let staticTargets;
  function targetsCalledAt(site) {
    if (!staticTargets) {
      staticTargets = new Map();
      for (const edge of analysis.edges) for (const call of edge.sites) {
        const key = location(call);
        if (!staticTargets.has(key)) staticTargets.set(key, []);
        if (!siteKinds || siteKinds.get(call) === 'call') {
          staticTargets.get(key).push({ method: edge.to.id, column: call.column });
        }
      }
    }
    return (staticTargets.get(location(site)) ?? [])
      .filter(call => site.column === undefined || site.column === call.column).map(call => call.method);
  }
  const flows = hasRuntime ? (model.edges ?? []).filter(flow => runtimeEndpoint(flow.from) && runtimeEndpoint(flow.to))
    .map(flow => {
      const evidence = (flow.evidence ?? []).map(site => {
        // A legacy HTTP location in the destination's own scope is target evidence.
        return flow.kind === 'http' && !site.side && hasLine(site) && ownerByFile.get(site.file) === flow.to ?
          { ...site, side: 'to' } : site;
      }).sort(byLocation);
      const handlerSite = handler => ({ file: handler.file, line: handler.line, side: 'to', handlerLine: handler.handlerLine });
      const projections = new Map();
      function attributed(site, endpoint) {
        if (!hasLine(site)) return;
        const candidates = analysis.ownerOfLine(site.file, site.line).map(id => resolved(componentId(id)))
          .filter(id => ancestors(nodes, id).includes(endpoint));
        return commonAncestor(nodes, candidates);
      }
      const targetSites = evidence.filter(site => site.side === 'to');
      const callers = evidence.filter(site => site.side !== 'to');
      const targets = targetSites.flatMap(site => {
        if (!hasLine(site)) return [];
        const [method] = (analysis.files.get(site.file)?.methods ?? []).map(id => analysis.methods.get(id))
          .filter(({ start, end }) => start <= site.line && site.line <= end)
          .sort((a, b) => (a.end - a.start) - (b.end - b.start) || b.start - a.start || byId(a.id, b.id));
        const component = method && analysis.ownerOfMethod(method.id);
        const owner = component && resolved(componentId(component));
        return owner && ancestors(nodes, owner).includes(flow.to) ? [{ site, owner, method: method.id }] : [];
      });
      const paired = new Set();
      const solePair = callers.length === 1 && targets.length === 1 && targetSites.filter(hasLine).length === 1;
      for (const site of callers) {
        const source = attributed(site, flow.from) ?? flow.from;
        if (flow.kind === 'http' && site.handler) {
          const target = handlerSite(site.handler);
          const owner = attributed({ ...target, line: target.handlerLine ?? target.line }, flow.to) ?? flow.to;
          addProjection(projections, source, owner, [site, target]);
          continue;
        }
        const legacyTarget = !site.side && flow.kind !== 'http' ? attributed(site, flow.to) : undefined;
        // A single caller and resolved destination in one flow form an unambiguous pair.
        // With multiple candidates, require a matching static call at this caller's location.
        let matches = [];
        if (hasLine(site) && targets.length) {
          if (solePair) matches = targets;
          else {
            const called = targetsCalledAt(site);
            matches = targets.filter(target => called.includes(target.method));
          }
        }
        if (!matches.length) addProjection(projections, source, legacyTarget ?? flow.to, [site]);
        for (const target of matches) {
          paired.add(target.site);
          addProjection(projections, source, target.owner, [site, target.site]);
        }
      }
      const unpaired = targetSites.filter(site => !paired.has(site));
      if (unpaired.length || !callers.length) addProjection(projections, flow.from, flow.to, unpaired);
      const id = JSON.stringify([flow.from, flow.to, flow.kind, flow.label, evidence]);
      return { ...flow, id, evidence, projections: sortProjections(projections) };
    }).sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to) || byId(a.id, b.id)) : [];

  const rankFiles = rankComponentFiles(analysis, siteKinds);
  for (const node of nodes.values()) if (!node.keyEntities?.length && node.files.length) {
    node.mostCalledFiles = rankFiles(node.files, node.methods);
  }
  if (componentBoxes) for (const [id, boxes] of covers) componentBoxes.set(id, boxes);
  const unified = {
    nodes: [...nodes.values()].sort((a, b) => byId(a.id, b.id)), relations, flows,
    description: analysis.description, metadata: analysis.metadata, coverage: analysis.coverage, undeclared: analysis.undeclared
  };
  if (readmeDescription && !unified.description?.trim()) {
    unified.description = readmeDescription.text;
    unified.fromDocs = true;
    unified.descriptionSource = { file: readmeDescription.doc, line: readmeDescription.line };
  }
  Object.defineProperty(unified, 'intentAnalysis', { value: analysis });
  return unified;
}

function mergePresence(first, second) {
  if (first === true || second === true) return true;
  return first === null || second === null ? null : false;
}

function edgeChange(statuses, reasons, presence) {
  let status = 'unchanged';
  if (presence?.base === null || presence?.head === null) status = 'runtime-unavailable';
  else if (statuses.has('modified') || (statuses.has('added') || statuses.has('deleted')) &&
      presence?.base && presence?.head) status = 'modified';
  else if (statuses.has('added')) status = 'added';
  else if (statuses.has('deleted')) status = 'deleted';
  else if (statuses.has('runtime-unavailable')) status = 'runtime-unavailable';
  else if (statuses.has('content-unknown')) status = 'content-unknown';
  else if (statuses.has('regrouped')) status = 'regrouped';
  return { status, reasons: [...reasons.values()] };
}

function visibleGraph(unified, { expanded = [], selected, selectedIds = selected ? [selected] : [],
  mode = 'focused', separateInferred = false, preserveRelationProvenance = false,
  includeSelectedReferences = false, keepRuntime = false, separateChanges = false, siteLimit = 50 } = {}) {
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
  if (siteLimit === 0 && mode === 'all') {
    const endpoints = new Map();
    for (const member of [...unified.relations, ...unified.flows]) {
      for (const projection of member.projections) {
        const from = visibleEnd(projection.from);
        const to = visibleEnd(projection.to);
        if (from && to && from !== to) endpoints.set(edgeKey(from, to), { from, to });
      }
    }
    return { nodes: displayed, edges: [...endpoints.values()] };
  }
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
      const calls = member.kind === 'calls';
      if (mode !== 'changes' && calls && !siblings && mode !== 'all' &&
          !(mode === 'focused' && direction(from, to)) &&
          !(mode === 'same-level' && includeSelectedReferences && (touchesSelection(from) || touchesSelection(to)) &&
            projection.rows.some(row => row.kind === 'reference'))) continue;
      const rows = mode === 'same-level' && calls && !siblings ?
        projection.rows.filter(row => row.kind === 'reference') : projection.rows;
      const hasCallSites = calls && rows.some(hasLine);
      const kind = separateInferred && calls && (!member.isStatic || !hasCallSites) ? 'inferred' : member.kind;
      const provenance = preserveRelationProvenance && calls ? [kind, member.isStatic, hasCallSites] : kind;
      const id = edgeKey(from, to, separateChanges && unified.comparison ?
        [provenance, projection.change?.status ?? 'unchanged'] : provenance);
      if (!merged.has(id)) merged.set(id, { id, from, to, kind, labels: new Set(), members: new Set(),
        sites: new Map(), evidence: new Map(), statuses: new Set(), reasons: new Map(),
        ...(calls && { isStatic: true, hasCallSites: false }) });
      const edge = merged.get(id);
      if (calls) {
        edge.isStatic &&= member.isStatic;
        edge.hasCallSites ||= hasCallSites;
      }
      const change = projection.change;
      if (change) {
        if (change.status !== 'unchanged') edge.statuses.add(change.status);
        for (const reason of change.reasons) edge.reasons.set(JSON.stringify(reason), reason);
      }
      if (projection.presence) {
        edge.presence = {
          base: mergePresence(edge.presence?.base, projection.presence.base),
          head: mergePresence(edge.presence?.head, projection.presence.head)
        };
      }
      const label = calls ? member.label : member.detail || member.label;
      if (label) edge.labels.add(label);
      edge.members.add(member.id);
      const locations = calls ? edge.sites : edge.evidence;
      for (const row of rows) {
        const key = JSON.stringify([row.file, row.line, row.column, row.from?.id, row.to?.id, row.side, row.revisionSide, row.handler]);
        locations.set(key, row);
      }
    }
  }
  const edges = [...merged.values()].flatMap(({ labels, members, sites, evidence, statuses, reasons, ...edge }) => {
    const change = unified.comparison && edgeChange(statuses, reasons, edge.presence);
    if (mode === 'changes' && !(keepRuntime && edge.kind !== 'calls' && edge.kind !== 'inferred') &&
        (!change || change.status === 'unchanged') &&
        !touchesSelection(edge.from) && !touchesSelection(edge.to)) return [];
    const ordered = unique(labels);
    return [{
      ...edge, label: ordered.join(' / '), labels: ordered, count: members.size, members: unique(members),
      ...(change && { change }),
      sites: siteLimit ? [...sites.values()].sort(byLocation).slice(0, siteLimit) : [], siteCount: sites.size,
      evidence: [...evidence.values()].sort(byLocation).slice(0, 50), evidenceCount: evidence.size
    }];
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

const api = { composeUnified, visibleGraph, rankComponentFiles, isNamedTest, testDirectory, testSupportFile, evidenceOnlyFile };
if (typeof module === 'object' && module.exports) module.exports = api;
else globalThis.UnifiedModel = api;
