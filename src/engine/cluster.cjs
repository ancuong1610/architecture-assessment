'use strict';
// Ported from CodeBoarding (MIT) © CodeBoarding contributors — static_analyzer/clustering/service.py, static_analyzer/clustering/names/frontier.py, static_analyzer/clustering/names/replay.py, static_analyzer/clustering/names/inventory.py @ 2fbae6b7
// Mechanics kept: a directory trie with single-child chains stepped through, a frontier of
// units that is opened level by level, and a deterministic replay (same input, same boxes).
// Differences: units are weighted by calls, imports and flow reach (no name roles), and a
// flat folder is split by Clauset-Newman-Moore modularity agglomeration.

const crypto = require('node:crypto');

const CALL_WEIGHT = 1.0;
const IMPORT_WEIGHT = 0.5;
const FLOW_WEIGHT = 0.5;
// An entry that reaches most of the repo says nothing about which files belong together.
const FLOW_REACH_CAP = 60;
// Repository + 7 box levels + file + symbol = 10 levels on the map.
const MAX_BOX_DEPTH = 7;

const byName = (a, b) => (a < b ? -1 : Number(a > b));
const dirOf = (file) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
const parentDir = (dir) => (dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '');

function clusterId(files) {
  return 'c' + crypto.createHash('sha1').update(files.join('\n')).digest('base64url').slice(0, 10);
}

// --- weights ------------------------------------------------------------------

// Symmetric file-pair weights: file -> (file -> weight).
function buildWeights(facts, reach, fileSet) {
  const adj = new Map();
  const add = (a, b, w) => {
    if (a === b || !fileSet.has(a) || !fileSet.has(b)) return;
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!adj.has(x)) adj.set(x, new Map());
      adj.get(x).set(y, (adj.get(x).get(y) ?? 0) + w);
    }
  };
  for (const call of facts.calls) {
    const from = facts.symbols.get(call.from)?.file;
    const to = facts.symbols.get(call.to)?.file;
    if (from && to) add(from, to, CALL_WEIGHT);
  }
  for (const imp of facts.imports) add(imp.fromFile, imp.toFile, IMPORT_WEIGHT);
  for (const set of reach.values()) {
    const members = [...set].filter((f) => fileSet.has(f)).sort(byName);
    if (members.length > FLOW_REACH_CAP) continue;
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) add(members[i], members[j], FLOW_WEIGHT);
  }
  return adj;
}

// --- directory trie -----------------------------------------------------------

function buildTrie(files) {
  const root = { files: [], children: new Map() };
  for (const file of files) {
    let node = root;
    const dir = dirOf(file);
    if (dir) {
      for (const part of dir.split('/')) {
        if (!node.children.has(part)) node.children.set(part, { files: [], children: new Map() });
        node = node.children.get(part);
      }
    }
    node.files.push(file);
  }
  return root;
}

function collapse(node) {
  while (node.files.length === 0 && node.children.size === 1) node = node.children.values().next().value;
  return node;
}

function collect(node) {
  const out = [...node.files];
  for (const child of node.children.values()) out.push(...collect(child));
  return out.sort(byName);
}

// --- Clauset-Newman-Moore over one flat set of files --------------------------

function cnm(files, adj, max) {
  const members = new Map(files.map((f) => [f, [f]])); // community id (its smallest file) -> files
  const nbr = new Map(files.map((f) => [f, new Map()]));
  let twoM = 0;
  for (const a of files) {
    for (const [b, w] of adj.get(a) ?? []) {
      if (a !== b && nbr.has(b)) { nbr.get(a).set(b, w); twoM += w; }
    }
  }
  if (twoM === 0) return null; // no evidence to split on
  const strength = new Map(files.map((f) => [f, [...nbr.get(f).values()].reduce((s, w) => s + w, 0)]));
  const gain = (i, j, w) => 2 * (w / twoM - (strength.get(i) * strength.get(j)) / (twoM * twoM));

  while (members.size > 1) {
    let best = null;
    for (const [i, row] of nbr) {
      for (const [j, w] of row) {
        if (i >= j) continue;
        const dq = gain(i, j, w);
        if (!best || dq > best.dq || (dq === best.dq && (i < best.i || (i === best.i && j < best.j)))) best = { i, j, dq };
      }
    }
    if (!best) {
      if (members.size <= max) break;
      // Disconnected leftovers over the cap: fold the two smallest communities together.
      const order = [...members.keys()].sort((a, b) => members.get(a).length - members.get(b).length || byName(a, b));
      best = { i: order[0] < order[1] ? order[0] : order[1], j: order[0] < order[1] ? order[1] : order[0], dq: 0 };
    } else if (best.dq <= 0 && members.size <= max) break;
    merge(best.i, best.j);
  }

  function merge(i, j) { // fold j into i (i < j so the smallest file stays the id)
    members.get(i).push(...members.get(j));
    members.delete(j);
    const rowI = nbr.get(i);
    const rowJ = nbr.get(j);
    rowI.delete(j);
    rowJ.delete(i);
    for (const [k, w] of rowJ) {
      rowI.set(k, (rowI.get(k) ?? 0) + w);
      const rowK = nbr.get(k);
      rowK.delete(j);
      rowK.set(i, (rowK.get(i) ?? 0) + w);
    }
    strength.set(i, strength.get(i) + strength.get(j));
    nbr.delete(j);
  }
  return [...members.values()].map((m) => m.sort(byName)).sort((a, b) => byName(a[0], b[0]));
}

// --- frontier -----------------------------------------------------------------

// One opening step: the directory children (plus loose files), or a modularity split.
function splitUnit(files, adj, max, cache) {
  const key = files.join('\n');
  if (cache.has(key)) return cache.get(key);
  let groups = null;
  const node = collapse(buildTrie(files));
  if (node.children.size > 0) {
    groups = [...node.children.values()].map(collect);
    if (node.files.length) groups.push([...node.files].sort(byName));
    groups.sort((a, b) => byName(a[0], b[0]));
  } else if (files.length > 1) {
    const comms = cnm(files, adj, max);
    if (comms && comms.length > 1) groups = comms;
  }
  cache.set(key, groups);
  return groups;
}

function commonDir(files) {
  let prefix = dirOf(files[0]).split('/');
  for (const f of files) {
    const parts = dirOf(f).split('/');
    let n = 0;
    while (n < prefix.length && n < parts.length && prefix[n] === parts[n]) n++;
    prefix = prefix.slice(0, n);
  }
  return prefix.join('/');
}

function weightBetween(adj, a, b) {
  const inB = new Set(b);
  let total = 0;
  for (const f of a) for (const [g, w] of adj.get(f) ?? []) if (inB.has(g)) total += w;
  return total;
}

function frontier(files, adj, { min, max }, cache) {
  const first = splitUnit(files, adj, max, cache);
  if (!first) return [files];
  let units = first;
  // Open the largest openable unit until there are enough boxes.
  while (units.length < min) {
    const order = units.map((u, i) => [u, i]).sort((a, b) => b[0].length - a[0].length || byName(a[0][0], b[0][0]));
    const pick = order.find(([u]) => splitUnit(u, adj, max, cache));
    if (!pick) break;
    units = [...units.slice(0, pick[1]), ...splitUnit(pick[0], adj, max, cache), ...units.slice(pick[1] + 1)];
  }
  // A dominant unit (over a third of all files) is opened even when there are enough units.
  while (units.length < max) {
    const order = units.map((u, i) => [u, i]).sort((a, b) => b[0].length - a[0].length || byName(a[0][0], b[0][0]));
    const pick = order.find(([u]) => splitUnit(u, adj, max, cache));
    if (!pick || pick[0].length * 3 <= files.length) break;
    units = [...units.slice(0, pick[1]), ...splitUnit(pick[0], adj, max, cache), ...units.slice(pick[1] + 1)];
  }
  // Too many: fold the smallest unit into the sibling it is most tied to.
  while (units.length > max) {
    let si = 0;
    for (let i = 1; i < units.length; i++) {
      if (units[i].length < units[si].length || (units[i].length === units[si].length && byName(units[i][0], units[si][0]) < 0)) si = i;
    }
    const small = units[si];
    const smallParent = parentDir(commonDir(small));
    let target = -1;
    let targetKey = null;
    units.forEach((u, i) => {
      if (i === si) return;
      const k = [-weightBetween(adj, small, u), parentDir(commonDir(u)) === smallParent ? 0 : 1, u[0]];
      if (!targetKey || k[0] < targetKey[0] || (k[0] === targetKey[0] && (k[1] < targetKey[1] || (k[1] === targetKey[1] && byName(k[2], targetKey[2]) < 0)))) {
        target = i;
        targetKey = k;
      }
    });
    const merged = [...units[target], ...small].sort(byName);
    units = units.filter((_, i) => i !== si && i !== target);
    units.push(merged);
    units.sort((a, b) => byName(a[0], b[0]));
  }
  return units;
}

function node(unit, adj, opts, cache, depth = 1) {
  let children = [];
  if (unit.length > opts.leafMax && depth < opts.maxDepth) {
    const sub = frontier(unit, adj, opts, cache);
    if (sub.length > 1) children = sub.map((u) => node(u, adj, opts, cache, depth + 1));
  }
  return { id: clusterId(unit), files: unit, children };
}

// Shared leading directory segments between a file and any file of a cluster.
function sharedDepth(cluster, file) {
  if (!file) return 0;
  const want = dirOf(file).split('/');
  let best = 0;
  for (const f of cluster.files) {
    const have = dirOf(f).split('/');
    let i = 0;
    while (i < want.length && i < have.length && want[i] && want[i] === have[i]) i++;
    best = Math.max(best, i);
  }
  return best;
}

// A leaf with no code (package markers, config objects, generated types) is not a box of its own: it joins the
// sibling leaf that shares most of its path. A parent left with one child becomes a leaf.
function foldEmptyLeaves(clusters, hasCode) {
  let list = clusters.map((c) => {
    // A subtree with no code at all is one code-free leaf, so it can fold at this level.
    const children = c.files.some(hasCode) ? foldEmptyLeaves(c.children, hasCode) : [];
    return { ...c, children: children.length > 1 ? children : [] };
  });
  for (;;) {
    const empty = list.find((c) => !c.children.length && c.files.length && !c.files.some(hasCode));
    const targets = list.filter((c) => c !== empty && !c.children.length && c.files.some(hasCode));
    if (!empty || !targets.length) break;
    // Most shared path; on a tie the sibling nearest the file's own level, so deeper folders stay whole.
    const depth = (c) => Math.min(...c.files.map((f) => (dirOf(f) ? dirOf(f).split('/').length : 0)));
    const target = targets.sort((a, b) => sharedDepth(b, empty.files[0]) - sharedDepth(a, empty.files[0])
      || depth(a) - depth(b) || b.files.length - a.files.length || byName(a.id, b.id))[0];
    const files = [...target.files, ...empty.files].sort(byName);
    list = list.filter((c) => c !== empty && c !== target);
    list.push({ id: clusterId(files), files, children: [] });
    list.sort((a, b) => byName(a.files[0], b.files[0]));
  }
  return list;
}

function clusterFiles(facts, reach, { min = 5, max = 9, leafMax = 12, maxDepth = MAX_BOX_DEPTH } = {}) {
  const all = [...facts.files.keys(), ...facts.shallow.keys()].sort(byName);
  if (all.length === 0) return [];
  const codeFiles = new Set();
  for (const sym of facts.symbols.values()) if (sym.kind !== 'module') codeFiles.add(sym.file);
  const hasCode = (f) => facts.shallow.has(f) || codeFiles.has(f);
  if (all.length < min) return foldEmptyLeaves(all.map((f) => ({ id: clusterId([f]), files: [f], children: [] })), hasCode);
  const adj = buildWeights(facts, reach ?? new Map(), new Set(all));
  const opts = { min, max, leafMax, maxDepth };
  const cache = new Map();
  return foldEmptyLeaves(frontier(all, adj, opts, cache).map((u) => node(u, adj, opts, cache)), hasCode);
}

module.exports = { clusterFiles, foldEmptyLeaves, buildWeights, clusterId, MAX_BOX_DEPTH };
