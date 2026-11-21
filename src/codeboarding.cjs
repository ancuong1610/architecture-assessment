const { localPath } = require('./snapshot.cjs');

function importCodeBoarding(data, project) {
  const version = data?.metadata?.format_version;
  if (!Array.isArray(data?.components) || (version !== undefined && version !== 'v1')) {
    throw new Error('Expected CodeBoarding analysis.json with a legacy or v1 format.');
  }

  const nodes = [];
  const edges = [];
  const symbols = new Map();
  const legacyNames = new Map();
  const components = new Map();
  const warnings = ['Imported claims reflect the exported snapshot. Confirm source locations and freshness against the open workspace.'];
  let skipped = 0;
  const used = new Set();
  const add = node => {
    if (!used.has(node.id)) {
      nodes.push(node);
      used.add(node.id);
    }
  };
  const fileNode = (parent, file) => {
    const id = JSON.stringify(['file', parent, file]);
    add({ id, parent, label: file.split('/').at(-1), kind: 'file', file, line: 1 });
    return id;
  };
  const sourceLine = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;

  if (version === 'v1') {
    for (const [file, entry] of Object.entries(data.files ?? {})) {
      if (!localPath(file)) { skipped++; continue; }
      for (const [name, row] of Object.entries(entry?.methods ?? {})) {
        if (Array.isArray(row) && typeof row[4] === 'string') {
          symbols.set(row[4], { file, label: name, kind: typeof row[2] === 'string' ? row[2].toLowerCase() : 'symbol',
            line: sourceLine(row[0]), endLine: sourceLine(row[1]) });
        }
      }
    }
  }
  if (version === undefined) {
    for (const [id, method] of Object.entries(data.methods_index ?? {})) {
      const file = method?.file_path;
      const label = method?.qualified_name;
      if (!localPath(file) || typeof label !== 'string') { skipped++; continue; }
      legacyNames.set(JSON.stringify([file, label]), id);
      symbols.set(id, { file, label, kind: typeof method.type === 'string' ? method.type.toLowerCase() : 'symbol',
        line: sourceLine(method.start_line), endLine: sourceLine(method.end_line) });
    }
  }

  function addSymbol(key, parent) {
    const symbol = symbols.get(key);
    if (!symbol) { skipped++; return; }
    add({ ...symbol, id: 'codeboarding-symbol:' + key, parent: fileNode(parent, symbol.file) });
  }

  const relationLists = [data.components_relations];
  function visit(component, parent, depth) {
    if (depth > 40) throw new Error('CodeBoarding component nesting exceeds the importer limit.');
    if (typeof component?.component_id !== 'string' || typeof component.name !== 'string' || components.has(component.component_id)) {
      throw new Error('CodeBoarding component IDs and names must be present and IDs unique.');
    }
    const id = 'codeboarding:' + component.component_id;
    components.set(component.component_id, id);
    add({ id, parent, label: component.name, kind: 'component',
      description: typeof component.description === 'string' ? component.description : undefined });
    relationLists.push(component.components_relations);
    for (const file of Array.isArray(component.assigned_files) ? component.assigned_files : []) {
      if (localPath(file)) fileNode(id, file);
      else skipped++;
    }
    for (const member of Array.isArray(component.file_methods) ? component.file_methods : []) {
      if (typeof member === 'string') addSymbol(member, id);
      else if (version === undefined && localPath(member?.file_path) && Array.isArray(member.methods)) {
        for (const name of member.methods) addSymbol(legacyNames.get(JSON.stringify([member.file_path, name])), id);
      } else skipped++;
    }
    if (version === undefined) {
      for (const entity of Array.isArray(component.key_entities) ? component.key_entities : []) {
        const file = entity?.reference_file;
        if (!localPath(file) || typeof entity.qualified_name !== 'string') continue;
        if (used.has('codeboarding-symbol:' + legacyNames.get(JSON.stringify([file, entity.qualified_name])))) continue;
        add({ id: JSON.stringify(['entity', id, file, entity.qualified_name]), parent: fileNode(id, file),
          label: entity.qualified_name, kind: 'symbol', file,
          line: sourceLine(entity.reference_start_line), endLine: sourceLine(entity.reference_end_line) });
      }
    }
    for (const child of Array.isArray(component.components) ? component.components : []) visit(child, id, depth + 1);
  }

  const pairs = new Set();
  function symbolEdge(from, to, sites, description) {
    if (typeof from !== 'string' || typeof to !== 'string') { skipped++; return; }
    const source = 'codeboarding-symbol:' + from;
    const target = 'codeboarding-symbol:' + to;
    if (!used.has(source) || !used.has(target)) { skipped++; return; }
    const callSites = (Array.isArray(sites) ? sites : []).filter(site => sourceLine(site?.line))
      .map(site => ({ line: site.line, column: sourceLine(site.column) ?? 1 }));
    const line = callSites[0]?.line;
    const pair = JSON.stringify([from, to, line]);
    if (pairs.has(pair)) return;
    pairs.add(pair);
    edges.push({ source, target, kind: 'imported symbol edge', file: symbols.get(from).file, line, callSites,
      description: typeof description === 'string' ? description : undefined });
  }

  for (const component of data.components) visit(component, undefined, 0);
  for (const list of relationLists) {
    for (const link of Array.isArray(list) ? list : []) {
      const source = components.get(link?.src_id);
      const target = components.get(link?.dst_id);
      if (source && target) edges.push({ source, target, kind: link.is_static ? 'imported static relation' : 'imported relation',
        description: typeof link.relation === 'string' ? link.relation : undefined,
        evidence: typeof link.evidence === 'string' ? link.evidence : undefined,
        confidence: link.is_static ? undefined : 'inferred' });
      else skipped++;
      if (version === undefined) {
        for (const key of ['key_edges', 'all_edges']) {
          for (const edge of Array.isArray(link?.[key]) ? link[key] : []) {
            symbolEdge(edge?.source, edge?.target, edge?.call_sites, edge?.description);
          }
        }
      }
    }
  }
  for (const row of Array.isArray(data.edges) ? data.edges : []) {
    if (!Array.isArray(row)) { skipped++; continue; }
    const sites = Array.isArray(row[2]) ? row[2].filter(Array.isArray).map(([line, column]) => ({ line, column })) : [];
    symbolEdge(row[0], row[1], sites, row[3]);
  }

  if (skipped) warnings.push(skipped + ' imported paths or references could not be mapped.');
  if (nodes.length > 50000 || edges.length > 100000) throw new Error('This export exceeds the interactive graph size limit.');
  return { project: typeof data.metadata?.repo_name === 'string' ? data.metadata.repo_name : project,
    description: typeof data.description === 'string' ? data.description : undefined,
    origin: 'CodeBoarding ' + (version ?? 'legacy export'), nodes, edges, warnings,
    coverage: { filesAnalyzed: new Set(nodes.map(node => node.file).filter(Boolean)).size, filesSkipped: skipped } };
}

module.exports = { importCodeBoarding };
