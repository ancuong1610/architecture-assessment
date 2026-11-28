'use strict';

const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;
const { createHash } = require('node:crypto');

const MAX_ANALYSIS_BYTES = 32 * 1024 * 1024;
const MAX_JSON_DEPTH = 96;
const MAX_COMPONENT_DEPTH = 32;
const MAX_RELATION_MEMBERS = 250_000;

const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
const unique = values => [...new Set(values)].sort(byId);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string';
const coordinate = minimum => value => Number.isInteger(value) && value >= minimum && value <= 0x7fffffff;
const line = coordinate(1);
const column = coordinate(0);
const validSite = ([row, col]) => line(row) && column(col);
const optionalHash = value => value == null || (string(value) && value.length <= 128);
const pair = (from, to) => JSON.stringify([from, to]);
const relationKey = (scope, from, to) => JSON.stringify([scope, from, to]);

function requireField(value, name, valid, expected) {
  if (!valid(value)) throw new Error('CodeBoarding analysis: ' + name + ' must be ' + expected);
  return value;
}

function checkDepth(value, depth = 0) {
  if (value === null || typeof value !== 'object') return;
  if (depth >= MAX_JSON_DEPTH) throw new Error('CodeBoarding analysis: JSON exceeds the nesting limit.');
  for (const key of Object.keys(value)) checkDepth(value[key], depth + 1);
}

const fingerprint = content => createHash('sha256').update(content).digest('hex');

function unifiedFingerprints(analysis, model) {
  return { analysisFingerprint: analysis.fingerprint, modelFingerprint: model ? fingerprint(JSON.stringify(model)) : null };
}

function hasUnifiedBinding(report) {
  return Object.hasOwn(report, 'analysisFingerprint') || Object.hasOwn(report, 'modelFingerprint');
}

function matchesUnifiedBinding(report, binding) {
  return Boolean(binding && report.analysisFingerprint === binding.analysisFingerprint &&
    report.modelFingerprint === binding.modelFingerprint);
}

function parseAnalysis(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  checkDepth(data);
  const field = requireField;
  field(data, 'document', record, 'an object');
  const metadata = field(data.metadata, 'metadata', record, 'an object');
  field(metadata.format_version, 'metadata.format_version', value => value === 'v1', '"v1"');
  const coverage = field(metadata.file_coverage_summary, 'metadata.file_coverage_summary', record, 'an object');
  const description = data.description === undefined ? '' : field(data.description, 'description', string, 'a string');
  const files = new Map();
  const methods = new Map();
  for (const [file, entry] of Object.entries(field(data.files, 'files', record, 'an object'))
    .sort(([a], [b]) => byId(a, b))) {
    const name = 'files[' + JSON.stringify(file) + ']';
    const rows = field(entry?.methods, name + '.methods', record, 'an object');
    const members = [];
    for (const [qualifiedName, row] of Object.entries(rows)) {
      const where = name + '.methods[' + JSON.stringify(qualifiedName) + ']';
      field(row, where, value => Array.isArray(value) && value.length === 5 &&
        line(value[0]) && line(value[1]) && value[0] <= value[1] && string(value[2]) &&
        string(value[3]) && optionalHash(value[3]) && string(value[4]),
      '[start, end, type, hash, id]');
      const [start, end, type, hash, id] = row;
      field(id, where + '[4]', value => value.length > 0 && !methods.has(value), 'a unique method id');
      methods.set(id, { id, qualifiedName, file, start, end, type, hash });
      members.push(id);
    }
    files.set(file, { file, methods: members.sort(byId),
      contentHash: field(entry.content_hash, name + '.content_hash', optionalHash, 'a hash string when present'),
      moduleHash: field(entry.module_hash, name + '.module_hash', optionalHash, 'a hash string when present') });
  }

  const components = new Map();
  const methodOwners = new Map();
  const fileOwners = new Map();
  const lineages = new Map();
  const declarations = [];
  function visit(list, parent, lineage, where) {
    if (list?.length && lineage.length >= MAX_COMPONENT_DEPTH) {
      throw new Error('CodeBoarding analysis: components exceed the nesting limit.');
    }
    return field(list, where, Array.isArray, 'an array').map((entry, index) => {
      const name = where + '[' + index + ']';
      const id = field(entry?.component_id, name + '.component_id',
        value => string(value) && value.length > 0 && !components.has(value), 'a unique component id');
      const component = {
        id, parent, depth: lineage.length,
        title: field(entry.name, name + '.name', string, 'a string'),
        description: field(entry.description, name + '.description', string, 'a string'),
        canExpand: field(entry.can_expand, name + '.can_expand', value => typeof value === 'boolean', 'a boolean'),
        keyEntities: field(entry.key_entities, name + '.key_entities', Array.isArray, 'an array').map((entity, i) => {
          const key = name + '.key_entities[' + i + ']';
          const qualifiedName = field(entity?.qualified_name, key + '.qualified_name', string, 'a string');
          const start = field(entity.reference_start_line, key + '.reference_start_line', value => value == null || line(value), 'a positive line or null');
          const end = field(entity.reference_end_line, key + '.reference_end_line', value => value == null ||
            (line(value) && (start == null || start <= value)), 'a line at or after the start, or null');
          return {
            qualifiedName,
            file: field(entity.reference_file, key + '.reference_file', value => value == null || string(value), 'a path or null'),
            line: start, endLine: end
          };
        })
      };
      components.set(id, component);
      const ancestors = [...lineage, id];
      component.children = visit(entry.components, id, ancestors, name + '.components');
      if (component.children.length) {
        component.methods = unique(component.children.flatMap(child => components.get(child).methods));
      } else {
        lineages.set(id, ancestors);
        component.methods = unique(field(entry.file_methods ?? [], name + '.file_methods', Array.isArray, 'an array')
          .map((method, i) => {
            field(method, name + '.file_methods[' + i + ']', value => methods.has(value), 'a listed method id');
            field(method, name + '.file_methods[' + i + ']', value => !methodOwners.has(value), 'owned by one leaf');
            methodOwners.set(method, id);
            return method;
          }));
      }
      component.files = unique(component.methods.map(method => methods.get(method).file).filter(Boolean));
      if (!component.children.length) {
        for (const file of component.files) {
          if (!fileOwners.has(file)) fileOwners.set(file, []);
          fileOwners.get(file).push(id);
        }
      }
      declarations.push([id, entry.components_relations, name + '.components_relations']);
      return id;
    }).sort(byId);
  }

  const roots = visit(data.components, null, [], 'components');
  declarations.push([null, data.components_relations, 'components_relations']);
  const edgesByPair = new Map();
  function endpoint(id) {
    const { file, start, end, qualifiedName } = methods.get(id);
    return { id, qualifiedName, file: file || undefined, line: start, endLine: end };
  }
  function readEdge(row, index) {
    const name = 'edges[' + index + ']';
    field(row, name, value => Array.isArray(value) && [3, 4].includes(value.length), '[source, target, sites, description?]');
    const from = endpoint(field(row[0], name + '[0]', value => methods.has(value), 'a listed method id'));
    const to = endpoint(field(row[1], name + '[1]', value => methods.has(value), 'a listed method id'));
    const sites = field(row[2], name + '[2]', Array.isArray, 'an array').map((site, i) => {
      const [line, column] = field(site, name + '[2][' + i + ']', value =>
        Array.isArray(value) && value.length === 2 && validSite(value), '[line, column]');
      return { file: from.file, line, column };
    }).sort((a, b) => a.line - b.line || a.column - b.column);
    const label = row.length === 4 ? field(row[3], name + '[3]', string, 'a string') : '';
    const id = pair(from.id, to.id);
    field(id, name, value => !edgesByPair.has(value), 'a unique method pair');
    const edge = { id, from, to, label, sites };
    edgesByPair.set(id, edge);
    return edge;
  }
  const edges = field(data.edges, 'edges', Array.isArray, 'an array').map(readEdge)
    .sort((a, b) => byId(a.from.id, b.from.id) || byId(a.to.id, b.to.id));

  const relationsByKey = new Map();
  for (const [scope, list, where] of declarations) {
    field(list, where, Array.isArray, 'an array').forEach((entry, index) => {
      const name = where + '[' + index + ']';
      const from = field(entry?.src_id, name + '.src_id', value => components.has(value), 'a listed component id');
      const to = field(entry.dst_id, name + '.dst_id', value => components.has(value), 'a listed component id');
      const label = field(entry.relation, name + '.relation', string, 'a string');
      const isStatic = field(entry.is_static, name + '.is_static', value => typeof value === 'boolean', 'a boolean');
      const keyEdges = field(entry.key_edges, name + '.key_edges', Array.isArray, 'an array').map((row, i) => {
        const key = name + '.key_edges[' + i + ']';
        field(row, key, value => Array.isArray(value) && [2, 3].includes(value.length) && value.every(string),
          '[source, target, description?]');
        const edge = field(edgesByPair.get(pair(row[0], row[1])), key, Boolean, 'a listed method edge');
        return { ...edge, label: row[2] ?? '' };
      }).sort((a, b) => byId(a.id, b.id) || byId(a.label, b.label));
      const key = relationKey(scope, from, to);
      if (!relationsByKey.has(key)) relationsByKey.set(key, []);
      const id = JSON.stringify([scope, from, to, label, isStatic, keyEdges.map(edge => [edge.id, edge.label])]);
      relationsByKey.get(key).push({ id, scope, from, to, label, isStatic, keyEdges, edges: [] });
    });
  }

  let undeclared = 0;
  let relationMembers = 0;
  for (const edge of edges) {
    const from = lineages.get(methodOwners.get(edge.from.id)) ?? [];
    const to = lineages.get(methodOwners.get(edge.to.id)) ?? [];
    const declared = new Set();
    if (from.length && to.length) {
      // The v1 engine declares root relations between leaves, including leaves of one root component.
      for (const relation of relationsByKey.get(relationKey(null, from.at(-1), to.at(-1))) ?? []) declared.add(relation);
      let depth = 0;
      while (depth < Math.min(from.length, to.length) && from[depth] === to[depth]) depth++;
      if (depth > 0 && depth < Math.min(from.length, to.length)) {
        const key = relationKey(from[depth - 1], from[depth], to[depth]);
        for (const relation of relationsByKey.get(key) ?? []) declared.add(relation);
      }
    }
    if (!declared.size) undeclared++;
    relationMembers += declared.size;
    if (relationMembers > MAX_RELATION_MEMBERS) throw new Error('CodeBoarding analysis: relation memberships exceed the size limit.');
    for (const relation of declared) relation.edges.push(edge);
  }
  const relations = [...relationsByKey.values()].flat().sort((a, b) =>
    byId(a.scope ?? '', b.scope ?? '') || byId(a.from, b.from) || byId(a.to, b.to) || byId(a.id, b.id));
  for (const owners of fileOwners.values()) owners.sort(byId);
  const ownersOfFile = file => [...(fileOwners.get(file) ?? [])];

  function ownerOfLine(file, line) {
    const candidates = (files.get(file)?.methods ?? []).map(id => methods.get(id))
      .filter(method => method.start <= line && line <= method.end)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start) || b.start - a.start || byId(a.id, b.id));
    const owner = methodOwners.get(candidates[0]?.id);
    return owner ? [owner] : ownersOfFile(file);
  }

  return {
    metadata, description, coverage, roots, edges, relations, undeclared,
    fingerprint: fingerprint(typeof json === 'string' ? json : JSON.stringify(data)),
    files, methods: new Map([...methods].sort(([a], [b]) => byId(a, b))),
    components: new Map([...components].sort(([a], [b]) => byId(a, b))),
    ownerOfMethod: id => methodOwners.get(id), ownerOfLine, ownersOfFile
  };
}

async function readAnalysisText(file, { preserveBOM = false } = {}) {
  const handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_ANALYSIS_BYTES) {
      throw new Error('CodeBoarding analysis: expected a regular file within the size limit (32 MiB).');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error('CodeBoarding analysis: the file changed while reading. Refresh and try again.');
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBOM }).decode(bytes.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

async function readAnalysis(file) {
  return parseAnalysis(await readAnalysisText(file));
}

module.exports = { parseAnalysis, readAnalysis, readAnalysisText, unifiedFingerprints, hasUnifiedBinding, matchesUnifiedBinding };
