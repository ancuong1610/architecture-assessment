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

module.exports = { listWorkspaceFiles, buildFolderTree };
