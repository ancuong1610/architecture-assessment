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
const listFiles = (names, roleOf) => names.slice(0, 6).map((name, index) => roleOf(index) ?
  `${name} (${roleOf(index).toLowerCase()})` : name).join(', ') + (names.length > 6 ? `, and ${names.length - 6} more` : '');
function looseBucket(component, files) {
  if (!looseTitle.test(component.title) || !files.length) return {};
  const folder = commonFolder(files);
  const names = files.map(file => file.split('/').at(-1));
  const direct = files.every(file => file.split('/').length === folder.split('/').filter(Boolean).length + 1);
  const title = files.length === 1 ? (fileRole(files[0]) ? fileRole(files[0]) + ' \u00b7 ' + names[0] : names[0]) :
    folderLabel(folder) + (direct ? ' \u00b7 top-level files' : ' \u00b7 other files');
  let description = component.description;
  if (!description?.trim()) {
    if (direct) {
      description = `Files directly in ${folder || '.'}/, not in a subfolder: ${listFiles(names, i => fileRole(files[i]))}.`;
    } else {
      const groups = new Map();
      for (const file of files) {
        const dir = file.split('/').slice(0, -1).join('/');
        const label = dir === folder ? 'directly in ' + (folder || '.') + '/' : 'in ' + dir.slice(folder ? folder.length + 1 : 0) + '/';
        (groups.get(label) ?? groups.set(label, []).get(label)).push(file.split('/').at(-1));
      }
      description = `Files in ${folder || '.'}/ and its subfolders: ` +
        [...groups].map(([label, list]) => `${label}: ${list.join(', ')}`).join('; ') + '.';
    }
  }
  return { title, description, analysisTitle: component.title };
}

// A group the analysis named after one of its files misleads when it holds several unrelated files.
const stemOf = file => { const base = file.split('/').at(-1); const dot = base.lastIndexOf('.'); return dot > 0 ? base.slice(0, dot) : base; };
function renameByStems(node) {
  if (node.source !== 'codeboarding' || node.analysisTitle || !node.files?.length) return;
  const stems = [...new Set(node.files.map(stemOf))];
  if (stems.length < 2) return;
  const folder = commonFolder(node.files);
  if (folderLabel(folder).toLowerCase() === node.title.toLowerCase()) return;
  const named = node.files.filter(file => folderLabel(stemOf(file)).toLowerCase() === node.title.toLowerCase());
  if (named.length !== 1) return;
  const order = (node.mostCalledFiles ?? []).filter(file => node.files.includes(file));
  const ranked = [...new Set([...order, ...[...node.files].sort(byId)].map(stemOf))];
  let prefix = ranked.reduce((common, stem) => { let i = 0; while (i < common.length && common[i] === stem[i]) i++; return common.slice(0, i); }, ranked[0]);
  prefix = prefix.slice(0, Math.max(prefix.lastIndexOf('_'), prefix.lastIndexOf('-')) + 1);
  const usePrefix = prefix.length >= 4 && ranked.every(stem => stem.length > prefix.length);
  const labels = usePrefix ? ranked.map(stem => stem.slice(prefix.length)) : ranked;
  // The first three names only: a title never carries "+N" (the description lists every file).
  const shown = labels.slice(0, 3).join(', ');
  const original = node.title;
  node.analysisTitle = original;
  node.title = usePrefix ? `${prefix.slice(0, -1)}: ${shown}` : shown;
  if (!node.description?.trim()) {
    node.description = `The analysis named this group after ${named[0].split('/').at(-1)}; it holds ${node.files.length} files: ` +
      listFiles(node.files.map(file => file.split('/').at(-1)), () => undefined) + '.';
  }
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

// One analysis location can carry several edges (a class and its constructor). It is one site.
const kindRank = { call: 4, render: 3, reference: 2, unknown: 1 };
const rankOf = site => kindRank[site.kind] ?? 0;
const siteLocationKey = row => JSON.stringify([row.file, row.line, row.column, row.side, row.revisionSide, row.handler]);
const targetOf = ({ id, qualifiedName, file, line } = {}) => id === undefined ? undefined : { id, qualifiedName, file, line };
function mergeSite(prior, row) {
  const winner = rankOf(row) > rankOf(prior) ? row : prior;
  const targets = [...(prior.targets ?? []), ...(row.targets ?? [])];
  const seen = new Set();
  return { ...winner, ...(targets.length && { targets: targets.filter(target => !seen.has(target.id) && seen.add(target.id)) }) };
}
function distinctSites(rows) {
  const found = new Map();
  for (const row of rows) {
    const key = siteLocationKey(row);
    found.set(key, found.has(key) ? mergeSite(found.get(key), row) : row);
  }
  return [...found.values()];
}

const callKindCounts = sites => {
  const counts = { call: 0, render: 0, reference: 0, unknown: 0 };
  for (const site of distinctSites(sites)) counts[site.kind]++;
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

const manifestDependencyFields = ['dependencies', 'devDependencies', 'peerDependencies'];
// A package.json reduced to what the Shared code rule needs: its name and the packages it declares.
function parseManifest(file, text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const dependencies = unique(manifestDependencyFields.flatMap(field =>
    data[field] && typeof data[field] === 'object' ? Object.keys(data[field]) : []));
  return { file, ...(typeof data.name === 'string' && data.name && { name: data.name }), dependencies };
}

// Workspace packages that the manifest of a runtime app (or of a package it declares) depends on.
function declaredPackages(manifests, apps) {
  const byName = new Map(manifests.filter(manifest => manifest.name).map(manifest => [manifest.name, manifest]));
  const byFile = new Map(manifests.map(manifest => [manifest.file, manifest]));
  const declared = new Map();
  for (const app of apps) {
    const manifest = byFile.get(app.folder === '.' ? 'package.json' : app.folder + '/package.json');
    if (!manifest) continue;
    const pending = [...manifest.dependencies];
    const seen = new Set();
    while (pending.length) {
      const name = pending.pop();
      const target = byName.get(name);
      if (!target || seen.has(name)) continue;
      seen.add(name);
      if (!declared.has(name)) declared.set(name, { dir: target.file.replace(/\/?[^/]*$/, ''), by: [] });
      const by = declared.get(name).by;
      if (!by.some(entry => entry.file === manifest.file)) by.push({ title: app.title, file: manifest.file });
      pending.push(...target.dependencies);
    }
  }
  return [...declared.values()].filter(({ dir }) => dir && dir !== '.');
}

function composeUnified({ model, analysis, componentBoxes, siteKinds, readmeDescription, manifests = [] }) {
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
      scopes.push({ id: node.id, folder, kind: node.kind });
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

  // The analysis can cluster a file into a component whose other files live in another folder. Re-home such a
  // stray into the sibling box that holds that folder, and say so on both boxes.
  const methodOwner = new Map();
  const fileOwner = new Map();
  const dirOf = file => file.split('/').slice(0, -1).join('/');
  const homeOf = files => {
    const counts = new Map();
    for (const file of files) counts.set(dirOf(file), (counts.get(dirOf(file)) ?? 0) + 1);
    const [best] = [...counts].sort(([a, x], [b, y]) => y - x || byId(a, b));
    return best && best[1] * 2 > files.length ? best[0] : undefined;
  };
  const underDir = (file, dir) => dir === '' || file.startsWith(dir + '/');
  const hasChildren = id => [...nodes.values()].some(node => node.parent === id);
  const codeLeaves = [...nodes.values()].filter(node => node.source === 'codeboarding' && !hasChildren(node.id))
    .sort((a, b) => byId(a.id, b.id));
  for (const leaf of codeLeaves) {
    if (leaf.files.length < 2) continue;
    const home = homeOf(leaf.files);
    if (home === undefined) continue;
    const strays = leaf.files.filter(file => !underDir(file, home));
    if (!strays.length) continue;
    const siblings = codeLeaves.filter(node => node !== leaf && node.parent === leaf.parent && node.files.length)
      .map(node => ({ node, home: homeOf(node.files) }));
    const unplaced = [];
    for (const file of strays) {
      const targets = siblings.filter(({ home: other }) => other === dirOf(file));
      if (targets.length !== 1) { unplaced.push(file); continue; }
      const { node: dest } = targets[0];
      const moving = new Set(analysis.files.get(file)?.methods ?? []);
      leaf.files = leaf.files.filter(item => item !== file);
      leaf.methods = leaf.methods.filter(method => !moving.has(method));
      dest.files = unique([...dest.files, file]);
      dest.methods = unique([...dest.methods, ...moving]);
      for (const method of moving) methodOwner.set(method, dest.id);
      fileOwner.set(file, dest.id);
      (leaf.movedOut ??= []).push({ file, to: dest.id, toTitle: dest.title });
      (dest.movedIn ??= []).push({ file, from: leaf.id, fromTitle: leaf.title });
      // A generated loose-bucket description lists its files; rebuild it so the count stays true.
      if (dest.analysisTitle) {
        const rebuilt = looseBucket({ title: dest.analysisTitle, description: '' }, dest.files);
        if (rebuilt.description && /^Files (?:directly )?in /.test(dest.description ?? '')) dest.description = rebuilt.description;
      }
    }
    if (unplaced.length) leaf.strays = unplaced;
    if (leaf.movedOut) {
      const gone = new Set(leaf.movedOut.map(item => item.file));
      leaf.keyEntities = leaf.keyEntities?.filter(entity => !gone.has(entity.file));
    }
  }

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
      const id = methodOwner.get(ref.id) ?? resolved(componentId(leaf));
      return nodes.has(id) ? id : undefined;
    }
    return commonAncestor(nodes, covers.get(component) ?? []);
  }
  // The engine declares one leaf relation at the root and again at the parent scope, with the same edges.
  const declared = new Set();
  const distinctRelations = analysis.relations.filter(relation => {
    const key = JSON.stringify([relation.from, relation.to, relation.label, relation.isStatic,
      relation.edges.map(edge => edge.id).sort(), (relation.keyEdges ?? []).map(edge => [edge.id, edge.label]).sort()]);
    return !declared.has(key) && declared.add(key);
  });
  const relations = distinctRelations.map(relation => {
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
  // Safe-static analysis resolves no calls across workspace packages. A package declared as a dependency
  // of a runtime app by its manifest is shared code even when no call was recorded.
  const manifestPackages = declaredPackages(manifests, scopes.filter(scope => ['app', 'service'].includes(scope.kind))
    .map(scope => ({ folder: scope.folder, title: nodes.get(scope.id).title })));
  for (const member of outsideMembers) {
    if (called.has(member.id)) {
      member.sharedBy = 'calls';
      continue;
    }
    // A component may keep its files in its parts, so read the whole subtree.
    const files = unique([...nodes.values()].filter(node => ancestors(nodes, node.id).includes(member.id))
      .flatMap(node => node.files));
    const owners = files.map(file => manifestPackages.find(({ dir }) => file.startsWith(dir + '/')));
    if (!files.length || owners.some(owner => !owner)) continue;
    called.add(member.id);
    member.sharedBy = 'manifest';
    member.declaredBy = [...new Set(owners)].flatMap(owner => owner.by).filter((entry, index, all) =>
      all.findIndex(other => other.file === entry.file) === index);
  }
  nodes.delete(outside);
  const { analyzed, total_files: total, not_analyzed: skipped } = analysis.coverage;
  const metric = value => Number.isFinite(value) ? value : 'not reported';
  const groups = [
    [explicitShared ? sharedId : shared, 'Shared code', 'Called from the running system',
      outsideMembers.filter(node => called.has(node.id))],
    [outside, 'Tools and scripts',
      'Static analysis recorded no calls between these and the running system. ' +
      `Coverage is partial (${metric(analyzed)} analyzed of ${metric(total)} files, ${metric(skipped)} not analyzed).`,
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
    // A group whose only member is a component with parts adds no level: its parts become the group's.
    const group = nodes.get(id);
    for (;;) {
      const kids = [...nodes.values()].filter(node => node.parent === group.id);
      const [only] = kids;
      if (kids.length !== 1 || only.source !== 'codeboarding' ||
        ![...nodes.values()].some(node => node.parent === only.id)) break;
      for (const node of nodes.values()) if (node.parent === only.id) {
        node.parent = group.id;
        if (only.sharedBy) Object.assign(node, { sharedBy: only.sharedBy, ...(only.declaredBy && { declaredBy: only.declaredBy }) });
      }
      if (group.componentDescription === undefined) group.componentDescription = only.description;
      if (only.keyEntities?.length) group.keyEntities = (group.keyEntities ?? []).concat(only.keyEntities);
      nodes.delete(only.id);
      replaced.set(only.id, group.id);
      for (const [component, boxes] of covers) covers.set(component, unique(boxes.map(box => box === only.id ? group.id : box)));
      for (const relation of relations) for (const projection of relation.projections) {
        if (projection.from === only.id) projection.from = group.id;
        if (projection.to === only.id) projection.to = group.id;
      }
    }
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
        const candidates = (fileOwner.has(site.file) ? [fileOwner.get(site.file)] :
          analysis.ownerOfLine(site.file, site.line).map(id => resolved(componentId(id))))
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
        const owner = component && (methodOwner.get(method.id) ?? resolved(componentId(component)));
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
  for (const node of nodes.values()) renameByStems(node);
  for (const node of nodes.values()) {
    for (const item of node.movedOut ?? []) if (nodes.get(item.to)) item.toTitle = nodes.get(item.to).title;
    for (const item of node.movedIn ?? []) if (nodes.get(item.from)) item.fromTitle = nodes.get(item.from).title;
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
      for (const row of rows) {
        if (calls) {
          const key = siteLocationKey(row);
          const next = targetOf(row.to) ? { ...row, targets: [targetOf(row.to)] } : row;
          edge.sites.set(key, edge.sites.has(key) ? mergeSite(edge.sites.get(key), next) : next);
        } else {
          edge.evidence.set(JSON.stringify([row.file, row.line, row.column, row.from?.id, row.to?.id, row.side, row.revisionSide, row.handler]), row);
        }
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

// Each box level shows at most `max` boxes: the biggest (by files), kept boxes (a selection and its parents) first.
// The rest leave the drawn model with everything inside them and are listed per level in `more`.
const LEVEL_MAX = 12;
function capLevels(unified, { max = LEVEL_MAX, keep = [] } = {}) {
  const byKey = new Map(unified.nodes.map(node => [node.id, node]));
  const kept = new Set();
  for (const id of keep) for (let node = byKey.get(id); node && !kept.has(node.id); node = byKey.get(node.parent)) kept.add(node.id);
  const levels = new Map();
  for (const node of unified.nodes) {
    const parent = byKey.has(node.parent) ? node.parent : null;
    if (!levels.has(parent)) levels.set(parent, []);
    levels.get(parent).push(node);
  }
  const hidden = new Set();
  const more = [];
  for (const [parent, members] of levels) {
    if (members.length <= max) continue;
    const ranked = [...members].sort((a, b) => Number(kept.has(b.id)) - Number(kept.has(a.id)) ||
      (b.files?.length ?? 0) - (a.files?.length ?? 0) || String(a.title).localeCompare(String(b.title)) || a.id.localeCompare(b.id));
    const rest = ranked.slice(max);
    for (const node of rest) hidden.add(node.id);
    more.push({ parent, boxes: rest.map(node => ({ id: node.id, title: node.title, files: node.files?.length ?? 0 })) });
  }
  if (!hidden.size) return unified.more?.length ? { ...unified, more: [] } : unified;
  const gone = id => { for (let node = byKey.get(id); node; node = byKey.get(node.parent)) if (hidden.has(node.id)) return true; return false; };
  const nodes = unified.nodes.filter(node => !gone(node.id))
    .map(node => node.children?.some(id => hidden.has(id)) ? { ...node, children: node.children.filter(id => !hidden.has(id)) } : node);
  return { ...unified, nodes, more: more.sort((a, b) => String(a.parent ?? '').localeCompare(String(b.parent ?? ''))) };
}

// --- file and symbol levels: call flows below a leaf box ---------------------------------------
const FLOW_DRAWN_MAX = 12;
const FLOW_FALLBACK_STARTS = 3;
const baseName = file => file.split('/').at(-1);

// The level below a leaf box (`boxId`: its files) or inside one file (`file`, of box `boxId` when given: its classes and
// top-level functions).
// `analysis` has the parsed v1 shape: components (id -> { title, files, children }), methods, edges and ownerOfMethod.
// Nodes are laid out in breadth-first call order from the level's entries (flows.json), else from its most-called nodes.
function flowLevel(analysis, flows, { boxId, file } = {}) {
  const empty = { nodes: [], edges: [], unreached: [], more: 0, overflow: [], startedFrom: 'most-called' };
  const methodsOf = path => (analysis.files.get(path)?.methods ?? []).map(id => analysis.methods.get(id)).filter(Boolean);
  const boxTitle = id => analysis.components.get(id)?.title || 'Another box';
  let box;
  let scopeFiles;
  if (file !== undefined) {
    if (!analysis.files.has(file)) return empty;
    scopeFiles = new Set([file]);
    box = boxId ?? methodsOf(file).map(method => analysis.ownerOfMethod(method.id)).find(Boolean);
  } else {
    const component = analysis.components.get(boxId);
    if (!component) return empty;
    box = boxId;
    scopeFiles = new Set(component.files.filter(path => !evidenceOnlyFile(path) && analysis.files.has(path)));
  }

  // Each method maps to the node that draws it: its file, or at the symbol level its outermost class or function.
  const nodeOf = new Map();
  const info = new Map();
  if (file === undefined) {
    for (const path of [...scopeFiles].sort(byId)) {
      const id = 'file:' + path;
      info.set(id, { id, title: baseName(path), kind: 'file', file: path, line: 1 });
      for (const method of methodsOf(path)) nodeOf.set(method.id, id);
    }
  } else {
    const symbols = methodsOf(file).filter(method => method.type !== 'MODULE');
    for (const method of symbols) {
      const outer = symbols.filter(other => other.start <= method.start && method.end <= other.end)
        .sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start || byId(a.id, b.id))[0];
      const id = 'sym:' + outer.id;
      if (!info.has(id)) info.set(id, { id, title: outer.qualifiedName, kind: 'symbol', file, line: outer.start });
      nodeOf.set(method.id, id);
    }
  }
  if (!info.size) return empty;

  // Calls out of the scope end in one stub per target box (inside the same box at the symbol level: per target file).
  const stubOf = method => {
    if (!method?.file) return undefined;
    const owner = analysis.ownerOfMethod(method.id);
    if (file !== undefined && owner && owner === box) {
      return { id: 'stub:file:' + method.file, title: baseName(method.file), kind: 'stub', file: method.file, line: method.start };
    }
    if (!owner) return undefined;
    return { id: 'stub:' + owner, title: boxTitle(owner), kind: 'stub', file: method.file, line: method.start };
  };
  const out = new Map();
  const incoming = new Map();
  for (const edge of analysis.edges) {
    // Most-called counts every caller, inside the scope or not.
    const callee = nodeOf.get(edge.to.id);
    if (callee && callee !== nodeOf.get(edge.from.id)) incoming.set(callee, (incoming.get(callee) ?? 0) + 1);
    const from = nodeOf.get(edge.from.id);
    if (!from) continue;
    const target = analysis.methods.get(edge.to.id);
    let to = nodeOf.get(edge.to.id);
    if (!to && !scopeFiles.has(target?.file)) {
      const stub = stubOf(target);
      if (!stub) continue;
      if (!info.has(stub.id)) info.set(stub.id, stub);
      to = stub.id;
    }
    if (!to || to === from) continue;
    if (!out.has(from)) out.set(from, new Map());
    const calls = out.get(from);
    if (!calls.has(to)) calls.set(to, { line: Infinity, names: new Map(), count: 0 });
    const call = calls.get(to);
    call.count++;
    const line = Math.min(...edge.sites.map(site => site.line), Infinity);
    call.line = Math.min(call.line, line);
    const name = target?.type === 'MODULE' ? baseName(target.file) : target?.qualifiedName ?? edge.to.id;
    call.names.set(name, Math.min(call.names.get(name) ?? Infinity, line));
  }

  // Start nodes: entries (and the first step of their paths) inside the scope, else the most-called nodes.
  const inScope = [...info.values()].filter(node => node.kind !== 'stub');
  const at = (path, line) => {
    if (file === undefined) return scopeFiles.has(path) ? 'file:' + path : undefined;
    if (path !== file) return undefined;
    const around = inScope.filter(node => {
      const method = analysis.methods.get(node.id.slice(4));
      return method.start <= line && line <= method.end;
    });
    return around[0]?.id ?? inScope.filter(node => node.line >= line).sort((a, b) => a.line - b.line)[0]?.id;
  };
  const starts = [];
  const pathsByEntry = new Map((flows?.paths ?? []).map(item => [item.entry, item]));
  for (const entry of flows?.entries ?? []) {
    const first = pathsByEntry.get(entry.id)?.steps?.[0];
    for (const id of [at(entry.file, entry.line), first && (nodeOf.get(first.symbol) ?? at(first.file, first.line))]) {
      if (id && info.has(id) && !starts.includes(id)) starts.push(id);
    }
  }
  // Without entries: at most 3 roots (no caller inside the level, at least one call made), most calls first; what
  // their trace does not reach goes to "N more". Only when every node sits in a cycle: the 3 most-called nodes.
  const callsMade = id => [...(out.get(id)?.values() ?? [])].reduce((sum, call) => sum + call.count, 0);
  const calledInside = new Set([...out.values()].flatMap(calls => [...calls.keys()]).filter(id => info.get(id).kind !== 'stub'));
  let startedFrom = starts.length ? 'entries' : 'roots';
  if (!starts.length) {
    starts.push(...inScope.filter(node => !calledInside.has(node.id) && callsMade(node.id) > 0)
      .sort((a, b) => callsMade(b.id) - callsMade(a.id) || byId(a.title, b.title) || byId(a.id, b.id))
      .slice(0, FLOW_FALLBACK_STARTS).map(node => node.id));
  }
  if (!starts.length) {
    startedFrom = 'most-called';
    starts.push(...inScope.sort((a, b) => (incoming.get(b.id) ?? 0) - (incoming.get(a.id) ?? 0) || byId(a.title, b.title) ||
      byId(a.id, b.id)).slice(0, FLOW_FALLBACK_STARTS).map(node => node.id));
  }

  // Breadth-first in call order (first call line, then name).
  const order = new Map();
  const placed = [];
  const place = (id, depth) => { order.set(id, placed.length); placed.push({ ...info.get(id), depth }); };
  for (const id of starts) place(id, 0);
  for (let index = 0; index < placed.length; index++) {
    const node = placed[index];
    const calls = [...(out.get(node.id) ?? [])].sort(([a, x], [b, y]) => x.line - y.line || byId(a, b));
    for (const [to] of calls) if (!order.has(to)) place(to, node.depth + 1);
  }
  const reachCache = new Map();
  const reaches = (from, target) => {
    if (!reachCache.has(from)) {
      const seen = new Set([from]);
      const queue = [from];
      while (queue.length) for (const next of (out.get(queue.shift()) ?? new Map()).keys()) if (!seen.has(next)) { seen.add(next); queue.push(next); }
      reachCache.set(from, seen);
    }
    return reachCache.get(from).has(target);
  };
  const drawn = placed.slice(0, FLOW_DRAWN_MAX);
  const overflow = placed.slice(FLOW_DRAWN_MAX).map(({ id, title, kind, file: path, line }) => ({ id, title, kind, file: path, line }));
  let step = 0;
  const nodes = drawn.map(node => node.kind === 'stub' ? node : { ...node, step: ++step });
  const shown = new Set(nodes.map(node => node.id));
  const edges = [];
  for (const node of drawn) {
    for (const [to, call] of [...(out.get(node.id) ?? [])].sort(([a, x], [b, y]) => x.line - y.line || byId(a, b))) {
      if (!shown.has(to)) continue;
      const names = [...call.names].sort(([a, x], [b, y]) => x - y || byId(a, b)).map(([name]) => name);
      const label = names[0] + (names.length > 1 ? ` +${names.length - 1} more` : '');
      // A back edge returns to an earlier node and closes a cycle (its target can reach its caller); drawn once per cycle.
      const back = info.get(to).kind !== 'stub' && order.get(to) <= order.get(node.id) && reaches(to, node.id);
      edges.push({ from: node.id, to, label, ...(back && { back: true }) });
    }
  }
  let unreached = inScope.filter(node => !order.has(node.id)).sort((a, b) => byId(a.file, b.file) || a.line - b.line)
    .map(({ id, title, file: path, line }) => ({ id, title, file: path, line }));
  if (startedFrom === 'roots') {
    overflow.push(...unreached.map(node => ({ ...node, kind: info.get(node.id).kind })));
    unreached = [];
  }
  return { nodes, edges, unreached, more: overflow.length, overflow, startedFrom };
}

// The analysis shape flowLevel reads, rebuilt in the view from the map's boxes and the host's call graph
// ({ methods: [[id, qualifiedName, file, start, end, type]], edges: [[from, to, line]] }). Boxes keep their map ids and titles.
function flowSource(unified, callGraph) {
  if (!unified?.nodes || !Array.isArray(callGraph?.methods) || !Array.isArray(callGraph?.edges)) return undefined;
  const methods = new Map();
  const files = new Map();
  for (const [id, qualifiedName, file, start, end, type] of callGraph.methods) {
    methods.set(id, { id, qualifiedName, file, start, end, type });
    if (!files.has(file)) files.set(file, { file, methods: [] });
    files.get(file).methods.push(id);
  }
  const edges = callGraph.edges.filter(([from, to]) => methods.has(from) && methods.has(to))
    .map(([from, to, line]) => ({ from: { id: from }, to: { id: to }, sites: line ? [{ line }] : [] }));
  const components = new Map();
  const owners = new Map();
  for (const node of unified.nodes) {
    components.set(node.id, { id: node.id, title: node.title, files: node.files ?? [], children: node.children ?? [] });
    if (!node.children?.length && node.source === 'codeboarding') for (const method of node.methods ?? []) owners.set(method, node.id);
  }
  return { files, methods, edges, components, ownerOfMethod: id => owners.get(id) };
}

const api = { composeUnified, parseManifest, visibleGraph, rankComponentFiles, isNamedTest, testDirectory, testSupportFile, evidenceOnlyFile,
  flowLevel, flowSource, capLevels, LEVEL_MAX };
if (typeof module === 'object' && module.exports) module.exports = api;
else globalThis.UnifiedModel = api;
