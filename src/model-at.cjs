'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const snapshot = require('./snapshot.cjs');
const { GIT_OPTIONS } = require('./architecture-history.cjs');
const { repositoryFiles } = require('./analyze.cjs');
const { collectSystemFacts } = require('./system-facts.cjs');
const { buildSkeleton, loadModel } = require('./system-model.cjs');
const { assessmentTemporary, ensureAssessmentIgnored } = require('./repository-hygiene.cjs');

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const CACHE_LIMIT = 50;
const CACHE_VERSION = 3;

async function validateCommit(root, commit, options) {
  if (typeof commit !== 'string' || !OBJECT_ID.test(commit)) throw new Error('Use a full Git commit ID.');
  const oid = commit.toLowerCase();
  const format = (await snapshot.git(root, ['rev-parse', '--show-object-format'], options)).trim();
  if (oid.length !== (format === 'sha256' ? 64 : 40)) throw new Error('Use a full Git commit ID.');
  const type = await snapshot.git(root, ['cat-file', '-t', oid], options).catch(() => {
    options.signal?.throwIfAborted();
    return '';
  });
  if (type.trim() !== 'commit') throw new Error('The selected Git commit is unavailable.');
  return oid;
}

async function regularDirectory(directory, create) {
  if (create) await fs.mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await fs.lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return null;
  if (!stat.isDirectory() || await fs.realpath(directory) !== directory) {
    throw new Error('The Git model cache must be a regular directory inside the repository.');
  }
  return directory;
}

async function cacheDirectory(root, create = false) {
  const parent = await regularDirectory(path.join(root, '.architecture-assessment'), create);
  return parent && regularDirectory(path.join(parent, 'git'), create);
}

async function readCache(directory, commit) {
  if (!directory) return null;
  const target = path.join(directory, commit + '.json');
  const entry = await snapshot.readJson(target).catch(() => null);
  if (entry?.version !== CACHE_VERSION || !Array.isArray(entry.model?.nodes) || !Array.isArray(entry.model.edges) || !entry.model.meta ||
      !Array.isArray(entry.facts?.runtime) || !Array.isArray(entry.facts.tests)) return null;
  const now = new Date();
  await fs.lutimes(target, now, now).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return entry;
}

async function pruneCache(directory) {
  const entries = [];
  for (const file of await fs.readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.json') || !OBJECT_ID.test(file.name.slice(0, -5))) continue;
    const target = path.join(directory, file.name);
    const stat = await fs.lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.isFile()) entries.push({ target, mtime: stat.mtimeMs });
  }
  entries.sort((a, b) => b.mtime - a.mtime || a.target.localeCompare(b.target));
  for (const entry of entries.slice(CACHE_LIMIT)) await fs.rm(entry.target, { force: true });
}

async function writeCache(root, commit, entry, signal) {
  const directory = await cacheDirectory(root, true);
  await ensureAssessmentIgnored(directory);
  const target = path.join(directory, commit + '.json');
  const temporary = assessmentTemporary(directory, 'git-model');
  try {
    await fs.writeFile(temporary, JSON.stringify(entry) + '\n', { flag: 'wx', mode: 0o600, signal });
    signal?.throwIfAborted();
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  await pruneCache(directory);
}

async function modelAt(root, commit, { cache = true, pythonOptions, signal, describeFromWorkspace = true } = {}) {
  signal?.throwIfAborted();
  root = await fs.realpath(root);
  const gitOptions = { ...GIT_OPTIONS, signal };
  const oid = await validateCommit(root, commit, gitOptions);
  let entry = cache && await readCache(await cacheDirectory(root), oid);
  signal?.throwIfAborted();
  if (!entry) {
    entry = await snapshot.materializeTree(root, oid, gitOptions, async (temp, { top }) => {
      const graph = await snapshot.sourceGraph(temp, { ...pythonOptions, workspaceRoot: top }, { signal });
      signal?.throwIfAborted();
      const facts = await collectSystemFacts(temp, graph, { repositoryFiles });
      signal?.throwIfAborted();
      return { version: CACHE_VERSION, model: buildSkeleton(facts, graph), facts: { ...facts } };
    });
    if (cache) await writeCache(root, oid, entry, signal);
  }

  // The cache contains commit data. Descriptions come from the current map on every call.
  const { model, facts } = entry;
  const current = describeFromWorkspace ? await loadModel(root) : null;
  signal?.throwIfAborted();
  const byId = new Map((current?.nodes ?? []).filter(node => node?.id).map(node => [node.id, node]));
  const nodes = model.nodes.map(node => {
    const description = byId.get(node.id);
    if (!description) return node;
    const { title = node.title, role = node.role, responsibilities = node.responsibilities, tech = node.tech } = description;
    return { ...node, title, role, responsibilities, tech, describedBy: 'current-map' };
  });
  // Comparison can use the runtime and test facts without changing the skeleton's serialized shape.
  return Object.defineProperty({ ...model, nodes }, 'facts', { value: facts });
}

module.exports = { modelAt };
