'use strict';
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { materializeTree, git } = require('./snapshot.cjs');
const { GIT_OPTIONS } = require('./architecture-history.cjs');
const { parseAnalysis, readAnalysis, readAnalysisText } = require('./cb-analysis.cjs');
const { runNativeEngine, GENERATOR } = require('./engine/index.cjs');
const { HEALTH_VERSION } = require('./engine/health.cjs');
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const CACHE_FILE = /^[a-f0-9]{64}\.json$/;
const HEALTH_FILE = /^[a-f0-9]{64}\.health\.json$/;
const inFlight = new Map();

// The default runner: the same native engine as the workspace map, run on the materialized commit. History frames
// are always a full analysis, never an iterative update.
function nativeRunner(temp, { signal, outputDir, onProgress, python }) {
  return runNativeEngine(temp, { signal, outputDir, onProgress, python, full: true });
}

// Keep staging and home paths out of messages that reach the UI.
function scrubStaging(message, ...staging) {
  const home = os.homedir();
  for (const directory of new Set([...staging, os.tmpdir()])) {
    if (!directory || directory === path.parse(directory).root) continue;
    for (const prefix of new Set([directory, directory.replace(/^\/private(?=\/)/, '')])) message = message.replaceAll(prefix, '<staging>');
  }
  return home ? message.replaceAll(home, '~') : message;
}

async function directory(folder) {
  await fs.mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await fs.lstat(folder)).isDirectory() || await fs.realpath(folder) !== folder) {
    throw new Error('The CodeBoarding cache must be a regular directory inside the repository.');
  }
}

async function cacheDirectory(root) {
  const parent = path.join(root, '.architecture-assessment');
  const cache = path.join(parent, 'cb');
  await directory(parent);
  await directory(cache);
  await fs.writeFile(path.join(cache, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 })
    .catch(error => { if (error.code !== 'EEXIST') throw error; });
  return cache;
}

function scrub(text, ...prefixes) {
  return scrubStaging(text, ...prefixes).replaceAll('<commit tree>', '<staging>');
}

async function privateStaging(root) {
  const base = await fs.realpath(os.tmpdir()).catch(() => null);
  if (!base) throw new Error('No temporary directory is available for historical CodeBoarding analysis.');
  const relative = path.relative(root, base);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('The temporary directory must be outside the Git worktree.');
  }
  try {
    return await fs.mkdtemp(path.join(base, 'architecture-cb-history-'));
  } catch (error) {
    throw new Error(scrub(error.message, base));
  }
}

async function readCached(file) {
  try {
    const parsed = await readAnalysis(file);
    const now = new Date();
    await fs.lutimes(file, now, now).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return parsed;
  } catch (error) {
    if (!['ENOENT', 'ELOOP', 'EISDIR', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error.code) && !(error instanceof SyntaxError) &&
        !error.message.startsWith('CodeBoarding analysis:')) throw error;
    return null;
  }
}

function parseHealth(text) {
  const report = JSON.parse(text);
  if (!report || typeof report !== 'object' || report.version !== HEALTH_VERSION) {
    throw new Error('The health report from the engine is missing or has an unexpected version.');
  }
  return report;
}

async function readCachedHealth(file) {
  try {
    const report = parseHealth(await readAnalysisText(file));
    const now = new Date();
    await fs.lutimes(file, now, now).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return report;
  } catch (error) {
    if (!['ENOENT', 'ELOOP', 'EISDIR', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error.code) && !(error instanceof SyntaxError) &&
        !error.message.startsWith('The health report') && !error.message.startsWith('CodeBoarding analysis:')) throw error;
    return null;
  }
}

// One engine run on the materialized commit fills both caches; `kind` picks what the caller gets back.
async function build(root, commit, cache, files, kind, { runEngine, signal, onProgress, python }) {
  signal.throwIfAborted();
  const cached = kind === 'health' ? await readCachedHealth(files.health) : await readCached(files.analysis);
  signal.throwIfAborted();
  if (cached) return cached;
  const top = (await git(root, ['rev-parse', '--show-toplevel'], { ...GIT_OPTIONS, signal })).replace(/\r?\n$/, '');
  const staging = await privateStaging(top);
  const publication = path.join(cache, `.analysis-${randomUUID()}.tmp`);
  const healthPublication = path.join(cache, `.health-${randomUUID()}.tmp`);
  try {
    await materializeTree(root, commit, { ...GIT_OPTIONS, signal }, async temp => {
      signal.throwIfAborted();
      return runEngine(temp, { signal, python, outputDir: staging,
        onProgress: line => onProgress(scrub(line, temp, staging)) });
    });
    signal.throwIfAborted();
    const contents = await readAnalysisText(path.join(staging, 'analysis.json'));
    const parsed = parseAnalysis(contents);
    // A health problem never breaks the analysis: only healthAt reports it.
    // Injected runners may write only the analysis; the native engine writes both.
    let healthText = null;
    let health = null;
    let healthProblem = 'The engine did not write a health report for this commit.';
    try {
      healthText = await readAnalysisText(path.join(staging, 'health.json'));
      health = parseHealth(healthText);
    } catch (error) {
      healthText = null;
      if (error.code !== 'ENOENT') healthProblem = `The health report from the engine could not be read: ${error.message}`;
    }
    if (kind === 'health' && !health) throw new Error(healthProblem);
    await directory(cache);
    await fs.writeFile(publication, contents, { flag: 'wx', mode: 0o600 });
    if (health) await fs.writeFile(healthPublication, healthText, { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    await fs.rename(publication, files.analysis);
    if (health) await fs.rename(healthPublication, files.health);
    await prune(cache);
    return kind === 'health' ? health : parsed;
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(scrub(error.message, staging, publication, healthPublication));
  } finally {
    const cleanup = await Promise.allSettled([fs.rm(staging, { recursive: true, force: true }),
      fs.rm(publication, { force: true }), fs.rm(healthPublication, { force: true })]);
    const failure = cleanup.find(result => result.status === 'rejected');
    if (failure) throw new Error(scrub(failure.reason.message, staging, publication, healthPublication));
  }
}

function subscribe(work, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const subscriber = { onProgress };
    const remove = () => {
      signal?.removeEventListener('abort', abort);
      work.subscribers.delete(subscriber);
    };
    const abort = () => {
      remove();
      // Remaining callers still need the result. The last waits for run cleanup.
      if (work.subscribers.size) reject(signal.reason);
      else work.controller.abort(signal.reason);
    };
    work.subscribers.add(subscriber);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    work.promise.then(result => {
      remove();
      if (signal?.aborted) reject(signal.reason);
      else resolve(result);
    }, error => {
      remove();
      reject(signal?.aborted ? signal.reason : error);
    });
  });
}

async function atCommit(kind, root, commit, { runEngine = nativeRunner, signal, onProgress, python } = {}) {
  signal?.throwIfAborted();
  root = await fs.realpath(root);
  if (typeof commit !== 'string' || !OID.test(commit.toLowerCase())) throw new Error('Use a full Git commit ID.');
  commit = commit.toLowerCase();
  const gitOptions = { ...GIT_OPTIONS, signal };
  const format = (await git(root, ['rev-parse', '--show-object-format'], gitOptions)).trim();
  if (commit.length !== (format === 'sha256' ? 64 : 40) ||
      (await git(root, ['cat-file', '-t', commit], gitOptions).catch(error => {
        signal?.throwIfAborted();
        if (typeof error.code !== 'number') throw error;
        return '';
      })).trim() !== 'commit') {
    throw new Error('The selected Git commit is unavailable.');
  }
  // A new engine version can group differently, so it never reuses an older analysis.
  const revision = runEngine === nativeRunner ? GENERATOR : 'injected-runner';
  const key = createHash('sha256').update(JSON.stringify([commit, revision])).digest('hex');
  const healthKey = createHash('sha256').update(JSON.stringify([commit, revision, HEALTH_VERSION])).digest('hex');
  const cache = await cacheDirectory(root);
  const files = { analysis: path.join(cache, key + '.json'), health: path.join(cache, healthKey + '.health.json') };
  const file = kind + ':' + files[kind];
  let work = inFlight.get(file);
  while (work?.controller.signal.aborted) {
    await work.promise.catch(() => {});
    work = inFlight.get(file);
  }
  signal?.throwIfAborted();
  if (!work) {
    const controller = new AbortController();
    const subscribers = new Set();
    const notify = line => {
      for (const subscriber of subscribers) {
        try { subscriber.onProgress?.(line); } catch { /* Progress cannot interrupt shared work. */ }
      }
    };
    const promise = build(root, commit, cache, files, kind, { runEngine, signal: controller.signal,
      onProgress: notify, python }).finally(() => inFlight.delete(file));
    work = { controller, subscribers, promise };
    inFlight.set(file, work);
  }
  return subscribe(work, signal, onProgress);
}

const analysisAt = (root, commit, options) => atCommit('analysis', root, commit, options);
const healthAt = (root, commit, options) => atCommit('health', root, commit, options);

async function removeEmpty(folder) {
  await fs.rmdir(folder).catch(error => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  });
}

async function prune(cache) {
  await pruneKind(cache, name => CACHE_FILE.test(name), true);
  await pruneKind(cache, name => HEALTH_FILE.test(name), false);
}

async function pruneKind(cache, matches, legacyFolders) {
  const entries = [];
  for (const item of await fs.readdir(cache, { withFileTypes: true })) {
    // Older releases stored analyses in commit-named directories.
    const folder = legacyFolders && item.isDirectory() && OID.test(item.name) ? path.join(cache, item.name) : null;
    const file = folder ? path.join(folder, 'analysis.json') : path.join(cache, item.name);
    if (!folder && (!item.isFile() || !matches(item.name))) continue;
    const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.isFile()) entries.push({ file, folder, time: stat.mtimeMs });
    else if (!stat && folder) await removeEmpty(folder);
  }
  entries.sort((a, b) => b.time - a.time || a.file.localeCompare(b.file));
  for (const entry of entries.slice(20)) {
    const latest = await fs.lstat(entry.file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (latest?.isFile() && latest.mtimeMs === entry.time) await fs.rm(entry.file, { force: true });
    if (entry.folder) await removeEmpty(entry.folder);
  }
}
module.exports = { analysisAt, healthAt };
