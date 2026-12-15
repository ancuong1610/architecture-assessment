'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const projectTree = require('./project-tree.cjs');
const systemModel = require('./system-model.cjs');

const COMMIT_LENGTH = 7;

// The snapshot's file-level edges, split into HTTP route sites and plain dependencies.
function snapshotEdges(snapshot) {
  const files = new Map((snapshot?.nodes ?? []).map(node => [node.id, node.file]));
  const httpEdges = [];
  const edges = [];
  for (const edge of snapshot?.edges ?? []) {
    const sourceFile = files.get(edge.source);
    const targetFile = files.get(edge.target);
    if (edge.kind === 'http') {
      if (edge.method && edge.route && targetFile) httpEdges.push({ method: edge.method, route: edge.route, handlerFile: targetFile });
    } else if (sourceFile && targetFile) edges.push({ sourceFile, targetFile });
  }
  return { httpEdges, edges };
}

// A folder the webview may reveal: a relative path to a real directory that stays inside the workspace.
async function revealablePath(root, value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) return;
  try {
    const base = await fs.realpath(root);
    const real = await fs.realpath(path.resolve(base, value));
    const relative = path.relative(base, real);
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && (await fs.stat(real)).isDirectory()) return path.join(base, relative);
  } catch {
    // A missing or unreadable path is simply not revealable.
  }
}

function createProjectTreeHost({ root, post, snapshot, engine, run, loadModel = systemModel.loadModel, listFiles = projectTree.listWorkspaceFiles, revealFolder }) {
  let record;

  const publish = (entry, state, extra = {}) => {
    const { undescribed = 0, message, commit, ...rest } = extra;
    entry.last = { type: 'project-tree', fingerprint: entry.fingerprint, rows: entry.tree.rows, rootFiles: entry.tree.rootFiles,
      dotFolders: entry.tree.dotFolders, quickLinks: entry.tree.quickLinks ?? [], sentences: entry.sentences, ...rest,
      status: { state, ...(commit && { commit }), ...(message && { message }), undescribed } };
    entry.state = state;
    post(entry.last);
  };

  async function prepare(entry, current) {
    const { httpEdges, edges } = snapshotEdges(current);
    const files = await listFiles(root);
    const model = await loadModel(root).catch(() => null);
    const tree = projectTree.annotateTree(projectTree.buildFolderTree(files), { model, httpEdges });
    entry.tree = tree;
    entry.facts = await projectTree.folderFacts(root, tree.rows, { files, edges });
    entry.glance = await projectTree.glanceFacts(root, tree.rows, model);
    entry.sentences = projectTree.placeholderSentences(tree.rows, entry.facts);
  }

  const isCurrent = entry => record === entry && snapshot()?.fingerprint === entry.fingerprint && !entry.controller.signal.aborted;

  async function request(rewrite) {
    const current = snapshot();
    const fingerprint = current?.fingerprint;
    if (typeof fingerprint !== 'string') return;
    if (record?.fingerprint === fingerprint && ['preparing', 'running', 'done'].includes(record.state) && !(rewrite && record.state === 'done')) {
      if (record.last) post(record.last);
      return;
    }
    record?.controller.abort();
    const entry = { fingerprint, controller: new AbortController(), state: 'preparing', tree: { rows: [], rootFiles: { names: [], count: 0 }, dotFolders: null }, sentences: {} };
    record = entry;
    const rawCommit = current.changes?.commit ?? current.revision;
    const commit = typeof rawCommit === 'string' && rawCommit ? rawCommit : undefined;
    try {
      await prepare(entry, current);
      if (!isCurrent(entry)) return;
      const { engine: name, executable } = await engine();
      if (!isCurrent(entry)) return;
      if (!executable) return publish(entry, 'no-engine');
      publish(entry, 'running');
      const result = await projectTree.explainProjectTree(root, { rows: entry.tree.rows, facts: entry.facts, glanceFacts: entry.glance, commit,
        engine: name, executable, signal: entry.controller.signal, rewrite, ...(run && { run }),
        onCached: early => {
          if (!isCurrent(entry)) return;
          entry.sentences = early.sentences;
          publish(entry, 'running', early.glance ? { glance: early.glance } : {});
        } });
      if (!isCurrent(entry)) return;
      entry.sentences = result.sentences;
      entry.done = { undescribed: result.undescribed, commit: commit?.slice(0, COMMIT_LENGTH), ...(result.glance && { glance: result.glance }) };
      publish(entry, 'done', entry.done);
    } catch (error) {
      if (!isCurrent(entry)) return;
      publish(entry, 'failed', { message: error?.message ?? String(error) });
    }
  }

  // The reader opened a folder below the levels written up front: write its subfolders and files now.
  async function explainDeeper(paths) {
    const entry = record;
    if (entry?.state !== 'done' || !Array.isArray(paths)) return;
    const todo = paths.filter(path => typeof path === 'string' && entry.facts?.has(path) && !['ai', 'docstring', 'model'].includes(entry.sentences[path]?.from));
    if (!todo.length) return;
    const { engine: name, executable } = await engine();
    if (!executable || record !== entry) return;
    publish(entry, 'running', entry.done);
    try {
      const result = await projectTree.explainProjectTree(root, { rows: entry.tree.rows, facts: entry.facts, glanceFacts: [], engine: name, executable,
        signal: entry.controller.signal, only: todo, ...(run && { run }) });
      if (record !== entry) return;
      for (const path of todo) if (result.sentences[path]) entry.sentences = { ...entry.sentences, [path]: result.sentences[path] };
      publish(entry, 'done', entry.done);
    } catch (error) {
      if (record !== entry || entry.controller.signal.aborted) return;
      publish(entry, 'done', entry.done);
    }
  }

  async function receive(message) {
    switch (message?.type) {
      case 'project-tree-request':
        return request(false);
      case 'project-tree-rewrite':
        return request(true);
      case 'project-tree-explain':
        return explainDeeper(message.paths);
      case 'project-tree-stop':
        if (record?.state === 'running') {
          const entry = record;
          entry.controller.abort();
          publish(entry, 'stopped');
        }
        return;
      case 'project-tree-open': {
        const folder = await revealablePath(root, message.path);
        if (folder) await revealFolder(folder);
        return;
      }
    }
  }

  // A refresh replaced the snapshot: stop a run for the old fingerprint without announcing it.
  function snapshotChanged() {
    if (record && ['preparing', 'running'].includes(record.state) && snapshot()?.fingerprint !== record.fingerprint) {
      record.controller.abort();
      record = undefined;
    }
  }

  return { receive, snapshotChanged, dispose() { record?.controller.abort(); record = undefined; } };
}

module.exports = { createProjectTreeHost };
