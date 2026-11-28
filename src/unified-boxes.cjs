'use strict';

const { evidenceOnlyFile } = require('./unified-model.cjs');

const runtimePrefix = 'box:@runtime/';
// Documents by type, not by folder: code under docs/ (for example a validation script) is still code.
const documentFile = file => /\.(?:md|mdx|rst|adoc|puml|txt|pdf|png|jpe?g|svg|bpmn|drawio)$/i.test(file);

// Maps a file to the box a user sees on the unified map: the level-0 box, and the level-1 box below it when
// there is one. Tests and documents are evidence, never boxes.
function createBoxResolver(unified) {
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  const depth = new Map();
  const depthOf = node => {
    if (!depth.has(node.id)) depth.set(node.id, node.parent && nodes.get(node.parent) ? depthOf(nodes.get(node.parent)) + 1 : 0);
    return depth.get(node.id);
  };
  // The displayed box of a node is its ancestor at level 1 (or level 0 when it has no level-1 ancestor).
  function display(node) {
    const chain = [node];
    while (chain[0].parent && nodes.get(chain[0].parent)) chain.unshift(nodes.get(chain[0].parent));
    const shown = chain.slice(0, 2);
    return { id: shown.at(-1).id, title: shown.map(item => item.title).join(' › '), parentId: shown.length > 1 ? shown[0].id : undefined };
  }
  const byFile = new Map();
  for (const node of [...nodes.values()].sort((a, b) => depthOf(a) - depthOf(b))) {
    for (const file of node.files ?? []) byFile.set(file, node);
  }
  // Folder -> box when every mapped file below it belongs to one box. It places new files next to their neighbours.
  const below = new Map();
  for (const [file, node] of byFile) {
    // Files known only to a level-0 box say nothing about which child box a new neighbour belongs to.
    if (evidenceOnlyFile(file) || documentFile(file) || depthOf(node) === 0) continue;
    const shown = display(node);
    for (let dir = file.split('/').slice(0, -1).join('/'); dir; dir = dir.split('/').slice(0, -1).join('/')) {
      if (!below.has(dir)) below.set(dir, new Map());
      below.get(dir).set(shown.id, shown);
    }
  }
  const neighbour = file => {
    for (let dir = file.split('/').slice(0, -1).join('/'); dir; dir = dir.split('/').slice(0, -1).join('/')) {
      const shown = below.get(dir);
      if (shown?.size === 1) return [...shown.values()][0];
    }
  };
  const folders = [...nodes.values()].filter(node => node.id.startsWith(runtimePrefix) && !node.parent)
    .map(node => ({ node, folder: node.id.slice(runtimePrefix.length) }))
    .filter(({ folder }) => folder && !folder.startsWith('@'))
    .sort((a, b) => (b.folder === '.' ? 0 : b.folder.length) - (a.folder === '.' ? 0 : a.folder.length));

  return function classify(file) {
    if (documentFile(file)) return { kind: 'docs' };
    if (evidenceOnlyFile(file)) return { kind: 'tests' };
    const mapped = byFile.get(file);
    if (mapped) return { kind: 'box', ...display(mapped) };
    const near = neighbour(file);
    if (near) return { kind: 'box', ...near };
    const node = folders.find(({ folder }) =>
      folder === '.' || file === folder || file.startsWith(folder + '/'))?.node;
    return node ? { kind: 'box', ...display(node) } : { kind: 'outside' };
  };
}

module.exports = { createBoxResolver };
