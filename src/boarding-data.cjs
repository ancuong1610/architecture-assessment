const { createHash } = require('node:crypto');

// The installed CodeBoarding webview accepts its view data over the VS Code
// message channel. Keep the translation independent from either editor host.
function boardingData(graph) {
  const supporting = 'assessment:supporting';
  const hasApplications = graph.coverage?.workspacePackages > 0 && graph.coverage?.fastApiRoutes > 0;
  const sourceNodes = hasApplications ? [
    { id: supporting, kind: 'component', label: 'Supporting code', description: 'Documentation tooling, frontend tests and repository scripts.' },
    ...graph.nodes.map(node => !node.parent && ['docs', 'frontend', 'tools'].includes(node.label)
      ? { ...node, parent: supporting, label: node.label === 'frontend' ? 'Frontend tooling and tests' : node.label }
      : node)
  ] : graph.nodes;
  const nodes = new Map(sourceNodes.map(node => [node.id, node]));
  const changed = new Map(graph.changes?.files.map(({ file, status }) => [file, status]));
  const components = new Map();
  const scopes = new Map();
  const methods = new Map();
  const fileGroups = new Map();
  const methodsIndex = Object.create(null);

  for (const node of sourceNodes) {
    if (node.kind !== 'component') continue;
    components.set(node.id, {
      name: node.label,
      description: node.description ?? '',
      component_id: node.id,
      can_expand: false,
      components: [],
      components_relations: [],
      key_entities: [],
      file_methods: []
    });
    fileGroups.set(node.id, new Map());
  }

  function lineage(id) {
    if (scopes.has(id)) return scopes.get(id);
    const result = [];
    const seen = new Set();
    for (let node = nodes.get(id); node && !seen.has(node.id); node = nodes.get(node.parent)) {
      seen.add(node.id);
      if (components.has(node.id)) result.unshift(node.id);
    }
    scopes.set(id, result);
    return result;
  }

  const roots = [];
  const segment = id => createHash('sha256').update(id).digest('hex').slice(0, 16);
  for (const [id, component] of components) {
    const chain = lineage(id);
    component.component_id = chain.map(segment).join('.');
    const parent = components.get(chain.at(-2));
    (parent ? parent.components : roots).push(component);
    if (parent) parent.can_expand = true;
  }

  // Include root-level files (for example standalone CLI repositories).
  const looseId = 'assessment:workspace-files';
  function owner(node) {
    const component = lineage(node.id).at(-1);
    if (component) return component;
    if (!components.has(looseId)) {
      const loose = { name: 'Workspace files', component_id: segment(looseId), description: 'Source files in the workspace root.',
        can_expand: false, components: [], components_relations: [], key_entities: [], file_methods: [] };
      components.set(looseId, loose);
      roots.push(loose);
      fileGroups.set(looseId, new Map());
    }
    return looseId;
  }

  function status(file) {
    return ({ A: 'added', D: 'deleted', '?': 'added' })[changed.get(file)] ??
      (changed.has(file) ? 'modified' : 'unchanged');
  }

  for (const node of sourceNodes) {
    if (!node.file) continue;
    const id = owner(node);
    const groups = fileGroups.get(id);
    const path = node.file;
    if (!groups.has(path)) groups.set(path, { file_path: path, file_status: status(path), methods: [] });
    const line = node.line ?? 1;
    const entry = {
      qualified_name: node.kind === 'file' ? path.split('/').at(-1) :
        [path, node.label, line].join(':'),
      file_path: path,
      start_line: line,
      end_line: node.endLine ?? line,
      node_type: node.kind.toUpperCase(),
      status: 'unchanged'
    };
    const key = path + '|' + entry.qualified_name;
    methods.set(node.id, key);
    methodsIndex[key] = entry;
    if (node.kind !== 'file' && node.kind !== 'component') groups.get(path).methods.push(entry);
  }

  function componentLineage(node) {
    const ids = lineage(node.id);
    return ids.length ? ids : node.file ? [owner(node)] : [];
  }

  const relations = new Map();
  const rootRelations = [];
  for (const edge of graph.edges) {
    const from = nodes.get(edge.source);
    const to = nodes.get(edge.target);
    if (!from || !to) continue;
    const sourcePath = componentLineage(from);
    const targetPath = componentLineage(to);
    let index = 0;
    while (sourcePath[index] && sourcePath[index] === targetPath[index]) index++;
    const source = components.get(sourcePath[index]);
    const target = components.get(targetPath[index]);
    if (!source || !target) continue;
    const key = JSON.stringify([source.component_id, target.component_id]);
    if (!relations.has(key)) {
      const relation = {
        relation: '', evidence: '', src_id: source.component_id, dst_id: target.component_id,
        src_name: source.name, dst_name: target.name, is_static: true, key_edges: [], all_edges: []
      };
      relations.set(key, { relation, descriptions: new Set(), keys: new Set() });
      (components.get(sourcePath[index - 1])?.components_relations ?? rootRelations).push(relation);
    }
    const { relation, descriptions, keys } = relations.get(key);
    const assertion = edge.method && edge.route
      ? edge.method + ' ' + edge.route + ' · inferred HTTP match'
      : edge.description ?? edge.kind;
    descriptions.add(assertion);
    if (edge.evidence && !relation.evidence) relation.evidence = edge.evidence;
    if (edge.confidence === 'inferred') relation.is_static = false;
    const sourceKey = methods.get(edge.source);
    const targetKey = methods.get(edge.target);
    if (!sourceKey || !targetKey) continue;
    const callerFile = methodsIndex[sourceKey].file_path;
    const line = edge.file === callerFile && edge.line ? edge.line : undefined;
    const call = { source: sourceKey, target: targetKey, description: assertion,
      call_sites: line ? edge.callSites?.length ? edge.callSites : [{ line, column: 1 }] : [] };
    const callKey = JSON.stringify([sourceKey, targetKey, line, assertion]);
    if (keys.has(callKey)) continue;
    keys.add(callKey);
    if (edge.confidence === 'inferred') relation.key_edges.push(call);
    relation.all_edges.push(call);
  }

  for (const { relation, descriptions } of relations.values()) {
    relation.relation = [...descriptions].slice(0, 5).join(' · ');
  }

  for (const [id, component] of components) {
    component.file_methods = [...fileGroups.get(id).values()].sort((a, b) => a.file_path.localeCompare(b.file_path));
    const count = component.file_methods.length;
    if (!component.description) component.description = count
      ? count + (count === 1 ? ' source file' : ' source files')
      : component.components.map(child => child.name).slice(0, 5).join(', ');
    component.key_entities = component.file_methods.flatMap(group => group.methods.slice(0, 1)).slice(0, 5)
      .map(method => ({ qualified_name: method.qualified_name, reference_file: method.file_path,
        reference_start_line: method.start_line, reference_end_line: method.end_line }));
  }

  const mapped = new Set([...fileGroups.values()].flatMap(groups => [...groups.keys()]));
  const total = changed.size;
  for (const group of graph.baseline?.nodes ?? []) if (group.file) mapped.add(group.file);
  const mappedChanges = [...changed.keys()].filter(file => mapped.has(file)).length;
  const coverage = total && graph.changes?.base !== 'HEAD' ?
    ` · ${mappedChanges} of ${total} changed paths mapped to source components` : '';
  return {
    description: (graph.description || graph.overview?.summary || 'Source architecture of ' + graph.project) + coverage,
    metadata: { repo_name: graph.project },
    components: roots.filter(component => component.file_methods.length || component.can_expand),
    components_relations: rootRelations,
    methods_index: methodsIndex
  };
}

function boardingDiff(data, baseCommit, baseline, changes = []) {
  const inputs = new Map(changes.map(row => [row.file, row.status]));
  function compareRelations(current, former) {
    if (!baseline) return [];
    const key = edge => JSON.stringify([edge.src_id, edge.dst_id]);
    const left = new Set(former.map(key));
    const right = new Set(current.map(key));
    return [
      ...current.map(edge => ({ ...edge, diff_status: left.has(key(edge)) ? 'unchanged' : 'added' })),
      ...former.filter(edge => !right.has(key(edge))).map(edge => ({ ...edge, diff_status: 'deleted' }))
    ];
  }

  function project(component, previous) {
    const own = component.file_methods.filter(group => group.file_status !== 'unchanged').map(group => group.file_path);
    for (const group of previous?.file_methods ?? []) {
      if (inputs.get(group.file_path) === 'D') own.push(group.file_path);
    }
    const children = compareComponents(component.components, previous?.components ?? []);
    const files = [...new Set([...own, ...children.flatMap(child => child.modified_files)])];
    const relations = compareRelations(component.components_relations, previous?.components_relations ?? []);
    return { ...component, modified_files: files,
      diff_status: baseline && !previous ? 'added' : files.length || relations.some(edge => edge.diff_status !== 'unchanged') ? 'modified' : 'unchanged',
      components: children, components_relations: relations };
  }

  function removed(component) {
    const children = component.components.map(removed);
    return { ...component, diff_status: 'deleted', components: children,
      modified_files: [...component.file_methods.map(group => group.file_path), ...children.flatMap(child => child.modified_files)] };
  }

  function compareComponents(current, former) {
    const earlier = new Map(former.map(component => [component.component_id, component]));
    const later = new Set(current.map(component => component.component_id));
    return [
      ...current.map(component => project(component, earlier.get(component.component_id))),
      ...former.filter(component => !later.has(component.component_id)).map(removed)
    ];
  }

  return { baseCommit, components: compareComponents(data.components, baseline?.components ?? []),
    components_relations: compareRelations(data.components_relations, baseline?.components_relations ?? []) };
}

module.exports = { boardingData, boardingDiff };
