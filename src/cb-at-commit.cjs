'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { materializeTree, git, readJson } = require('./snapshot.cjs');
const { GIT_OPTIONS } = require('./architecture-history.cjs');
const { parseAnalysis } = require('./cb-analysis.cjs');
const { runCodeBoarding } = require('./cb-engine.cjs');
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function directory(folder) {
  await fs.mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await fs.lstat(folder)).isDirectory() || await fs.realpath(folder) !== folder) {
    throw new Error('The CodeBoarding cache must be a regular directory inside the repository.');
  }
}

async function analysisAt(root, commit, { runEngine = runCodeBoarding, engine, env, signal, onProgress, binaryLocation } = {}) {
  root = await fs.realpath(root);
  if (typeof commit !== 'string' || !OID.test(commit.toLowerCase())) throw new Error('Use a full Git commit ID.');
  commit = commit.toLowerCase();
  const format = (await git(root, ['rev-parse', '--show-object-format'], GIT_OPTIONS)).trim();
  if (commit.length !== (format === 'sha256' ? 64 : 40) ||
      (await git(root, ['cat-file', '-t', commit], GIT_OPTIONS).catch(() => '')).trim() !== 'commit') {
    throw new Error('The selected Git commit is unavailable.');
  }
  const parent = path.join(root, '.architecture-assessment');
  const cache = path.join(parent, 'cb');
  signal?.throwIfAborted();
  await directory(parent);
  await directory(cache);
  await fs.writeFile(path.join(cache, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 })
    .catch(error => { if (error.code !== 'EEXIST') throw error; });
  const target = path.join(cache, commit);
  await directory(target);
  const file = path.join(target, 'analysis.json');
  try {
    const parsed = parseAnalysis(await readJson(file));
    const now = new Date();
    await fs.lutimes(file, now, now).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ELOOP' && !(error instanceof SyntaxError) &&
        !error.message.startsWith('CodeBoarding analysis:')) throw error;
  }
  const staging = await fs.mkdtemp(path.join(cache, '.run-'));
  try {
    await materializeTree(root, commit, GIT_OPTIONS, temp => runEngine(temp, {
      engine, env, signal, onProgress, binaryLocation, llm: 'none', outputDir: staging
    }));
    const source = path.join(staging, 'analysis.json');
    const parsed = parseAnalysis(await readJson(source));
    signal?.throwIfAborted();
    await fs.rename(source, file);
    await prune(cache);
    return parsed;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function prune(cache) {
  const entries = [];
  for (const item of await fs.readdir(cache, { withFileTypes: true })) {
    if (!item.isDirectory() || !OID.test(item.name)) continue;
    const file = path.join(cache, item.name, 'analysis.json');
    const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.isFile()) entries.push({ file, time: stat.mtimeMs });
  }
  entries.sort((a, b) => b.time - a.time || a.file.localeCompare(b.file));
  for (const entry of entries.slice(20)) {
    const latest = await fs.lstat(entry.file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (latest?.isFile() && latest.mtimeMs === entry.time) await fs.rm(entry.file, { force: true });
  }
}
module.exports = { analysisAt };
