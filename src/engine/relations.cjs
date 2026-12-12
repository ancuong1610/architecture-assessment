'use strict';

// Relations between boxes, labelled by what flows across them.
// Scoping follows parseAnalysis: root relations connect LEAF boxes; a parent's relations
// connect its direct children. Edges exist only for real, resolved calls; imports alone give
// a relation with no key_edges.

const MAX_KEY_EDGES = 5;
const FALLBACK_LABEL = 'depends on';
const RESERVED = new Set(['calls', 'references']);

const byName = (a, b) => (a < b ? -1 : Number(a > b));

function crossingName(crossing) {
  const name = crossing.route || crossing.callee || (crossing.importOf ? 'imports ' + crossing.importOf : '');
  if (!name) return '';
  return RESERVED.has(name) ? name + '()' : name;
}

// crossings: [{ callee, route? } | { importOf }]; top name by count (ties lexical) + " +K more".
function relationLabel(crossings) {
  const counts = new Map();
  for (const crossing of crossings ?? []) {
    const name = crossingName(crossing);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (!counts.size) return FALLBACK_LABEL;
  const [top] = [...counts].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]))[0];
  return counts.size > 1 ? `${top} +${counts.size - 1} more` : top;
}

function lineages(clusters) {
  const leaves = new Map(); // file -> lineage of cluster ids, root first
  const parents = [];
  const visit = (list, lineage) => {
    for (const cluster of list) {
      const next = [...lineage, cluster.id];
      if (cluster.children.length) { parents.push(cluster.id); visit(cluster.children, next); }
      else for (const file of cluster.files) leaves.set(file, next);
    }
  };
  visit(clusters, []);
  return { leaves, parents };
}

function buildRelations(facts, clusters) {
  const { leaves, parents } = lineages(clusters);
  const routeOf = new Map();
  for (const route of [...(facts.routes ?? [])].sort((a, b) => byName(`${a.method} ${a.path}`, `${b.method} ${b.path}`))) {
    const text = `${String(route.method).toUpperCase()} ${route.path}`;
    if (route.symbol && !routeOf.has(route.symbol)) routeOf.set(route.symbol, text);
  }

  // One edge per symbol pair that crosses leaves.
  const edgeMap = new Map();
  for (const call of facts.calls) {
    const from = facts.symbols.get(call.from);
    const to = facts.symbols.get(call.to);
    if (!from || !to || call.from === call.to) continue;
    const a = leaves.get(from.file);
    const b = leaves.get(to.file);
    if (!a || !b || a.at(-1) === b.at(-1)) continue;
    const key = call.from + '\n' + call.to;
    let edge = edgeMap.get(key);
    if (!edge) { edge = { from: call.from, to: call.to, a, b, sites: new Map(), crossings: [] }; edgeMap.set(key, edge); }
    const site = [Math.max(1, call.line | 0), Math.max(0, call.column | 0)];
    edge.sites.set(site.join(':'), site);
    edge.crossings.push({ callee: call.callee, route: routeOf.get(call.to) });
  }
  const edgeList = [...edgeMap.values()].sort((x, y) => byName(x.from, y.from) || byName(x.to, y.to));
  const edges = edgeList.map((edge) => {
    edge.rowSites = [...edge.sites.values()].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    edge.callee = relationLabel(edge.crossings.map((c) => ({ callee: c.callee }))).replace(/ \+\d+ more$/, '');
    return [edge.from, edge.to, edge.rowSites, edge.callee];
  });

  // Group crossings by (scope, src, dst).
  const groups = new Map();
  const group = (scope, src, dst) => {
    const key = JSON.stringify([scope, src, dst]);
    if (!groups.has(key)) groups.set(key, { scope, src, dst, calls: [], imports: [], edges: [] });
    return groups.get(key);
  };
  const place = (a, b, add) => {
    add(group(null, a.at(-1), b.at(-1)));
    let depth = 0;
    while (depth < Math.min(a.length, b.length) && a[depth] === b[depth]) depth++;
    if (depth > 0 && depth < Math.min(a.length, b.length)) add(group(a[depth - 1], a[depth], b[depth]));
  };
  for (const edge of edgeList) place(edge.a, edge.b, (g) => { g.calls.push(...edge.crossings); g.edges.push(edge); });
  for (const imp of facts.imports) {
    const a = leaves.get(imp.fromFile);
    const b = leaves.get(imp.toFile);
    if (!a || !b || a.at(-1) === b.at(-1)) continue;
    const module = facts.files.get(imp.toFile)?.module;
    if (module) place(a, b, (g) => g.imports.push({ importOf: module }));
  }

  const rootRelations = [];
  const scoped = new Map(parents.map((id) => [id, []]));
  const sorted = [...groups.values()].sort((x, y) =>
    byName(x.scope ?? '', y.scope ?? '') || byName(x.src, y.src) || byName(x.dst, y.dst));
  for (const g of sorted) {
    const key_edges = g.edges
      .sort((x, y) => y.sites.size - x.sites.size || byName(x.from, y.from) || byName(x.to, y.to))
      .slice(0, MAX_KEY_EDGES)
      .map((edge) => [edge.from, edge.to, edge.callee]);
    const relation = {
      src_id: g.src, dst_id: g.dst, relation: relationLabel(g.calls.length ? g.calls : g.imports),
      is_static: true, key_edges
    };
    (g.scope === null ? rootRelations : scoped.get(g.scope)).push(relation);
  }
  return { edges, rootRelations, scoped };
}

module.exports = { buildRelations, relationLabel };
