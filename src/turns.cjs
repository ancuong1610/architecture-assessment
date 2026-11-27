'use strict';

const fs = require('node:fs/promises');
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = require('node:fs').constants;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { repositoryFiles } = require('./analyze.cjs');
const { checkAnchoredClaims } = require('./intent.cjs');
const { ensureAssessmentIgnored } = require('./repository-hygiene.cjs');
const { git, localFile, localPath, readJson, snapshot, VIEW, HISTORY_VIEW, SELECTION } = require('./snapshot.cjs');

const STATE = '.architecture-assessment/state';
const CLAIMS = '.architecture-assessment/claims.json';
const SESSION = /^[a-zA-Z0-9_-]{1,100}$/;
const JOURNAL = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const STATE_BUDGET = 128 * 1024 * 1024;
const BASH_HINT_LIMIT = 32;
const LOCAL_GIT = { env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } };

function workspaceFile(file) {
  return localPath(file) && ![VIEW, HISTORY_VIEW, SELECTION].includes(file) && !file.startsWith(STATE + '/');
}

async function verifyDirectory(directory) {
  if (await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory()) {
    throw new Error('The turn state directory must be inside the workspace and cannot be a symlink.');
  }
}

async function stateDirectory(root, create = false) {
  const folder = path.join(root, STATE);
  for (const directory of [path.dirname(folder), folder]) {
    if (create) await fs.mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
    try {
      await verifyDirectory(directory);
      if (create) await ensureAssessmentIgnored(directory);
    } catch (error) {
      if (!create && error.code === 'ENOENT') return null;
      throw error;
    }
  }
  if (create) await ensureIgnored(folder);
  return folder;
}

async function ensureIgnored(folder) {
  const name = path.join(folder, '.gitignore');
  const temporary = path.join(folder, '.ignore-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, '*\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, name);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function readState(folder, name) {
  try {
    return await readJson(path.join(folder, name), STATE_BUDGET);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Publish a complete record once so retries and simultaneous hook processes share the same result.
async function createRecord(folder, name, value) {
  const temporary = path.join(folder, '.turn-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      await fs.link(temporary, path.join(folder, name));
      return value;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return await readState(folder, name);
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function compareStarts(left, right) {
  return left.startedAt - right.startedAt || left.index - right.index || left.session.localeCompare(right.session);
}

function compareEnds(left, right) {
  return left.endedAt - right.endedAt || compareStarts(left, right);
}

async function records(folder, { active = false, session } = {}) {
  if (!folder) return [];
  const names = await fs.readdir(folder);
  const turns = new Set(names.filter(name => name.startsWith('turn-')));
  const pattern = /^(turn|start)-([a-zA-Z0-9_-]{1,100})-(\d+)\.json$/;
  const selected = names.filter(name => {
    const match = pattern.exec(name);
    if (!match || (session !== undefined && match[2] !== session)) return false;
    return match[1] === 'turn' || (active && !turns.has('turn-' + name.slice(6)));
  });
  const result = [];
  for (const name of selected) {
    const record = await readState(folder, name) ??
      (name.startsWith('start-') ? await readState(folder, 'turn-' + name.slice(6)) : undefined);
    if (record) result.push(record);
  }
  return result.sort(compareStarts);
}

async function readTurns(directory) {
  const root = await fs.realpath(directory);
  return records(await stateDirectory(root));
}

function latestTurn(turns) {
  return turns.reduce((latest, turn) => latest && compareEnds(latest, turn) >= 0 ? latest : turn, undefined);
}

async function turnIndex(folder, session, index, mode = 'current', promptId) {
  if (typeof session !== 'string' || !SESSION.test(session)) {
    throw new Error('A session must contain 1–100 letters, digits, hyphens or underscores.');
  }
  if (index === undefined) {
    const turns = await records(folder, { active: true, session });
    const prior = promptId && turns.find(turn => turn.promptId === promptId);
    if (prior) index = prior.index;
    else {
      const active = turns.reduce((maximum, turn) => turn.endedAt === undefined ? Math.max(maximum, turn.index) : maximum, -1);
      if (active >= 0 && mode !== 'newPrompt') index = active;
      else {
        const latest = turns.reduce((maximum, turn) => Math.max(maximum, turn.index), -1);
        index = mode === 'current' ? latest : latest + 1;
      }
    }
  }
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Pass a non-negative turn index for an existing turn.');
  return index;
}

async function readIntent(root, graph, { files, textRepositoryFiles, checkGeneratedDocuments } = {}) {
  const target = await localFile(root, CLAIMS);
  if (!target) return { claims: [], statuses: [], available: false };
  const stat = await fs.stat(target, { bigint: true });
  const { claims, generated } = (await readJson(target)) ?? {};
  if (!Array.isArray(claims) || claims.some(claim => typeof claim?.id !== 'string' || !claim.id) ||
      new Set(claims.map(claim => claim.id)).size !== claims.length) {
    throw new Error('Expected a claims array with unique string IDs in ' + CLAIMS + '.');
  }
  const statuses = await checkAnchoredClaims(root, graph, claims, {
    repositoryFiles: files ?? await repositoryFiles(root), textRepositoryFiles
  });
  // An extraction can republish identical claims after reviewing a changed document.
  const generation = [stat.ino, stat.mtimeNs].join(':');
  const result = { claims, statuses, available: true, generation };
  if (checkGeneratedDocuments && Array.isArray(generated?.documents)) {
    const documents = new Map(generated.documents.filter(document =>
      localPath(document?.doc) && typeof document.sha256 === 'string' && /^[a-f\d]{64}$/.test(document.sha256))
      .map(({ doc, sha256 }) => [doc, sha256]));
    const hashes = await fileHashes(root, documents.keys());
    result.documentsChanged = [...documents].filter(([doc, sha256]) => hashes[doc] !== sha256).length;
  }
  return result;
}

function carryPending(intent, previous) {
  if (!previous || previous.generation !== intent.generation) return intent;
  const pending = new Map(previous.statuses.filter(status => status.value === 'pending').map(status => [status.claimId, status]));
  if (!pending.size) return intent;
  return { ...intent, statuses: intent.statuses.map(status => pending.get(status.claimId) ?? status) };
}

async function readCurrentIntent(root, graph) {
  const [checked, turns] = await Promise.all([readIntent(root, graph), readTurns(root)]);
  const carried = carryPending(checked, latestTurn(turns)?.intent);
  if (carried === checked) return checked;
  // Keep current document anchors even when the latest turn carries a pending verdict.
  return { ...carried, statuses: carried.statuses.map((status, index) => {
    if (status === checked.statuses[index]) return status;
    const { anchor, lines, unanchored, resolvedArgs, reason: operandReason } = checked.statuses[index];
    return { ...status, anchor, lines, unanchored, resolvedArgs, operandReason };
  }) };
}

async function fileHashes(root, files) {
  const entries = [];
  for (const file of files) {
    const target = await localFile(root, file);
    if (!target) continue;
    try {
      const handle = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        if (!(await handle.stat()).isFile()) continue;
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        entries.push([file, hash.digest('hex')]);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    }
  }
  return Object.fromEntries(entries);
}

async function capture(root) {
  const graph = await snapshot(root, { loadFocus: false });
  const inventory = await repositoryFiles(root);
  const files = inventory.filter(workspaceFile).sort();
  const hashes = await fileHashes(root, files);
  const capturedFiles = Object.keys(hashes);
  Object.defineProperty(capturedFiles, 'evidenceInventory', { value: inventory.evidenceInventory });
  const intent = await readIntent(root, graph, { files: capturedFiles, textRepositoryFiles: inventory });
  return { fingerprint: graph.fingerprint, revision: graph.revision, hashes, intent,
    nodes: graph.nodes, imports: graph.edges.filter(edge => edge.kind === 'import') };
}

function changedPaths(before, after) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter(file => (Object.hasOwn(before, file) ? before[file] : undefined) !==
    (Object.hasOwn(after, file) ? after[file] : undefined)).sort();
}

async function baselineAttribution(root, files) {
  const authors = new Map();
  // The NUL-delimited log names workspace paths as seen from its Git root.
  const gitRoot = (await git(root, ['rev-parse', '--show-toplevel'], LOCAL_GIT).catch(() => '')).replace(/\r?\n$/, '');
  if (gitRoot) {
    const prefix = path.relative(gitRoot, root).split(path.sep).join('/');
    const wanted = new Set(files.map(file => prefix ? prefix + '/' + file : file));
    const log = await git(root, ['log', '--format=%x00%an', '--name-only', '-z', '--no-renames',
      '--no-show-signature', 'HEAD', '--', '.'], LOCAL_GIT).catch(() => '');
    const fields = log.split('\0');
    for (let index = 0; index < fields.length && wanted.size; index++) {
      if (fields[index] !== '') continue;
      const author = fields[++index];
      let first = true;
      while (fields[index + 1]) {
        const entry = fields[++index];
        const file = first ? entry.replace(/^\n/, '') : entry;
        first = false;
        if (wanted.delete(file)) authors.set(prefix ? file.slice(prefix.length + 1) : file, author);
      }
    }
  }
  return Object.fromEntries(files.map(file => [file, { source: 'unknown', author: authors.get(file) ?? null }]));
}

async function beginTurn(directory, session, index, { newPrompt = false, promptId } = {}) {
  const root = await fs.realpath(directory);
  const folder = await stateDirectory(root, true);
  index = await turnIndex(folder, session, index, newPrompt ? 'newPrompt' : 'begin', promptId);
  const key = session + '-' + index;
  const existing = await readState(folder, 'turn-' + key + '.json') ?? await readState(folder, 'start-' + key + '.json');
  if (existing) return { session, index, fingerprint: existing.startFingerprint ?? existing.fingerprint };
  const startedAt = Date.now();
  const history = await records(folder, { active: true });
  const previous = latestTurn(history.filter(turn => turn.endedAt !== undefined && turn.endedAt <= startedAt));
  const start = await capture(root);
  const between = previous ? changedPaths(previous.hashes, start.hashes) : [];
  const baseline = history.length ? undefined : await baselineAttribution(root, Object.keys(start.hashes));
  const active = 'start-' + key + '.json';
  const completed = 'turn-' + key + '.json';
  const ready = await readState(folder, completed);
  if (ready) return { session, index, fingerprint: ready.startFingerprint };
  const token = randomUUID();
  const journal = journalPath(folder, key, token);
  await fs.mkdir(journal);
  let keep = false;
  try {
    const record = await createRecord(folder, active, {
      session, index, startedAt, ...start, journal: token, intent: carryPending(start.intent, previous?.intent),
      between, baselineAttribution: baseline, promptId
    });
    const finished = await readState(folder, completed);
    if (finished) {
      if (record?.journal === token) await fs.rm(path.join(folder, active), { force: true });
      return { session, index, fingerprint: finished.startFingerprint };
    }
    keep = record.journal === token;
    if (newPrompt) {
      // A new prompt in the same session supersedes any start left by a missed Stop.
      const abandoned = history.filter(turn => turn.session === session && turn.index < index && turn.endedAt === undefined);
      for (const turn of abandoned) {
        const oldKey = session + '-' + turn.index;
        await fs.rm(path.join(folder, 'start-' + oldKey + '.json'), { force: true });
        for (const sealed of [false, true]) {
          await fs.rm(journalPath(folder, oldKey, turn.journal, sealed), { recursive: true, force: true });
        }
      }
    }
    return { session, index, fingerprint: record.fingerprint };
  } finally {
    if (!keep) await fs.rm(journal, { recursive: true, force: true });
  }
}

function journalPath(folder, key, token, sealed = false) {
  if (typeof token !== 'string' || !JOURNAL.test(token)) throw new Error('The turn touch journal ID is invalid.');
  return path.join(folder, (sealed ? 'sealed-' : 'touch-') + key + '-' + token);
}

async function recordTouched(directory, session, index, file) {
  const root = await fs.realpath(directory);
  const folder = await stateDirectory(root);
  index = await turnIndex(folder, session, index);
  const key = session + '-' + index;
  if (typeof file === 'string' && path.isAbsolute(file)) {
    const canonical = await fs.realpath(file).catch(() => file);
    // A deleted path may still use a noncanonical spelling of the workspace root.
    const suppliedRoot = path.resolve(directory);
    const relative = path.relative(suppliedRoot, file);
    file = localPath(relative) ? relative : path.relative(root, canonical);
  }
  if (!workspaceFile(file)) throw new Error('Pass a workspace-relative file path, or an absolute path inside the workspace.');
  await recordHint(folder, key, { file });
  return { session, index, file };
}

async function recordBashHint(directory, session, command) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('Expected a Bash command hint.');
  const root = await fs.realpath(directory);
  const folder = await stateDirectory(root);
  const index = await turnIndex(folder, session);
  await recordHint(folder, session + '-' + index, { command: command.slice(0, 4096) });
}

async function recordCommandHint(journal, command) {
  for (let index = 0; index < BASH_HINT_LIMIT; index++) {
    const name = 'bash-' + String(index).padStart(2, '0') + '.json';
    const record = await readState(journal, name) ?? await createRecord(journal, name, { command });
    if (record?.command === command) return;
  }
}

async function recordHint(folder, key, hint) {
  const start = folder && await readState(folder, 'start-' + key + '.json');
  if (!start || await readState(folder, 'turn-' + key + '.json')) {
    throw new Error('No active turn for this session and index.');
  }
  const journal = journalPath(folder, key, start.journal);
  try {
    await verifyDirectory(journal);
    await ensureAssessmentIgnored(folder);
    if (hint.command !== undefined) await recordCommandHint(journal, hint.command);
    else {
      const id = createHash('sha256').update(hint.file).digest('hex');
      await createRecord(journal, id + '.json', hint);
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('The turn has stopped accepting touches.');
    throw error;
  }
}

function byId(items) {
  return new Map(items.map(item => [item.id, item]));
}

function importKey(edge) {
  return JSON.stringify([edge.source, edge.target, edge.file, edge.line]);
}

function diffElements(start, end, paths) {
  const before = byId(start.nodes);
  const after = byId(end.nodes);
  const oldImports = new Set(start.imports.map(importKey));
  const newImports = new Set(end.imports.map(importKey));
  const added = end.nodes.filter(node => !before.has(node.id));
  const removed = start.nodes.filter(node => !after.has(node.id));
  const changedIds = new Set(end.nodes.filter(node => before.has(node.id) &&
    ((node.kind === 'file' && paths.has(node.file)) || JSON.stringify(node) !== JSON.stringify(before.get(node.id))))
    .map(node => node.id));
  const impacts = new Set();
  function lift(nodes, lookup) {
    for (const node of nodes) {
      let parent = lookup.get(node.parent);
      while (parent) {
        if (parent.kind === 'component') impacts.add(parent.id);
        parent = lookup.get(parent.parent);
      }
    }
  }
  lift([...added, ...end.nodes.filter(node => changedIds.has(node.id))], after);
  lift(removed, before);
  return {
    added, removed,
    changed: end.nodes.filter(node => before.has(node.id) && (changedIds.has(node.id) || impacts.has(node.id))),
    addedEdges: end.imports.filter(edge => !oldImports.has(importKey(edge))),
    removedEdges: start.imports.filter(edge => !newImports.has(importKey(edge)))
  };
}

function updateIntent(start, end, paths, previous) {
  const before = new Map(start.intent.statuses.map(status => [status.claimId, status]));
  const claims = byId(end.intent.claims);
  const statuses = carryPending(carryPending(end.intent, start.intent), previous?.intent).statuses.map(status => {
    if (!paths.has(claims.get(status.claimId).doc)) return status;
    return { claimId: status.claimId, value: 'pending', time: status.time,
      reason: 'source document changed in this turn', evidence: [] };
  });
  const after = new Map(statuses.map(status => [status.claimId, status]));
  const statusChanges = [];
  for (const claimId of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(claimId) ?? null;
    const current = after.get(claimId) ?? null;
    if (comparableStatus(previous) !== comparableStatus(current)) statusChanges.push({ claimId, before: previous, after: current });
  }
  return { intent: { ...end.intent, statuses }, statusChanges };
}

function comparableStatus(status) {
  if (!status?.staleEvidence) return JSON.stringify(status);
  const { section, element } = status.staleEvidence;
  // The intent check timestamps uncommitted evidence at evaluation time.
  const normalize = evidence => evidence?.commit === null ? { ...evidence, time: undefined } : evidence;
  return JSON.stringify({ ...status, staleEvidence: { section: normalize(section), element: normalize(element) } });
}

function attribute(start, paths, touchedPaths, ambiguous) {
  const touched = new Set(touchedPaths);
  const between = new Set(start.between);
  return Object.fromEntries([...new Set([...between, ...paths])].sort().map(file => {
    if (!paths.has(file)) return [file, { source: 'human' }];
    if (!touched.has(file)) return [file, { source: 'unconfirmed' }];
    const source = between.has(file) ? 'mixed' : 'agent';
    return [file, ambiguous ? { source, ambiguous: true } : { source, session: start.session, index: start.index }];
  }));
}

async function endTurn(directory, session, index) {
  const root = await fs.realpath(directory);
  const folder = await stateDirectory(root);
  index = await turnIndex(folder, session, index);
  if (!folder) throw new Error('No active turn for this session and index.');
  const key = session + '-' + index;
  const name = 'turn-' + key + '.json';
  const existing = await readState(folder, name);
  if (existing) return existing;
  const start = await readState(folder, 'start-' + key + '.json');
  if (!start) {
    const finished = await readState(folder, name);
    if (finished) return finished;
    throw new Error('No active turn for this session and index.');
  }

  await ensureAssessmentIgnored(folder);
  const end = await capture(root);
  const endedAt = Date.now();
  const journal = journalPath(folder, key, start.journal);
  const sealed = journalPath(folder, key, start.journal, true);
  // Renaming the journal closes it atomically. Published entries move with the directory.
  try {
    await verifyDirectory(journal);
    await fs.rename(journal, sealed);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const touches = await verifyDirectory(sealed).then(() => fs.readdir(sealed)).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    if (await readState(folder, name)) return null;
    throw new Error('The active turn touch journal is missing.');
  });
  if (!touches) return readState(folder, name);
  const touchedPaths = [];
  for (const name of touches.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    const entry = await readState(sealed, name);
    if (entry) touchedPaths.push(entry.file);
  }
  const bashHints = [];
  for (const name of touches.filter(name => /^bash-\d{2}\.json$/.test(name)).sort().slice(0, BASH_HINT_LIMIT)) {
    const entry = await readState(sealed, name);
    if (typeof entry?.command === 'string') bashHints.push(entry.command);
  }
  const history = await records(folder, { active: true });
  const ambiguous = history.some(other => other.session !== session &&
    other.startedAt <= endedAt && (other.endedAt === undefined || other.endedAt > start.startedAt));
  const previous = latestTurn(history.filter(other => other.endedAt !== undefined));
  const paths = new Set(changedPaths(start.hashes, end.hashes));
  const result = await createRecord(folder, name, {
    session, index, startedAt: start.startedAt, endedAt, startFingerprint: start.fingerprint,
    fingerprint: end.fingerprint, startRevision: start.revision, revision: end.revision, hashes: end.hashes,
    ...diffElements(start, end, paths), ...updateIntent(start, end, paths, previous),
    touchedPaths: touchedPaths.sort(), attribution: attribute(start, paths, touchedPaths, ambiguous),
    ...(bashHints.length ? { bashHints } : {}),
    ...(start.promptId ? { promptId: start.promptId } : {}),
    baselineAttribution: start.baselineAttribution
  });
  await Promise.all([fs.rm(path.join(folder, 'start-' + key + '.json'), { force: true }),
    fs.rm(sealed, { recursive: true, force: true })]);
  return result;
}

module.exports = { STATE, SELECTION, CLAIMS, LOCAL_GIT, stateDirectory, beginTurn, endTurn, recordTouched, recordBashHint,
  readTurns, latestTurn, readIntent, carryPending, readCurrentIntent };
