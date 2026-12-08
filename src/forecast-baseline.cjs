'use strict';

const { posix } = require('node:path');
const { ancestry, indexModel } = require('./model-diff.cjs');

const EXTENSIONS = ['', '.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py'];
const INDEXES = ['index.js', 'index.cjs', 'index.mjs', 'index.ts', 'index.tsx', '__init__.py'];
const MENTION = /`([^`\n]+)`|(?<![\w/.:@-])((?:[\w.-]+\/)+[\w.-]*)(?![\w/:-])/g;
const SOURCE = /\.(?:[cm]?js|jsx|tsx?|py|java|go|rs|rb|cs|c|cpp|h)$/;
const PATHLIKE = /^[\w.@-]+(?:\/[\w.@-]*)*$/;

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function lookup(model) {
  const files = new Set(model.nodes.flatMap(node => node.code));
  const index = indexModel(model, files);
  const levelOf = (file, level) => {
    const owner = index.owners.get(file);
    return owner && ancestry(owner.id, index).map(id => index.nodes.get(id)).find(node => node.level === level);
  };
  // The level-1 box owning most of the given files, so a folder shared by two boxes goes to the larger.
  function majority(paths) {
    const counts = new Map();
    for (const file of paths) {
      const box = levelOf(file, 1);
      if (box) counts.set(box.id, (counts.get(box.id) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))[0]?.[0];
  }
  const under = directory => [...files].filter(file => file.startsWith(directory + '/'));

  const topLevel = new Set([...files].map(file => file.split('/')[0]));
  // A repo-relative path: { file }, { box } (inside an owned folder), { added } (a new top folder) or undefined.
  // An unowned folder is a new box only if the reference was relative or starts at a folder the base model has;
  // anything else is an external package or an unrelated name.
  function resolve(target, { folder = false, relative = false } = {}) {
    if (!target || target.startsWith('..') || target.startsWith('/')) return undefined;
    const candidates = [...EXTENSIONS.map(ext => target + ext), ...INDEXES.map(name => posix.join(target, name))];
    const file = candidates.find(candidate => files.has(candidate));
    if (file) return { file, box: majority([file]) };
    for (let directory = target; directory !== '.' && directory !== ''; directory = posix.dirname(directory)) {
      const owned = under(directory);
      if (owned.length) return { box: majority(owned) };
    }
    const top = target.split('/')[0];
    return (folder || target.includes('/')) && (relative || topLevel.has(top)) ? { added: top } : undefined;
  }
  return { files, levelOf, resolve, edges: model.edges ?? [] };
}

function evidenceFor(test, text) {
  const line = test.added.find(item => item.text.includes(text)) ?? test.added[0];
  return line ? { file: test.path, line: line.line } : undefined;
}

function pythonPath(specifier) {
  return specifier.replace(/\./g, '/');
}

function baselineForecast(input, model) {
  const { files, levelOf, resolve, edges } = lookup(model);
  const levels = new Map(model.nodes.map(node => [node.id, node.level]));
  const changed = new Map();
  const added = new Map();
  const arrows = new Map();
  const note = (map, key, extra, site, reason) => {
    if (!site) return;
    const entry = map.get(key) ?? { ...extra, evidence: [], reason };
    if (!entry.evidence.some(item => item.file === site.file && item.line === site.line)) entry.evidence.push(site);
    map.set(key, entry);
  };
  function markChanged(file, site, reason) {
    const node = levelOf(file, 1);
    if (node) note(changed, node.id, { id: node.id, level: 1, status: 'changed' }, site, reason);
  }
  function markBox(boxId, file, site, reason) {
    markChanged(model.nodes.find(node => node.id === boxId)?.code[0] ?? file, site, reason);
  }

  for (const test of input.tests ?? []) {
    const own = files.has(test.path) ? levelOf(test.path, 1)?.id : undefined;
    const boxes = [];
    for (const specifier of test.imports ?? []) {
      const relative = specifier.startsWith('.');
      const target = relative ? posix.join(posix.dirname(test.path), specifier) :
        /\.py$/.test(test.path) ? pythonPath(specifier) : undefined;
      const found = resolve(target && posix.normalize(target), { relative });
      const site = evidenceFor(test, specifier);
      if (!found || !site) continue;
      if (found.added) {
        note(added, found.added, { newName: found.added, level: 1, status: 'added' }, site,
          `${test.path} imports ${specifier}, a folder no box owns`);
      } else if (found.box) {
        markBox(found.box, found.file, site, `${test.path} imports ${specifier}`);
        if (!boxes.some(entry => entry.id === found.box)) boxes.push({ id: found.box, site });
      }
    }
    const from = own ?? boxes[0]?.id;
    for (const { id: to, site } of boxes) {
      if (!from || from === to || levels.get(from) !== 1 || edges.some(edge => edge.from === from && edge.to === to)) continue;
      note(arrows, `${from}\0${to}`, { from, to, kind: 'call', status: 'added' }, site,
        `${test.path} uses both boxes and the base map has no edge between them`);
    }
  }

  for (const doc of input.docs ?? []) {
    for (const { line, text } of doc.added ?? []) {
      const site = { file: doc.path, line };
      for (const match of text.matchAll(MENTION)) {
        const token = (match[1] ?? match[2]).trim().replace(/^\.\//, '').replace(/\/+$/, '');
        if (!PATHLIKE.test(token) || token.includes('://')) continue;
        const slashed = (match[1] ?? match[2]).includes('/');
        const isPath = SOURCE.test(token) || (slashed && token.split('/').some(part => /[A-Za-z]/.test(part)));
        if (!isPath && (/^[\d-]+$/.test(token) || /^[A-Z][a-z]*$/.test(token))) continue;
        const found = isPath && slashed ? resolve(token, { folder: true }) : undefined;
        if (found?.added) note(added, found.added, { newName: found.added, level: 1, status: 'added' }, site, `${doc.path} mentions ${token}/`);
        else if (found?.box) markBox(found.box, found.file, site, `${doc.path} mentions ${token}`);
        else if (!slashed && !isPath) {
          const named = model.nodes.find(node => node.level === 1 && (node.id.slice(4) === token || node.id.endsWith('/' + token) || node.title === token));
          if (named) markBox(named.id, undefined, site, `${doc.path} mentions ${token}`);
        }
      }
    }
  }

  const sort = items => [...items.values()].sort((a, b) => compare(a.id ?? a.newName ?? a.from, b.id ?? b.newName ?? b.from) ||
    compare(a.to ?? '', b.to ?? ''));
  return { boxes: [...sort(changed), ...sort(added)], arrows: sort(arrows) };
}

module.exports = { baselineForecast };
