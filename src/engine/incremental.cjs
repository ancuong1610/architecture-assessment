'use strict';
// Derived from CodeBoarding (MIT License, Copyright (c) CodeBoarding): diagram_analysis/incremental_update.py, infra/repo_utils/change_detector.py
// Iterative placement: unchanged files keep their previous box, deleted files leave, added or changed files join
// the box they are most connected to, and a box keeps its id when its files barely moved. Pure: no I/O.

const { clusterFiles, buildWeights, foldEmptyLeaves, clusterId, MAX_BOX_DEPTH } = require('./cluster.cjs');

const REBUILD_SHARE = 0.25;
const KEEP_JACCARD = 0.8;
const NEW_TOP_MIN = 3;
const LEAF_MAX = 12;

const byName = (a, b) => (a < b ? -1 : Number(a > b));
const dirParts = file => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')).split('/') : []);
const topDir = file => (file.includes('/') ? file.slice(0, file.indexOf('/')) : null);

// Content hash per mapped file; files the engine cannot parse are compared by line count only.
function fileHashes(facts) {
  const hashes = new Map();
  for (const [file, info] of facts.files) hashes.set(file, info.hash);
  for (const [file, info] of facts.shallow) hashes.set(file, `lines:${info.lineCount}`);
  return hashes;
}

function codeFilesOf(facts) {
  const code = new Set(facts.shallow.keys());
  for (const sym of facts.symbols.values()) if (sym.kind !== 'module') code.add(sym.file);
  return code;
}

const MAX_STATE_DEPTH = 32;
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string';

// A state is used only when every entry has the shape this engine writes and no parent chain is deeper than
// MAX_STATE_DEPTH (or loops), so a damaged file can neither throw nor recurse without end. Anything else: a full run.
function validState(state) {
  if (!plain(state) || state.version !== 1 || !isText(state.generator) || !plain(state.files) || !plain(state.boxes)) return false;
  for (const entry of Object.values(state.files)) if (!plain(entry) || !isText(entry.hash) || !isText(entry.box)) return false;
  for (const box of Object.values(state.boxes)) {
    if (!plain(box) || !Array.isArray(box.files) || !box.files.every(isText) || !(box.parent == null || isText(box.parent))) return false;
  }
  const depth = new Map();
  for (const start of Object.keys(state.boxes)) {
    const chain = [];
    let id = start;
    while (id != null && !depth.has(id) && Object.hasOwn(state.boxes, id)) {
      chain.push(id);
      if (chain.length > MAX_STATE_DEPTH) return false;
      id = state.boxes[id].parent;
    }
    let level = id != null && depth.has(id) ? depth.get(id) : 0;
    for (const node of chain.reverse()) depth.set(node, ++level);
    if (level > MAX_STATE_DEPTH) return false;
  }
  return true;
}

function detectChanges(hashes, state) {
  const added = [];
  const changed = [];
  const deleted = [];
  for (const [file, hash] of hashes) {
    const before = state.files[file];
    if (!before) added.push(file);
    else if (before.hash !== hash) changed.push(file);
  }
  for (const file of Object.keys(state.files)) if (!hashes.has(file)) deleted.push(file);
  return { added: added.sort(byName), changed: changed.sort(byName), deleted: deleted.sort(byName) };
}

function jaccard(a, b) {
  const set = new Set(a);
  let both = 0;
  for (const f of b) if (set.has(f)) both++;
  const union = set.size + b.length - both;
  return union ? both / union : 0;
}

// Gives each box a previous id when its files overlap a previous box's by Jaccard >= 0.8 (best pairs first,
// one previous box per new box); every other box gets the id of its file set.
function matchIds(clusters, previousBoxes) {
  const nodes = new Map();
  const walk = list => { for (const c of list) { nodes.set(c, nodes.size); walk(c.children); } };
  walk(clusters);
  const byFile = new Map();
  for (const [id, box] of Object.entries(previousBoxes)) {
    if (!Array.isArray(box?.files)) continue;
    for (const f of box.files) {
      if (!byFile.has(f)) byFile.set(f, new Set());
      byFile.get(f).add(id);
    }
  }
  const pairs = [];
  nodes.forEach((index, node) => {
    const candidates = new Set();
    for (const f of node.files) for (const id of byFile.get(f) ?? []) candidates.add(id);
    for (const id of candidates) {
      const score = jaccard(previousBoxes[id].files, node.files);
      if (score >= KEEP_JACCARD) pairs.push({ index, id, score });
    }
  });
  pairs.sort((a, b) => b.score - a.score || a.index - b.index || byName(a.id, b.id));
  const kept = new Map();
  const taken = new Set();
  const assigned = new Map();
  for (const { index, id } of pairs) {
    if (assigned.has(index) || taken.has(id)) continue;
    assigned.set(index, id);
    taken.add(id);
  }
  const used = new Set(taken);
  const renumber = list => list.map(c => {
    let id = assigned.get(nodes.get(c));
    if (id) kept.set(id, id);
    else {
      id = clusterId(c.files);
      for (let n = 2; used.has(id); n++) id = clusterId([...c.files, `#${n}`]);
    }
    used.add(id);
    return { id, files: c.files, children: renumber(c.children) };
  });
  return { clusters: renumber(clusters), kept };
}

// Leading directory segments a file shares with the closest file of a leaf.
function sharedDepth(files, file) {
  const want = dirParts(file);
  let best = 0;
  for (const f of files) {
    const have = dirParts(f);
    let i = 0;
    while (i < want.length && i < have.length && want[i] === have[i]) i++;
    if (i > best) best = i;
  }
  return best;
}

// Rebuilds the previous tree from the state: nodes with an empty file list, children in stored order.
function previousTree(state) {
  const nodes = new Map();
  for (const [id, box] of Object.entries(state.boxes)) nodes.set(id, { id, files: [], children: [], parent: box?.parent ?? null });
  const roots = [];
  for (const node of nodes.values()) {
    const parent = node.parent !== null ? nodes.get(node.parent) : null;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  // A parent loop in a damaged state leaves boxes out of reach: such a state is not used.
  let reached = 0;
  for (const stack = [...roots]; stack.length;) { reached++; stack.push(...stack.pop().children); }
  return reached === nodes.size ? { nodes, roots } : null;
}

// Leaf boxes of a new top-level folder: one leaf when small, else the engine's grouping over those files only.
function newTopBox(files, facts, reach) {
  if (files.length <= LEAF_MAX) return { id: clusterId(files), files, children: [] };
  const keep = new Set(files);
  const only = map => new Map([...map].filter(([f]) => keep.has(f)));
  // The new box is itself one level, so its parts get one level less.
  const sub = clusterFiles({ ...facts, files: only(facts.files), shallow: only(facts.shallow) }, reach,
    { maxDepth: MAX_BOX_DEPTH - 1 });
  return sub.length === 1 ? sub[0] : { id: clusterId(files), files, children: sub };
}

// `seedBoxes` (id -> {files, name, ...}) stands in for the state's boxes when there is no usable state, so a map
// written before boxes-state.json existed keeps its box names by the same Jaccard rule.
function placeIncrementally(facts, reach, previousState, { codeFiles = codeFilesOf(facts), generator, full = false, seedBoxes } = {}) {
  const hashes = fileHashes(facts);
  const none = { added: [], changed: [], deleted: [] }; // no usable previous map: nothing to compare with
  const hasCode = f => codeFiles.has(f);
  const rebuild = (reason, changed, previousBoxes) => {
    const fresh = clusterFiles(facts, reach);
    const { clusters, kept } = previousBoxes ? matchIds(fresh, previousBoxes) : { clusters: fresh, kept: new Map() };
    return { clusters, kept, rebuilt: true, reason, changed };
  };
  if (full) return rebuild('full rebuild requested', none);
  // Only an explicit full run drops stored names; every other rebuild keeps boxes that barely moved.
  if (!validState(previousState)) return rebuild('no previous map', none, plain(seedBoxes) ? seedBoxes : undefined);
  if (generator && previousState.generator !== generator) return rebuild('engine updated', none, previousState.boxes);

  const changes = detectChanges(hashes, previousState);
  // The share counts code files. Whether a deleted file held code is not known, so every deleted file counts.
  const currentCode = [...hashes.keys()].filter(hasCode).length;
  const addedCode = changes.added.filter(hasCode).length;
  const total = Math.max(currentCode, currentCode - addedCode + changes.deleted.length);
  const touched = addedCode + changes.changed.filter(hasCode).length + changes.deleted.length;
  if (!total || touched > REBUILD_SHARE * total) return rebuild('many files changed', changes, previousState.boxes);

  const tree = previousTree(previousState);
  if (!tree) return rebuild('no previous map', none, previousState.boxes);
  const { nodes, roots } = tree;
  const isLeaf = id => nodes.get(id)?.children.length === 0;
  const changedSet = new Set(changes.changed);
  const toPlace = [];
  for (const file of [...hashes.keys()].sort(byName)) {
    const box = previousState.files[file]?.box;
    if (!changedSet.has(file) && previousState.files[file] && isLeaf(box)) nodes.get(box).files.push(file);
    else toPlace.push(file);
  }
  if (![...nodes.values()].some(n => n.files.length)) return rebuild('many files changed', changes, previousState.boxes);

  // A new top-level folder with enough code files becomes its own box.
  const knownTops = new Set(Object.keys(previousState.files).map(topDir));
  const newTops = new Map();
  for (const file of toPlace) {
    const top = topDir(file);
    if (top === null || knownTops.has(top)) continue;
    if (!newTops.has(top)) newTops.set(top, []);
    newTops.get(top).push(file);
  }
  const newBoxes = [];
  const inNewBox = new Set();
  for (const [, files] of [...newTops].sort(([a], [b]) => byName(a, b))) {
    if (files.filter(hasCode).length < NEW_TOP_MIN) continue;
    newBoxes.push(newTopBox(files, facts, reach));
    for (const f of files) inNewBox.add(f);
  }

  // A changed file stays in its leaf while it still has a call, import or flow link to it, so saving a file
  // does not reshuffle the map. Any other added or changed file joins the leaf with the most weight to it.
  // Ties: the file's previous leaf, the leaf sharing the longest folder path, the larger leaf, then path order.
  const adj = buildWeights(facts, reach, new Set(hashes.keys()));
  const leaves = [...nodes.values()].filter(n => n.children.length === 0);
  const weightTo = (row, files) => files.reduce((sum, f) => sum + (row.get(f) ?? 0), 0);
  // A changed file also stays while it shares its exact folder with another previous member of its leaf.
  // "Still linked" and "same folder" are judged against the leaf's full previous membership (unchanged and changed files alike),
  // decided for every changed file before any file moves, so the result does not depend on file order.
  const previousMembers = new Map();
  for (const [file, entry] of Object.entries(previousState.files)) {
    if (!hashes.has(file) || !isLeaf(entry?.box)) continue;
    if (!previousMembers.has(entry.box)) previousMembers.set(entry.box, []);
    previousMembers.get(entry.box).push(file);
  }
  const stays = toPlace.filter(file => {
    if (inNewBox.has(file) || !changedSet.has(file)) return false;
    const box = previousState.files[file]?.box;
    if (!isLeaf(box)) return false;
    const members = previousMembers.get(box) ?? [];
    const folder = dirParts(file).join('/');
    return weightTo(adj.get(file) ?? new Map(), members) > 0 || members.some(f => f !== file && dirParts(f).join('/') === folder);
  });
  for (const file of stays) nodes.get(previousState.files[file].box).files.push(file);
  const staying = new Set(stays);
  for (const file of toPlace) {
    if (inNewBox.has(file) || staying.has(file)) continue;
    const previous = changedSet.has(file) ? previousState.files[file]?.box : undefined;
    const row = adj.get(file) ?? new Map();
    let best = null;
    for (const leaf of leaves) {
      if (!leaf.files.length && leaf.id !== previous) continue;
      const key = {
        weight: weightTo(row, leaf.files),
        own: leaf.id === previous ? 1 : 0,
        depth: sharedDepth(leaf.id === previous ? [...leaf.files, file] : leaf.files, file),
        size: leaf.files.length,
        first: leaf.files[0] ?? file
      };
      if (!best || key.weight > best.key.weight || (key.weight === best.key.weight && (key.own > best.key.own ||
        (key.own === best.key.own && (key.depth > best.key.depth || (key.depth === best.key.depth &&
        (key.size > best.key.size || (key.size === best.key.size && byName(key.first, best.key.first) < 0)))))))) {
        best = { leaf, key };
      }
    }
    best.leaf.files.push(file);
  }

  // Parents hold their leaves' files; empty boxes go; a parent left with one child becomes a leaf.
  const settle = list => list.map(node => {
    const children = settle(node.children);
    const files = (node.children.length ? children.flatMap(c => c.files) : node.files).sort(byName);
    return { id: node.id, files, children };
  }).filter(node => node.files.length).sort((a, b) => byName(a.files[0], b.files[0]));
  const settled = settle(roots);
  const folded = foldEmptyLeaves([...settled, ...newBoxes].sort((a, b) => byName(a.files[0], b.files[0])), hasCode);
  const { clusters, kept } = matchIds(folded, previousState.boxes);
  return { clusters, kept, rebuilt: false, changed: changes };
}

module.exports = { placeIncrementally, fileHashes, validState };
