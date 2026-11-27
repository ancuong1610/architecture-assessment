const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { git, historicalGraph, localPath, VIEW, HISTORY_VIEW } = require('./snapshot.cjs');
const { buildReview } = require('./slice-review.cjs');

const COMMIT_LIMIT = 100;
const MAX_COMMIT_LIMIT = 500;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const COMMIT_FORMAT = '%H%x00%P%x00%s%x00%cI';
const GIT_OPTIONS = {
  env: { ...process.env, GIT_GRAFT_FILE: os.devNull, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' }
};

function localGit(root, args, options) {
  return git(root, args, { ...GIT_OPTIONS, ...options });
}

async function historyRefs(root) {
  const [listed, checkedOut, detached] = await Promise.all([
    localGit(root, ['for-each-ref', '--sort=refname', '--format=%(refname)%00%(objectname)%00%(symref)%00%(objecttype)',
      'refs/heads', 'refs/remotes']),
    localGit(root, ['symbolic-ref', '--quiet', 'HEAD']).then(line => line.trim(), () => null),
    localGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then(line => line.trim(), () => null)
  ]);
  const refs = [];
  let originHead;
  for (const line of listed.split('\n')) {
    const [ref, head, symbolicTarget, type] = line.split('\0');
    if (ref === 'refs/remotes/origin/HEAD') originHead = symbolicTarget;
    if (symbolicTarget || type !== 'commit' || !OBJECT_ID.test(head ?? '')) continue;
    const label = ref.replace(/^refs\/(?:heads|remotes)\//, '');
    refs.push({ ref, label, head, current: ref === checkedOut });
  }
  if (!checkedOut && detached && OBJECT_ID.test(detached)) {
    refs.unshift({ ref: 'HEAD', label: 'Detached HEAD', head: detached, current: true });
  }
  const configuredDefault = originHead?.startsWith('refs/remotes/origin/') &&
    ('refs/heads/' + originHead.slice('refs/remotes/origin/'.length));
  const conventional = ['main', 'master', 'trunk'].map(branch => 'refs/heads/' + branch);
  const defaultRef = [configuredDefault, originHead, ...conventional, checkedOut, refs[0]?.ref]
    .find(ref => ref && refs.some(candidate => candidate.ref === ref)) ?? null;
  return { refs, defaultRef };
}

async function restoreShallowParents(root, commits) {
  const boundaries = commits.filter(commit => !commit.parents.length);
  if (!boundaries.length || (await localGit(root, ['rev-parse', '--is-shallow-repository'])).trim() !== 'true') return;
  // Revision walks omit the parents at each shallow boundary. The raw commit
  // headers preserve those IDs so missing parents do not resemble true roots.
  const objects = await localGit(root, ['cat-file', '--batch'], {
    input: boundaries.map(commit => commit.sha + '\n').join(''), encoding: 'buffer'
  });
  let offset = 0;
  for (const commit of boundaries) {
    const lineEnd = objects.indexOf(10, offset);
    const [sha, type, sizeText] = objects.toString('ascii', offset, lineEnd).split(' ');
    const size = Number(sizeText);
    const objectEnd = lineEnd + 1 + size;
    const headerEnd = objects.indexOf('\n\n', lineEnd + 1);
    if (lineEnd < offset || sha !== commit.sha || type !== 'commit' || !Number.isSafeInteger(size) ||
        size <= 0 || objects[objectEnd] !== 10 || headerEnd < lineEnd + 1 || headerEnd >= objectEnd) {
      throw new Error('Git returned invalid commit metadata.');
    }
    const header = objects.toString('utf8', lineEnd + 1, headerEnd);
    commit.parents = header.split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7));
    if (commit.parents.some(parent => !OBJECT_ID.test(parent))) throw new Error('Git returned invalid commit metadata.');
    offset = objectEnd + 1;
  }
}

async function readCommits(root, head, limit) {
  const result = await localGit(root, ['log', '-z', '--no-notes', '--no-show-signature', '--no-decorate', '--no-color',
    '--date-order', '--format=' + COMMIT_FORMAT, '--max-count=' + limit, head, '--']);
  const fields = result.split('\0');
  const commits = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [sha, parentList, subject, date] = fields.slice(i, i + 4);
    const parents = parentList ? parentList.split(' ') : [];
    if (!OBJECT_ID.test(sha) || parents.some(parent => !OBJECT_ID.test(parent))) {
      throw new Error('Git returned invalid commit metadata.');
    }
    commits.push({ sha, parents, subject, date });
  }
  await restoreShallowParents(root, commits);
  return commits;
}

async function historyCommits(root, ref, options = {}) {
  const requested = options?.limit;
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_COMMIT_LIMIT, Math.max(COMMIT_LIMIT, Math.trunc(requested))) : COMMIT_LIMIT;
  const { refs, defaultRef } = await historyRefs(root);
  const selected = refs.find(candidate => candidate.ref === ref);
  if (!selected) throw new Error('Select a branch from the available Git references.');
  const defaultHead = refs.find(candidate => candidate.ref === defaultRef)?.head;
  const [commits, bases] = await Promise.all([
    readCommits(root, selected.head, limit + 1),
    defaultHead && ref !== defaultRef
      ? localGit(root, ['merge-base', '--all', defaultHead, selected.head])
        .then(line => line.trim().split('\n').filter(value => OBJECT_ID.test(value)), () => [])
      : []
  ]);
  const branchBase = bases.length === 1 ? bases[0] : null;
  const branchBaseStatus = ref === defaultRef ? 'default-branch' :
    !branchBase ? 'unavailable' : branchBase === selected.head ? 'integrated' : 'available';
  const visible = commits.slice(0, limit);
  const visibleIds = new Set(visible.map(commit => commit.sha));
  return { ref, head: selected.head, branchBase, branchBaseStatus, commits: visible,
    refs: refs.filter(candidate => visibleIds.has(candidate.head)), truncated: commits.length > limit, limit };
}

async function resolveCommit(root, value) {
  if (typeof value !== 'string' || !OBJECT_ID.test(value)) throw new Error('Use a full Git commit ID.');
  if (await localGit(root, ['cat-file', '-t', value]).then(line => line.trim(), () => null) !== 'commit') {
    throw new Error('The selected Git commit is unavailable.');
  }
  return value;
}

const DIFF_OPTIONS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative',
  '--ignore-submodules=none', '--submodule=short'];

function scopedPath(full, prefix) {
  const file = prefix ? full.startsWith(prefix + '/') ? full.slice(prefix.length + 1) : null : full;
  return localPath(file) && file !== VIEW && file !== HISTORY_VIEW ? file : null;
}

async function changedFiles(top, prefix, head, base) {
  const args = base ? ['diff', base, head] : ['diff-tree', '-r', '--root', '--no-commit-id', head];
  const output = await localGit(top, [...args, ...DIFF_OPTIONS, '--name-status', '-z', '--', ...(prefix ? [prefix] : [])]);
  const fields = output.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = scopedPath(fields[i + 1], prefix);
    if (file) changes.push({ file, status: fields[i] });
  }
  return changes;
}

// Match Git's quoted pathname in the patch header. Git quotes UTF-8 bytes as
// octal escapes when core.quotePath is true, while ordinary spaces are literal.
const ESCAPES = { 7: 'a', 8: 'b', 9: 't', 10: 'n', 11: 'v', 12: 'f', 13: 'r', 34: '"', 92: '\\' };
function patchPath(file) {
  let quoted = false;
  let result = '';
  for (const byte of Buffer.from(file)) {
    const escape = ESCAPES[byte];
    if (escape || byte < 32 || byte >= 127) {
      result += '\\' + (escape ?? byte.toString(8).padStart(3, '0'));
      quoted = true;
    } else {
      result += String.fromCharCode(byte);
    }
  }
  return quoted ? '"' + result + '"' : result;
}

async function changedLines(top, prefix, head, base, files, { signal } = {}) {
  signal?.throwIfAborted();
  if (!base || !files.length) return new Map();
  const fullPaths = files.map(file => prefix ? prefix + '/' + file : file);
  const paths = new Map(files.map((file, index) => {
    const full = fullPaths[index];
    return ['diff --git ' + patchPath('a/' + full) + ' ' + patchPath('b/' + full), file];
  }));
  const patch = await localGit(top, ['-c', 'core.quotePath=true', 'diff', ...DIFF_OPTIONS,
    '--no-color', '--text', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '--inter-hunk-context=0',
    '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ',
    base, head, '--', ...fullPaths], { signal, maxBuffer: 12 * 1024 * 1024, env: {
    ...GIT_OPTIONS.env, GIT_ATTR_SOURCE: head, GIT_DIFF_OPTS: '-u0'
  } });
  signal?.throwIfAborted();
  const byFile = new Map();
  let ranges;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const file = paths.get(line);
      ranges = file ? byFile.get(file) ?? { before: [], after: [] } : undefined;
      if (file) byFile.set(file, ranges);
    } else if (ranges) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const [before, removed, after, added] = match.slice(1).map(value => Number(value ?? 1));
      if (removed) ranges.before.push([before, before + removed - 1]);
      if (added) ranges.after.push([after, after + added - 1]);
    }
  }
  for (const ranges of byFile.values()) {
    for (const list of [ranges.before, ranges.after]) list.sort((a, b) => a[0] - b[0]);
  }
  return byFile;
}

function intersects(node, ranges) {
  if (!ranges?.length || !node.line) return false;
  const first = node.startLine ?? node.line;
  const last = node.endLine ?? node.line;
  let lower = 0;
  let upper = ranges.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (ranges[middle][1] < first) lower = middle + 1;
    else upper = middle;
  }
  return lower < ranges.length && ranges[lower][0] <= last;
}

function indexNodes(graph) {
  const byPath = new Map();
  for (const node of graph?.nodes ?? []) {
    if (!node.file) continue;
    if (!byPath.has(node.file)) byPath.set(node.file, []);
    byPath.get(node.file).push(node);
  }
  return byPath;
}

function compareSymbols(beforeNodes, afterNodes, ranges) {
  const declarations = nodes => new Map(nodes.filter(node => node.id.startsWith('symbol:') || node.id.startsWith('python:'))
    .map(node => [node.id, node]));
  const before = declarations(beforeNodes);
  const after = declarations(afterNodes);
  const changes = [];
  const add = ({ id, label, file, line, endLine }, status, side) => changes.push({ id, label, file, line, endLine, status, side });
  for (const [id, node] of after) {
    const prior = before.get(id);
    if (!prior) add(node, 'added', 'head');
    else if (node.kind !== prior.kind || node.signature !== prior.signature ||
      intersects(node, ranges?.after) || intersects(prior, ranges?.before)) add(node, 'modified', 'head');
  }
  for (const [id, node] of before) if (!after.has(id)) add(node, 'removed', 'baseline');
  return changes;
}

function annotatePaths(files, graph, baseline, lines) {
  const before = indexNodes(baseline);
  const after = indexNodes(graph);
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const priorById = new Map((baseline?.nodes ?? []).map(node => [node.id, node]));
  const impacted = new Set();
  for (const change of files) {
    const previousNodes = before.get(change.file) ?? [];
    const currentNodes = after.get(change.file) ?? [];
    change.symbols = baseline ? compareSymbols(previousNodes, currentNodes, lines.get(change.file)) : [];
    change.nodes = currentNodes.filter(node => node.kind === 'file' || node.kind === 'component').map(node => node.id);
    for (const symbol of change.symbols) if (symbol.side === 'head') change.nodes.push(symbol.id);
    if (change.status === 'D') {
      const priorFile = previousNodes.find(node => node.kind === 'file');
      let owner = priorFile?.parent;
      while (owner && !byId.has(owner)) owner = priorById.get(owner)?.parent;
      if (owner) change.nodes.push(owner);
    }
    for (const id of change.nodes) {
      for (let current = id; current && !impacted.has(current); current = byId.get(current)?.parent) impacted.add(current);
    }
  }
  return [...impacted];
}

function graphIsPartial(graph) {
  return graph.coverage.truncated || graph.coverage.incomplete || graph.coverage.filesSkipped > 0;
}

async function historyFrame(directory, head, base, mode, pythonOptions) {
  const root = await fs.realpath(directory);
  const [top, commit] = await Promise.all([
    localGit(root, ['rev-parse', '--show-toplevel']).then(line => line.replace(/\r?\n$/, '')),
    resolveCommit(root, head).then(sha => readCommits(root, sha, 1)).then(commits => commits[0])
  ]);
  const prefix = path.relative(top, root).split(path.sep).join('/');
  if (prefix && !localPath(prefix)) throw new Error('Invalid Git workspace path.');
  const explicitParent = mode === 'parent';
  if (explicitParent && !commit.parents.includes(base)) throw new Error('Select a parent of this Git commit.');
  const aggregate = base !== undefined && !explicitParent;
  const prior = aggregate ? await resolveCommit(root, base) : explicitParent ? base : commit.parents[0] ?? null;
  const parentIndex = !aggregate && prior ? commit.parents.indexOf(prior) + 1 : null;
  const baseExists = prior === null || aggregate || await resolveCommit(root, prior).then(() => true, () => false);
  const comparison = !baseExists ? 'unavailable' : aggregate ? 'branch' :
    parentIndex === 1 ? 'first-parent' : parentIndex ? 'merge-parent' : 'root';
  const historical = sha => historicalGraph(root, sha, GIT_OPTIONS, pythonOptions);
  const currentGraph = historical(commit.sha);
  const [graph, previous, files, tree] = await Promise.all([
    currentGraph,
    !baseExists ? undefined : prior === commit.sha ? currentGraph :
      prior ? historical(prior).catch(() => undefined) : { nodes: [], edges: [], coverage: {} },
    baseExists ? changedFiles(top, prefix, commit.sha, prior) : [],
    localGit(top, ['ls-tree', '-rz', '--name-only', '--full-tree', commit.sha, '--', ...(prefix ? [prefix] : [])])
  ]);
  graph.project = path.basename(root);
  graph.origin = 'Local static analysis of a Git commit';
  graph.revision = commit.sha;
  graph.warnings = graph.warnings.filter(warning => !warning.startsWith('Git inventory unavailable.'));
  graph.changes = { base: prior ? prior.slice(0, 12) : 'Empty tree', commit: baseExists ? prior ?? undefined : undefined, files };
  if (!baseExists) graph.warnings.push('Architecture comparison is unavailable because the parent commit is missing from this clone.');
  else if (!previous) graph.warnings.push('Architecture comparison is limited to changed paths because the base tree could not be analyzed.');
  else if (graphIsPartial(graph) || graphIsPartial(previous)) {
    graph.warnings.push('Architecture comparison is limited to changed paths because committed source analysis was incomplete.');
  } else graph.baseline = previous === graph ? { nodes: graph.nodes, edges: graph.edges, coverage: graph.coverage } : previous;
  const mapped = new Set(graph.nodes.filter(node => node.kind === 'file' && node.file).map(node => node.file)).size;
  const inventory = tree.split('\0').filter(file => scopedPath(file, prefix)).length;
  graph.reviewCoverage = { mapped, inventory };
  let lines = new Map();
  if (graph.baseline) {
    const changedSource = new Set(files.filter(change => ['M', 'T'].includes(change.status)).map(change => change.file));
    const mappedSource = [...new Set([...graph.nodes, ...graph.baseline.nodes]
      .filter(node => node.endLine && changedSource.has(node.file)).map(node => node.file))];
    try {
      lines = await changedLines(top, prefix, commit.sha, prior, mappedSource);
      if (mappedSource.some(file => !lines.has(file))) {
        graph.warnings.push('Some changed paths have no line-level patch. Symbol changes for those paths reflect differences in declarations.');
      }
    } catch {
      graph.warnings.push('Changed source lines are unavailable. Symbol changes reflect differences in declarations.');
    }
  }
  const impactedNodeIds = annotatePaths(files, graph, graph.baseline, lines);
  graph.history = { head: commit.sha, base: prior, subject: commit.subject, date: commit.date,
    parents: commit.parents, comparison, ...(parentIndex ? { parentIndex } : {}), impactedNodeIds };
  graph.review = buildReview(graph);
  for (const dependency of graph.review.dependencyChanges) {
    if (dependency.evidenceSide === 'working tree') dependency.evidenceSide = 'commit';
  }
  return graph;
}

module.exports = { GIT_OPTIONS, localGit, changedLines, historyRefs, historyCommits, historyFrame };
