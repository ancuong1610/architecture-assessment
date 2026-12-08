'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { localGit } = require('./architecture-history.cjs');
const { localInventory } = require('./doc-structure.cjs');

const TEST_FOLDERS = new Set(['test', 'tests', '__tests__', 'spec']);
const ASSESSMENT = '.architecture-assessment';
const SAMPLE = 3;
const ROOT_NAMES = 4;

const byName = (a, b) => a < b ? -1 : Number(a > b);
const isMarkdown = name => /\.md$/i.test(name);
const excluded = file => file === ASSESSMENT || file.startsWith(ASSESSMENT + '/');

async function listWorkspaceFiles(root) {
  let top;
  try {
    top = (await localGit(root, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    top = null;
  }
  let files;
  if (top) {
    const prefix = path.relative(await fs.realpath(top), await fs.realpath(root)).split(path.sep).join('/');
    const raw = await localGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--full-name', '--', '.'],
      { maxBuffer: 64 * 1024 * 1024 });
    files = new Set();
    for (const value of raw.split('\0')) {
      if (!value) continue;
      if (!prefix) files.add(value);
      else if (value.startsWith(prefix + '/')) files.add(value.slice(prefix.length + 1));
    }
  } else {
    files = new Set((await localInventory(await fs.realpath(root), () => 'file')).files.keys());
  }
  return [...files].filter(file => !excluded(file)).sort(byName);
}

function makeNode(name) {
  return { name, folders: new Map(), files: [], total: 0 };
}

function insert(top, file) {
  const parts = file.split('/');
  let node = top;
  node.total++;
  for (const part of parts.slice(0, -1)) {
    if (!node.folders.has(part)) node.folders.set(part, makeNode(part));
    node = node.folders.get(part);
    node.total++;
  }
  node.files.push(parts[parts.length - 1]);
}

function descendantNames(node, limit) {
  const names = [];
  const walk = current => {
    for (const name of [...current.files].sort(byName)) if (names.length < limit) names.push(name);
    for (const child of [...current.folders.values()].sort((a, b) => byName(a.name, b.name))) {
      if (names.length < limit) walk(child);
    }
  };
  walk(node);
  return names;
}

function toRow(node, parentPath, depth, openDepth) {
  // A folder with one subfolder and only Markdown files of its own merges into that subfolder.
  const segments = [node.name];
  let merged = node;
  let markdown = 0;
  while (merged.folders.size === 1 && merged.files.every(isMarkdown)) {
    markdown += merged.files.length;
    merged = [...merged.folders.values()][0];
    segments.push(merged.name);
  }
  const name = segments[segments.length - 1];
  const rowPath = parentPath ? parentPath + '/' + segments.join('/') : segments.join('/');
  const children = [...merged.folders.values()]
    .map(child => toRow(child, rowPath, depth + 1, openDepth))
    .sort((a, b) => a.test - b.test || byName(a.name, b.name));
  return {
    path: rowPath,
    name,
    chain: segments.length > 1 ? segments.join('/') : null,
    files: merged.total + markdown,
    sample: descendantNames(merged, SAMPLE),
    children,
    test: TEST_FOLDERS.has(name),
    open: depth < openDepth,
    depth
  };
}

function buildFolderTree(files, { openDepth = 2 } = {}) {
  const top = makeNode('');
  for (const file of files) insert(top, file);
  const rows = [];
  const dot = [];
  for (const node of [...top.folders.values()].sort((a, b) => byName(a.name, b.name))) {
    if (node.name.startsWith('.')) dot.push(node);
    else rows.push(toRow(node, '', 0, openDepth));
  }
  rows.sort((a, b) => a.test - b.test || byName(a.name, b.name));
  const rootNames = [...top.files].sort(byName);
  return {
    rows,
    rootFiles: { names: rootNames.slice(0, ROOT_NAMES), count: rootNames.length },
    dotFolders: dot.length ? {
      path: dot.map(node => node.name).join(' · '),
      name: dot.map(node => node.name).join(' · '),
      chain: null,
      files: dot.reduce((sum, node) => sum + node.total, 0),
      sample: dot.map(node => node.name).slice(0, SAMPLE),
      children: [],
      test: false,
      open: false,
      depth: 0
    } : null
  };
}

const RUNTIME = 'box:@runtime/';
const ROUTE_LIST = 10;

function parentIndex(model) {
  const byId = new Map((model?.nodes ?? []).map(node => [node.id, node]));
  const parents = new Map();
  for (const node of byId.values()) for (const child of node.children ?? []) parents.set(child, node.id);
  return { byId, parents };
}

function depthOf(index, node) {
  let depth = 0;
  for (let current = node; current; current = index.byId.get(index.parents.get(current.id))) depth++;
  return depth;
}

// The box whose code lives in `folder`: the runtime box of that folder, else the shallowest box whose files all sit in it.
function boxForFolder(model, folder, index = parentIndex(model)) {
  const runtime = index.byId.get(RUNTIME + folder);
  if (runtime) return runtime;
  const inside = file => folder === '.' || file.startsWith(folder + '/');
  return [...index.byId.values()]
    .filter(node => !node.id.includes('/@') && node.code?.length && node.code.every(inside))
    .sort((a, b) => depthOf(index, a) - depthOf(index, b) || b.code.length - a.code.length)[0];
}

const firstSentence = text => (String(text ?? '').trim().match(/^.*?[.!?](?=\s|$)/s)?.[0] ?? String(text ?? '').trim()) || undefined;

function isRuntime(index, node) {
  for (let current = node; current; current = index.byId.get(index.parents.get(current.id))) {
    if (current.id.startsWith(RUNTIME)) return true;
  }
  return false;
}

function annotateRow(row, { model, index, edges }, skipBox) {
  const box = skipBox ? undefined : boxForFolder(model, row.path, index);
  if (box) {
    row.boxId = box.id;
    row.boxTitle = box.title;
    row.boxKind = box.kind;
    const role = firstSentence(box.role);
    if (role) row.role = role;
  }
  row.app = box ? isRuntime(index, box) : false;
  const inside = edge => typeof edge.handlerFile === 'string' && edge.handlerFile.startsWith(row.path + '/');
  const distinct = [...new Set(edges.filter(inside).map(edge => `${String(edge.method).toUpperCase()} ${edge.route}`))].sort();
  if (distinct.length) {
    row.routes = distinct.length;
    row.routeList = distinct.slice(0, ROUTE_LIST);
  }
  for (const child of row.children ?? []) annotateRow(child, { model, index, edges }, false);
  return row;
}

function annotateTree(tree, { model, httpEdges = [] } = {}) {
  const context = { model, index: parentIndex(model), edges: httpEdges };
  for (const row of tree.rows) annotateRow(row, context, false);
  // The dot-folder row's path is a display string, so it never matches a box.
  if (tree.dotFolders) annotateRow(tree.dotFolders, context, true);
  return tree;
}

module.exports = { listWorkspaceFiles, buildFolderTree, boxForFolder, annotateTree };
