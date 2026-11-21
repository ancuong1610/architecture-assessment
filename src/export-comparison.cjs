const { createHash } = require('node:crypto');
const { boardingDiff } = require('./boarding-data.cjs');
const { importCodeBoarding } = require('./codeboarding.cjs');
const { readJson } = require('./snapshot.cjs');
const hash = value => createHash('sha256').update(value).digest('hex');

function exportMap(document) {
  const graph = importCodeBoarding(document, 'CodeBoarding export');
  const byId = new Map();
  const files = new Map();
  for (const node of graph.nodes) {
    if (node.kind !== 'file' || !node.parent) continue;
    if (!files.has(node.parent)) files.set(node.parent, []);
    files.get(node.parent).push(node.file);
  }
  for (const node of graph.nodes) {
    if (node.kind !== 'component' || node.file) continue;
    byId.set(node.id, {
      component_id: hash(node.id),
      name: node.label,
      description: node.description ?? '',
      comparisonKey: hash(JSON.stringify([node.label, node.description ?? '', node.parent ?? '', (files.get(node.id) ?? []).sort()])),
      can_expand: false,
      components: [],
      components_relations: [],
      file_methods: [],
      key_entities: []
    });
  }

  // A single diagram level preserves arrows between components at any depth.
  // CodeBoarding combines multiple arrows for the same ordered endpoint pair.
  const pairs = new Map();
  for (const edge of graph.edges) {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (!source || !target) continue;
    const key = JSON.stringify([source.component_id, target.component_id]);
    if (pairs.has(key)) continue;
    pairs.set(key, {
      src_id: source.component_id,
      dst_id: target.component_id,
      src_name: source.name,
      dst_name: target.name,
      relation: edge.description ?? '',
      evidence: edge.evidence ?? '',
      is_static: !edge.confidence,
      key_edges: [],
      all_edges: []
    });
  }

  return {
    components: [...byId.values()],
    components_relations: [...pairs.values()],
    methods_index: {}
  };
}

function summarize(items) {
  const added = items.filter(item => item.diff_status === 'added').length;
  const removed = items.filter(item => item.diff_status === 'deleted').length;
  const modified = items.filter(item => item.diff_status === 'modified').length;
  return { added, removed, modified };
}

function compareMaps(baseline, current) {
  const diff = boardingDiff(current, 'CodeBoarding export', baseline);
  const componentKeys = new Map(baseline.components.map(component => [component.component_id, component.comparisonKey]));
  for (const component of diff.components) {
    if (component.diff_status === 'unchanged' && component.comparisonKey !== componentKeys.get(component.component_id)) {
      component.diff_status = 'modified';
    }
  }
  const relationKey = edge => JSON.stringify([edge.src_id, edge.dst_id]);
  const relationDetail = edge => JSON.stringify([edge.relation, edge.evidence, edge.is_static]);
  const relationKeys = new Map(baseline.components_relations.map(edge => [relationKey(edge), relationDetail(edge)]));
  for (const edge of diff.components_relations) {
    if (edge.diff_status === 'unchanged' && relationDetail(edge) !== relationKeys.get(relationKey(edge))) edge.diff_status = 'modified';
  }
  const components = summarize(diff.components);
  const relations = summarize(diff.components_relations);
  const selfRelations = summarize(diff.components_relations.filter(edge => edge.src_id === edge.dst_id));
  const hasChanges = counts => counts.added || counts.removed || counts.modified;
  const summary = diff.components.length === 0 ? 'Both exports contain no components.' :
    !hasChanges(components) && !hasChanges(relations) ? 'No component or directed relation changes.' :
      `Components: ${components.added} added, ${components.modified} modified, ${components.removed} removed. Directed relations: ${relations.added} added, ${relations.modified} modified, ${relations.removed} removed.`;
  const limitation = hasChanges(selfRelations) ?
    ` Self-relations are listed without graph arrows: ${selfRelations.added} added, ${selfRelations.modified} modified, ${selfRelations.removed} removed.` : '';
  const changeDetails = (items, label) => items.filter(item => item.diff_status !== 'unchanged').slice(0, 100)
    .map(item => ({ status: item.diff_status, label: label(item) }));
  return {
    current: { ...current, description: 'Comparison of two CodeBoarding exports by component ID and directed endpoint pair.' },
    diff,
    status: summary + limitation,
    details: {
      components: changeDetails(diff.components, component => component.name),
      relations: changeDetails(diff.components_relations, edge => `${edge.src_name} → ${edge.dst_name}`),
      componentCount: components.added + components.modified + components.removed,
      relationCount: relations.added + relations.modified + relations.removed
    }
  };
}

function compareExports(baselineDocument, currentDocument) {
  return compareMaps(exportMap(baselineDocument), exportMap(currentDocument));
}

async function readExportComparison(baselineFile, currentFile) {
  async function load(file, role) {
    try {
      return exportMap(await readJson(file));
    } catch (error) {
      throw new Error(`${role} export: ${error.message}`, { cause: error });
    }
  }
  const [baseline, current] = await Promise.all([load(baselineFile, 'Baseline'), load(currentFile, 'Current')]);
  return compareMaps(baseline, current);
}

module.exports = { compareExports, readExportComparison };
