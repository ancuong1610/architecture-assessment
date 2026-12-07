'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { GIT_OPTIONS, historyRefs, localGit, changedLines } = require('./architecture-history.cjs');
const { modelAt } = require('./model-at.cjs');
const { ancestry, changedFilesFromNameStatus, diffModels, indexModel, pathOnSide } = require('./model-diff.cjs');

const exec = promisify(execFile);
const LOCAL = 'refs/heads/';
const REMOTE = 'refs/remotes/';
const ORIGIN_HEAD = REMOTE + 'origin/HEAD';
const STALE_AFTER = 14 * 24 * 60 * 60 * 1000;
const FILE_LIMIT = 100_000;
const OUTPUT_LIMIT = { maxBuffer: 64 * 1024 * 1024 };
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--relative'];
const LOG_FLAGS = ['-z', '--encoding=UTF-8', '--no-color', '--no-notes', '--no-show-signature', '--no-decorate'];
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function knownBranches(root) {
  const { refs } = await historyRefs(root);
  return refs.filter(({ ref }) => ref.startsWith('refs/') && !ref.endsWith('/HEAD'));
}

async function assertKnownRef(root, ref) {
  const refs = await knownBranches(root);
  if (!refs.some(branch => branch.ref === ref)) throw new Error('Select a branch from the available Git references.');
}

async function resolveRef(root, ref) {
  const commit = (await localGit(root, ['rev-parse', '--verify', ref + '^{commit}'])).trim();
  if (!oid.test(commit)) throw new Error('The selected Git commit is unavailable.');
  return { ref, commit };
}

async function resolveKnownRef(root, ref) {
  await assertKnownRef(root, ref);
  return resolveRef(root, ref);
}

async function resolveTarget(root) {
  const [refs, originRefs] = await Promise.all([
    knownBranches(root),
    localGit(root, ['for-each-ref', '--format=%(refname)%00%(symref)', ORIGIN_HEAD])
  ]);
  const [, origin] = originRefs.split('\n').map(line => line.split('\0')).find(([ref]) => ref === ORIGIN_HEAD) ?? [];
  const ref = [origin, LOCAL + 'main', LOCAL + 'master'].find(name => refs.some(branch => branch.ref === name));
  if (!ref) throw new Error('No target branch found: set one explicitly.');
  return resolveRef(root, ref);
}

const NAME_ORDER = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// By name, not by recency: natural order ("b2" before "b10"), case-insensitive. The default and the checked-out branch lead.
function sortBranches(branches, { defaultRef } = {}) {
  const rank = branch => branch.ref === defaultRef ? 0 : branch.current ? 1 : 2;
  return [...branches].sort((a, b) => rank(a) - rank(b) || NAME_ORDER.compare(a.label, b.label) || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

async function listBranches(root) {
  const [{ refs: all, defaultRef }, upstreams] = await Promise.all([
    historyRefs(root),
    localGit(root, ['for-each-ref', '--format=%(refname)%00%(upstream)', 'refs/heads'])
  ]);
  const refs = all.filter(({ ref }) => ref.startsWith('refs/') && !ref.endsWith('/HEAD'));
  const tracking = new Map(upstreams.split('\n').map(line => line.split('\0'))
    .filter(([, upstream]) => upstream?.startsWith(REMOTE)));
  const represented = new Set(refs.map(branch => tracking.get(branch.ref)).filter(Boolean));
  return sortBranches(refs.filter(branch => !represented.has(branch.ref)).map(branch => {
    const remote = tracking.get(branch.ref);
    return remote ? { ...branch, remote } : branch;
  }), { defaultRef });
}

async function gitSupportsMergeTree(root) {
  const version = await localGit(root, ['--version']);
  const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(version) ?? [];
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 38);
}

async function canRunMergeTree(root) {
  // Merge drivers and renormalization filters can run commands outside Git's object store.
  const missing = error => error.code === 1 && !error.stderr;
  const drivers = await localGit(root, ['config', '--name-only', '--get-regexp',
    '^(merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process))$'])
    .then(output => output.trim().split('\n'), error => missing(error) ? [] : null);
  if (!drivers || drivers.some(key => key.startsWith('merge.'))) return false;
  if (!drivers.length) return true;
  return localGit(root, ['config', '--type=bool', '--get', 'merge.renormalize'])
    .then(value => value.trim() === 'false', missing);
}

async function conflicts(root, target, head, enabled) {
  if (!enabled) return { state: 'unknown' };
  let temp;
  try {
    const objects = (await localGit(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).replace(/\r?\n$/, '');
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'architecture-merge-'));
    const objectDirectory = path.join(temp, 'objects');
    await fs.mkdir(objectDirectory);
    // Git accepts a C-quoted entry, so a path containing the list separator is still one directory.
    const alternate = '"' + objects.replace(/[\\"]/g, '\\$&') + '"';
    const alternates = [alternate, GIT_OPTIONS.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean);
    await localGit(root, ['merge-tree', '--write-tree', '--name-only', '-z', target, head], {
      ...OUTPUT_LIMIT,
      env: {
        ...GIT_OPTIONS.env,
        GIT_OBJECT_DIRECTORY: objectDirectory,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(path.delimiter)
      }
    });
    return { state: 'clean' };
  } catch (error) {
    if (error.code !== 1 || typeof error.stdout !== 'string') return { state: 'unknown' };
    const endOfTree = error.stdout.indexOf('\0');
    if (!oid.test(error.stdout.slice(0, endOfTree))) return { state: 'unknown' };
    const endOfFiles = error.stdout.indexOf('\0\0', endOfTree);
    if (endOfFiles < 0) return { state: 'unknown' };
    const files = error.stdout.slice(endOfTree + 1, endOfFiles).split('\0').filter(Boolean);
    if (files.length > FILE_LIMIT) return { state: 'unknown' };
    return { state: 'conflict', files: [...new Set(files)] };
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true });
  }
}

async function mergeBase(root, first, second) {
  try {
    return (await localGit(root, ['merge-base', first, second])).trim();
  } catch (error) {
    if (error.code === 1 && !error.stdout) return null;
    throw error;
  }
}

function limitedFiles(files) {
  if (files.length > FILE_LIMIT) throw new Error('Git diff exceeded its file limit.');
  return files;
}

async function branchFiles(root, target, head) {
  const base = await mergeBase(root, target, head);
  if (!base || base === head) return { paths: [], changes: [], base };
  // Keep both touched paths for the Files column and one record per change for ownership.
  const result = await localGit(root, ['diff', '--name-status', '-z', '-M', ...DIFF_FLAGS, base, head, '--'], OUTPUT_LIMIT);
  const changes = limitedFiles(changedFilesFromNameStatus(result));
  const paths = limitedFiles(changes.flatMap(file => file.from ? [file.from, file.path] : [file.path]).sort());
  return { paths, changes, base };
}

async function openPullRequests(root) {
  try {
    // execFile resolves gh on PATH. If it is absent, no process is started.
    const { stdout } = await exec('gh', ['pr', 'list', '--state', 'open', '--json', 'headRefName,url,number', '--limit', '100'], {
      cwd: root, timeout: 10_000, windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' }
    });
    return new Map(JSON.parse(stdout).map(({ headRefName, url, number }) => [headRefName, { url, number }]));
  } catch {
    return new Map();
  }
}

async function branchRow(root, branch, target, options) {
  const { head } = branch;
  const [counts, log, files, conflict] = await Promise.all([
    localGit(root, ['rev-list', '--left-right', '--count', target + '...' + head, '--']),
    localGit(root, ['log', ...LOG_FLAGS, '--max-count=200', '--format=%an%x00%ae%x00%cI', target + '..' + head, '--']),
    branchFiles(root, target, head),
    conflicts(root, target, head, options.mergeTree)
  ]);
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
  const fields = log.split('\0');
  const authors = new Set();
  let mine = false;
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i] && authors.size < 5) authors.add(fields[i]);
    if (options.email && fields[i + 1] === options.email) mine = true;
  }
  const lastCommit = fields[2] || null;
  return { ...branch, aheadBehind: { ahead, behind }, authors: [...authors], lastCommit, files: files.paths, changes: files.changes, mergeBase: files.base, conflict,
    stale: lastCommit !== null && options.now - Date.parse(lastCommit) > STALE_AFTER, mine };
}

function addMapOverlap(branches, classify) {
  // Boxes are the ones the unified map shows. Tests and documents are counted, never boxed.
  const titles = {};
  const identities = [];
  for (const branch of branches) {
    const boxes = new Set();
    const parents = new Set();
    branch.outsideMap = 0;
    branch.evidenceFiles = { tests: 0, docs: 0 };
    for (const file of branch.changes) {
      const found = classify(file.status === 'A' ? file.path : pathOnSide(file, 'base'));
      if (found.kind === 'box') {
        boxes.add(found.id);
        if (found.parentId) parents.add(found.parentId);
        titles[found.id] = found.title;
      } else if (found.kind === 'outside') branch.outsideMap++;
      else branch.evidenceFiles[found.kind]++;
    }
    // A level-0 box is redundant next to one of its own children.
    for (const parent of parents) boxes.delete(parent);
    branch.boxes = [...boxes];
    identities.push(boxes);
    branch.overlaps = [];
    branch.heuristic = true;
    delete branch.changes;
    delete branch.mergeBase;
  }
  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      const shared = [...identities[i]].filter(id => identities[j].has(id));
      if (shared.length) {
        branches[i].overlaps.push({ branch: branches[j].ref, boxes: shared });
        branches[j].overlaps.push({ branch: branches[i].ref, boxes: shared });
      }
    }
  }
  return titles;
}

async function addOverlap(root, branches, model, target, classify) {
  if (classify) return addMapOverlap(branches, classify);
  // The overview maps files through one model only (the target's), never a model per branch.
  const files = new Set(branches.flatMap(branch => branch.changes.map(file => file.status === 'A' ? file.path : pathOnSide(file, 'base'))));
  const index = indexModel(model ?? await modelAt(root, target), files);
  function owner(file) {
    const exact = index.owners.get(file);
    if (exact) return exact;
    // A new file belongs to the nearest folder that is itself a box on the map.
    for (let folder = path.posix.dirname(file); folder !== '.'; folder = path.posix.dirname(folder)) {
      const box = index.nodes.get('box:' + folder);
      if (box) return box;
    }
    return undefined;
  }
  function atLevelOne(node) {
    const ancestor = ancestry(node.id, index).find(id => index.nodes.get(id)?.level <= 1);
    return ancestor ? index.nodes.get(ancestor) : node.level <= 1 ? node : undefined;
  }
  const levelOne = [];
  for (const branch of branches) {
    const owners = [];
    branch.outsideMap = 0;
    for (const file of branch.changes) {
      // The target model knows base paths; only an added file is looked up by its new path.
      const found = owner(file.status === 'A' ? file.path : pathOnSide(file, 'base'));
      const visible = found && atLevelOne(found);
      if (visible) owners.push(visible);
      else branch.outsideMap++;
    }
    branch.boxes = [...new Set(owners.map(node => node.id))];
    levelOne.push(new Set(owners.filter(node => node.level === 1).map(node => node.id)));
    delete branch.changes;
    delete branch.mergeBase;
    branch.overlaps = [];
    branch.heuristic = true;
  }
  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      const boxes = [...levelOne[i]].filter(id => levelOne[j].has(id));
      if (boxes.length) {
        branches[i].overlaps.push({ branch: branches[j].ref, boxes });
        branches[j].overlaps.push({ branch: branches[i].ref, boxes });
      }
    }
  }
}

async function branchOverview(root, { target: targetRef, model, boxResolver } = {}) {
  const target = await (targetRef === undefined ? resolveTarget(root) : resolveKnownRef(root, targetRef));
  const pullRequests = openPullRequests(root);
  const [listed, supported, safeMerge, email] = await Promise.all([
    listBranches(root), gitSupportsMergeTree(root), canRunMergeTree(root),
    localGit(root, ['config', '--get', 'user.email']).then(line => line.replace(/\r?\n$/, ''), () => null)
  ]);
  const candidates = listed.filter(branch => branch.ref !== target.ref &&
    !(branch.remote === target.ref && branch.head === target.commit));
  const branches = new Array(candidates.length);
  const options = { mergeTree: supported && safeMerge, email, now: Date.now() };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (next < candidates.length) {
      const i = next++;
      branches[i] = await branchRow(root, candidates[i], target.commit, options);
    }
  }));
  const mapTitles = await addOverlap(root, branches, model, target.commit, boxResolver);
  const prs = await pullRequests;
  for (const branch of branches) {
    const remote = branch.remote ?? branch.ref;
    const name = remote.startsWith(REMOTE) ? remote.slice(remote.indexOf('/', REMOTE.length) + 1) : branch.label;
    const pr = prs.get(name);
    if (pr) branch.pr = pr;
  }
  return { target, branches, gitSupportsMergeTree: supported, ...(mapTitles && { mapTitles }) };
}

function lineStatsFromNumstat(output) {
  const fields = output.split('\0');
  const stats = new Map();
  for (let i = 0; i + 1 < fields.length; i++) {
    const entry = fields[i];
    const first = entry.indexOf('\t');
    const second = entry.indexOf('\t', first + 1);
    const added = entry.slice(0, first);
    const deleted = entry.slice(first + 1, second);
    let file = entry.slice(second + 1);
    if (!file) {
      // A rename record has the old and new paths in separate NUL fields.
      i += 2;
      file = fields[i];
    }
    stats.set(file, { add: added === '-' ? null : Number(added), del: deleted === '-' ? null : Number(deleted) });
  }
  return stats;
}

async function commitsForBoxes(root, base, head, { boxes, uncappedFiles }) {
  const byFile = new Map();
  const commitsByBox = Object.fromEntries(boxes.filter(box => box.files.length).map(box => [box.id, []]));
  for (const box of boxes) {
    for (const file of uncappedFiles.get(box.id) ?? box.files) {
      for (const path of file.from ? [file.path, file.from] : [file.path]) {
        if (!byFile.has(path)) byFile.set(path, new Set());
        byFile.get(path).add(box.id);
      }
    }
  }
  if (!byFile.size) return commitsByBox;

  const output = await localGit(root, ['log', ...LOG_FLAGS, '--format=%x00%H%x00%s', '--name-only', '--no-renames',
    '--full-history', '--diff-merges=first-parent', ...DIFF_FLAGS, base + '..' + head, '--'], OUTPUT_LIMIT);
  const fields = output.split('\0');
  for (let i = 0; i + 2 < fields.length;) {
    const [, sha, subject] = fields.slice(i, i + 3);
    i += 3;
    const touched = new Set();
    // Git inserts a newline before the first path and a NUL before each commit header.
    if (fields[i]?.startsWith('\n')) fields[i] = fields[i].slice(1);
    while (fields[i]) {
      for (const box of byFile.get(fields[i++]) ?? []) touched.add(box);
    }
    for (const box of touched) {
      const commits = commitsByBox[box];
      if (commits.length < 10) commits.push({ sha, subject });
    }
  }
  return commitsByBox;
}

function addTestBehaviours(boxes, before, after, files) {
  const renames = new Map(files.filter(file => file.from).map(file => [file.from, file.path]));
  const testsByFile = model => new Map(model.facts.tests.map(test => [test.file, new Set(test.names)]));
  const beforeTests = testsByFile(before);
  const afterTests = testsByFile(after);
  const originals = new Map([...renames].map(([old, next]) => [next, old]));
  const afterPaths = new Set(files.filter(file => file.status !== 'D').map(file => file.path));
  const beforePaths = new Set(files.filter(file => file.status !== 'A').map(file => file.from ?? file.path));
  for (const [kind, model, paths, otherTests, otherPaths, boxSide] of [
    ['added', after, afterPaths, beforeTests, originals, box => box.id],
    ['removed', before, beforePaths, afterTests, renames, box => box.from ?? box.id]
  ]) {
    const byFile = new Map();
    const byUnit = new Map();
    for (const { file, units, names } of model.facts.tests) {
      if (!paths.has(file)) continue;
      const otherNames = otherTests.get(otherPaths.get(file) ?? file);
      const changed = names.filter(name => !otherNames?.has(name)).map(name => ({ text: name, test: file + '::' + name }));
      if (!changed.length) continue;
      byFile.set(file, changed);
      for (const unit of units) byUnit.set(unit, (byUnit.get(unit) ?? []).concat(changed));
    }
    const nodes = new Map(model.nodes.map(node => [node.id, node]));
    for (const box of boxes) {
      const node = nodes.get(boxSide(box));
      if (!node) continue;
      const unit = node.id.replace(/^box:(?:@runtime\/)?/, '');
      const tests = [...node.code.flatMap(file => byFile.get(file) ?? []), ...(byUnit.get(unit) ?? [])];
      box.behaviours[kind] = [...new Map(tests.map(test => [test.test, test])).values()];
    }
  }
}

async function comparisonCommits(root, { target, branch, mode = 'three-dot', other } = {}) {
  if (!['three-dot', 'two-dot', 'tips'].includes(mode)) throw new Error('Select a supported Git comparison mode.');
  if (mode === 'tips' && other === undefined) throw new Error('Comparing branch tips needs two branches.');
  const [selected, paired, baseline] = await Promise.all([
    resolveKnownRef(root, branch),
    other === undefined ? null : resolveKnownRef(root, other),
    target !== undefined ? resolveKnownRef(root, target) : other === undefined ? resolveTarget(root) : null
  ]);
  const head = paired?.commit ?? selected.commit;
  // Branch-to-branch comparisons start at the common ancestor, unless the caller asks for the two tips themselves.
  const comparisonMode = paired ? (mode === 'tips' ? 'tips' : 'three-dot') : mode;
  const fork = paired ? selected.commit : baseline.commit;
  const base = comparisonMode === 'two-dot' || comparisonMode === 'tips' ? fork : await mergeBase(root, fork, head);
  if (!base) throw new Error('The selected Git branches have no available merge base.');
  return { base, head, fork, mode: comparisonMode };
}

async function compareRefs(root, options) {
  const { base, head, fork, mode } = await comparisonCommits(root, options);
  const args = ['-M', '-z', ...DIFF_FLAGS, base, head, '--'];
  const baseModel = modelAt(root, base);
  const [before, after, names, numstat] = await Promise.all([
    baseModel, head === base ? baseModel : modelAt(root, head),
    localGit(root, ['diff', '--name-status', ...args], OUTPUT_LIMIT),
    localGit(root, ['diff', '--numstat', ...args], OUTPUT_LIMIT)
  ]);
  const files = limitedFiles(changedFilesFromNameStatus(names));
  const top = (await localGit(root, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  const prefix = path.relative(top, root).split(path.sep).join('/');
  const modified = files.filter(file => file.status === 'M').map(file => file.path);
  const lines = await changedLines(top, prefix, head, base, modified);
  const diff = diffModels(before, after, files, { lineStats: lineStatsFromNumstat(numstat), changedLines: lines });
  addTestBehaviours(diff.boxes, before, after, files);
  const commitsByBox = await commitsForBoxes(root, base, head, diff);
  return { base, head, fork, mode, diff, commitsByBox };
}

module.exports = { resolveTarget, listBranches, sortBranches, assertKnownRef, branchOverview, compareRefs, comparisonCommits, mergeBase };
