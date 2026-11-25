'use strict';

const { posix } = require('node:path');
const { analysesSource, inConfigDirectory, testFile } = require('./system-facts.cjs');

const FILE_LIMIT = 500;
const KINDS = ['code', 'tests', 'docs', 'config'];
const BOX_STATUSES = ['added', 'removed', 'moved', 'changed', 'affected', 'unchanged'];
const FLOW_STATUSES = ['added', 'removed', 'relabelled'];
const isRuntime = node => node.id.startsWith('box:@runtime/');
const docFile = /\.(?:md|mdx|rst|adoc)$|(?:^|\/)docs\//i;
const manifest = /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pyproject\.toml|pipfile|requirements(?:[.-][^.]+)?\.txt|setup\.(?:py|cfg)|cargo\.toml|go\.(?:mod|sum)|gemfile|composer\.json|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?)$/i;
const configuration = /^(?:\.|tsconfig|dockerfile(?:[.-]|$)|jenkinsfile$)|^(?:(?:docker-)?compose(?:[.-].*)?|azure-pipelines)\.ya?ml$|\.config\.|\.lockb?$|(?:^|[-.])lock\.[^.]+$/i;

function changedFilesFromNameStatus(zOutput) {
  const fields = zOutput.toString().split('\0');
  const changes = [];
  for (let index = 0; index + 1 < fields.length;) {
    const kind = fields[index++][0];
    const firstPath = fields[index++];
    if (kind === 'R' || kind === 'C') {
      const path = fields[index++];
      if (firstPath && path) changes.push(kind === 'R' ? { path, status: 'R', from: firstPath } : { path, status: 'A' });
    } else if (firstPath && ['A', 'M', 'D', 'T'].includes(kind)) {
      changes.push({ path: firstPath, status: kind === 'T' ? 'M' : kind });
    }
  }
  return changes;
}

function isConfigFile(file) {
  const name = file.slice(file.lastIndexOf('/') + 1);
  return inConfigDirectory(file) || manifest.test(name) || configuration.test(name);
}

function fileKind(file) {
  if (testFile.test(file)) return 'tests';
  if (docFile.test(file)) return 'docs';
  return isConfigFile(file) ? 'config' : 'code';
}

function notAnalysed(file) {
  return !analysesSource(file) && !docFile.test(file) && !isConfigFile(file);
}

function pathOnSide(file, side) {
  if (side === 'head') return file.status === 'D' ? undefined : file.path;
  if (file.status === 'R') return file.from;
  if (file.status === 'D' || file.status === 'M') return file.path;
}

function pathsBySide(files) {
  return {
    base: new Set(files.map(file => pathOnSide(file, 'base')).filter(Boolean)),
    head: new Set(files.map(file => pathOnSide(file, 'head')).filter(Boolean))
  };
}

function indexModel(model, paths) {
  const nodes = new Map();
  const parents = new Map();
  const owners = new Map();
  for (const node of model.nodes) {
    nodes.set(node.id, node);
    for (const child of node.children) parents.set(child, node.id);
    for (const path of node.code) {
      if (paths.has(path) && (!owners.has(path) || owners.get(path).level < node.level)) owners.set(path, node);
    }
  }
  return { nodes, parents, owners };
}

function ancestry(id, index) {
  const ids = [];
  for (; id !== undefined; id = index.parents.get(id)) ids.push(id);
  return ids;
}

function recordFiles(files, side, index) {
  const byBox = new Map();
  for (const file of files) {
    if (side === 'base' && file.status === 'M') continue;
    const path = pathOnSide(file, side);
    for (const id of ancestry(index.owners.get(path)?.id, index)) {
      if (!byBox.has(id)) byBox.set(id, new Set());
      byBox.get(id).add(file);
    }
  }
  return byBox;
}

function matchMoves(base, head, renames) {
  const moves = new Map();
  if (!renames.size) return moves;
  const signature = files => JSON.stringify([...files].sort());
  const candidates = new Map();
  for (const node of head.nodes.values()) {
    if (isRuntime(node) || base.nodes.has(node.id) || !node.code.length) continue;
    const key = signature(node.code);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(node);
  }

  for (const node of base.nodes.values()) {
    if (isRuntime(node) || head.nodes.has(node.id) || !node.code.length || !node.code.every(path => renames.has(path))) continue;
    const matches = candidates.get(signature(node.code.map(path => renames.get(path))));
    if (!matches?.length) continue;
    const index = matches.findIndex(candidate => candidate.kind === node.kind);
    const [match] = matches.splice(Math.max(index, 0), 1);
    moves.set(node.id, match.id);
  }
  return moves;
}

function factIndex(facts) {
  const byFile = new Map();
  for (const fact of facts) {
    if (!byFile.has(fact.file)) byFile.set(fact.file, []);
    byFile.get(fact.file).push(fact);
  }
  return byFile;
}

function diffLists(base, head, baseKey, headKey = baseKey) {
  function added(before, after, beforeKey, afterKey) {
    const counts = new Map();
    for (const item of before) {
      const key = beforeKey(item);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return after.filter(item => {
      const key = afterKey(item);
      const count = counts.get(key);
      if (!count) return true;
      counts.set(key, count - 1);
      return false;
    });
  }
  return { added: added(base, head, baseKey, headKey), removed: added(head, base, headKey, baseKey) };
}

function diffFacts(base, head, renames) {
  if (!base.facts?.runtime || !head.facts?.runtime) return { added: new Map(), removed: new Map() };
  // Compare the facts before assigning them to boxes, since membership can change without a new fact.
  const key = (fact, file = fact.file) =>
    JSON.stringify([file, fact.kind, fact.target, fact.detail, fact.kind === 'compose' ? fact.unit : null]);
  const { added, removed } = diffLists(base.facts.runtime, head.facts.runtime,
    fact => key(fact, renames.get(fact.file)), fact => key(fact));
  return { added: factIndex(added), removed: factIndex(removed) };
}

function buildBoxes(base, head, files, moves, facts, { addedPaths, removedPaths, regrouped, uncappedFiles }) {
  const oldFiles = recordFiles(files, 'base', base);
  const newFiles = recordFiles(files, 'head', head);
  const sources = new Map([...moves].map(([from, to]) => [to, from]));
  const factsFor = (node, facts) => node?.code.flatMap(file => facts.get(file) ?? []) ?? [];
  function box(before, after, status, isRegrouped = false) {
    const node = after ?? before;
    const files = [...new Set([...(oldFiles.get(before?.id) ?? []), ...(newFiles.get(after?.id) ?? [])])]
      .sort(byPath);
    const fileCounts = Object.fromEntries(KINDS.map(kind => [kind, 0]));
    for (const { path } of files) fileCounts[fileKind(path)]++;
    const kinds = KINDS.filter(kind => fileCounts[kind]);
    const runtimeEvidence = node.runtimeEvidence ?? node.code;
    const runtimeTestsOnly = isRuntime(node) && ['added', 'removed'].includes(status) &&
      runtimeEvidence.length > 0 && runtimeEvidence.every(file => testFile.test(file));
    const testsOnly = runtimeTestsOnly || kinds.length === 1 && kinds[0] === 'tests';
    const capped = files.length > FILE_LIMIT;
    if (capped) uncappedFiles.set(node.id, files);
    return {
      id: node.id, level: node.level, status,
      ...(status === 'moved' ? { from: before.id } : {}),
      ...(isRegrouped ? { regrouped: true } : {}),
      files: files.slice(0, FILE_LIMIT), kinds, ...(testsOnly ? { testsOnly: true } : {}),
      ...(capped ? { fileCounts, unanalysedOnly: files.every(file => notAnalysed(file.path)) } : {}),
      behaviours: diffLists(before?.behaviours ?? [], after?.behaviours ?? [], JSON.stringify),
      facts: { added: factsFor(after, facts.added), removed: factsFor(before, facts.removed) }
    };
  }

  const boxes = [];
  for (const after of head.nodes.values()) {
    const from = sources.get(after.id);
    if (from) {
      // A moved folder represents its matching descendants. Their IDs still remap flow endpoints.
      const newParents = new Set(ancestry(head.parents.get(after.id), head));
      if (ancestry(base.parents.get(from), base).some(id => newParents.has(moves.get(id)))) continue;
      boxes.push(box(base.nodes.get(from), after, 'moved'));
    } else {
      const before = base.nodes.get(after.id);
      if (before) {
        const status = oldFiles.has(after.id) || newFiles.has(after.id) ? 'changed' : 'unchanged';
        boxes.push(box(before, after, status));
      } else {
        const added = isRuntime(after) || after.code.length > 0 && after.code.every(path => addedPaths.has(path));
        if (added) boxes.push(box(undefined, after, 'added'));
        else if (newFiles.has(after.id)) boxes.push(box(undefined, after, 'changed', true));
        else {
          // A new grouping of untouched files is not a change of the branch.
          regrouped.boxes++;
          boxes.push(box(undefined, after, 'unchanged'));
        }
      }
    }
  }
  for (const before of base.nodes.values()) {
    if (head.nodes.has(before.id) || moves.has(before.id)) continue;
    if (isRuntime(before) || before.code.length > 0 && before.code.every(path => removedPaths.has(path))) {
      boxes.push(box(before, undefined, 'removed'));
    }
    else regrouped.boxes++;
  }
  return boxes;
}

const edgeKey = edge => JSON.stringify([edge.from, edge.to, edge.kind]);
const testOnlyEdge = edge => !!edge?.evidence?.length && edge.evidence.every(site => testFile.test(site.file));
const edgeEvidence = edge => (edge?.evidence ?? []).filter(site => !testFile.test(site.file) && !notAnalysed(site.file));
const flowFactKinds = new Map([
  ['http', ['route']], ['db', ['driver', 'db']], ['llm', ['llm']], ['queue', ['queue']], ['deployment', ['compose']]
]);

const inRanges = (ranges, line) => Number.isSafeInteger(line) && ranges.some(([first, last]) => line >= first && line <= last);

// A site supports a flow change only when its own line changed. Whole-file changes (added, deleted, renamed) count
// as changed; modified files without line ranges fall back to the file.
function siteChanged(site, side, paths, changedLines) {
  if (!paths[side].has(site.file)) return false;
  const ranges = changedLines?.get(site.file);
  return !ranges ? true : inRanges(side === 'head' ? ranges.after : ranges.before, site.line);
}

function diffFlows(base, head, moves, paths, summary, changedLines, boxes) {
  const baseEdges = base.map(edge => ({ ...edge, from: moves.get(edge.from) ?? edge.from, to: moves.get(edge.to) ?? edge.to }));
  const before = new Map(baseEdges.map(edge => [edgeKey(edge), edge]));
  const after = new Map(head.map(edge => [edgeKey(edge), edge]));
  const facts = new Map(boxes.map(box => [box.id, box.facts]));
  const changes = [];
  function addFlow(edge, status, previous, next) {
    const { from, to, kind, label } = edge;
    const evidence = { base: edgeEvidence(previous), head: edgeEvidence(next) };
    const hasEvidence = (!previous || evidence.base.length) && (!next || evidence.head.length);
    const changedSite = hasEvidence && (evidence.base.some(site => siteChanged(site, 'base', paths, changedLines)) ||
      evidence.head.some(site => siteChanged(site, 'head', paths, changedLines)));
    if (!changedSite) {
      const kinds = flowFactKinds.get(kind) ?? [];
      const matching = change => [from, to].flatMap(id => facts.get(id)?.[change] ?? [])
        .filter(fact => kinds.includes(fact.kind) && !testFile.test(fact.file));
      const removed = matching('removed');
      const added = matching('added');
      if (!removed.length && !added.length) {
        if (hasEvidence) summary.regrouped.flows++;
        return;
      }
      for (const [sites, matches] of [[evidence.base, removed], [evidence.head, added]]) {
        const known = new Set(sites.map(site => JSON.stringify([site.file, site.line])));
        for (const { file, line } of matches) {
          const key = JSON.stringify([file, line]);
          if (known.has(key)) continue;
          sites.push({ file, line });
          known.add(key);
        }
      }
    }
    changes.push({ from, to, kind, label, status, evidence });
  }
  for (const [key, next] of after) {
    const previous = before.get(key);
    if (testOnlyEdge(next)) {
      if (!previous || (testOnlyEdge(previous) && previous.label !== next.label)) summary.testOnlyFlows++;
    } else if (!previous || testOnlyEdge(previous)) {
      addFlow(next, 'added', undefined, next);
    } else if (previous.label !== next.label) {
      addFlow(next, 'relabelled', previous, next);
    }
  }
  for (const [key, previous] of before) {
    const next = after.get(key);
    if (testOnlyEdge(previous)) {
      if (!next) summary.testOnlyFlows++;
    } else if (!next || testOnlyEdge(next)) {
      addFlow(previous, 'removed', previous, undefined);
    }
  }
  return changes;
}

function markAffected(boxes, edges, moves, head) {
  const byId = new Map(boxes.map(box => [box.id, box]));
  const canAffect = kind => kind !== 'tests' && kind !== 'docs';
  const targets = new Set(boxes.filter(box => !box.testsOnly && ['changed', 'added', 'moved'].includes(box.status) &&
    box.kinds.some(canAffect)).map(box => box.id));
  // Descendant moves are collapsed in the box list but still have head edges.
  for (const id of moves.values()) {
    if (!byId.has(id) && head.nodes.get(id).code.some(path => canAffect(fileKind(path)))) targets.add(id);
  }
  for (const edge of edges) {
    const source = byId.get(edge.from);
    if (!source || !['unchanged', 'affected'].includes(source.status) || !targets.has(edge.to)) continue;
    const evidence = edgeEvidence(edge);
    if (!evidence.length) continue;
    source.status = 'affected';
    (source.via ??= []).push({ ...edge, evidence });
  }
}

function initialLayer({ boxes, flows }, head, base, paths, hasUnownedFiles = false) {
  const structural = new Set(['added', 'removed', 'moved']);
  if (boxes.some(box => structural.has(box.status) && (box.level === 0 || base.nodes.get(box.from)?.level === 0))) return null;
  function atLevelZero(flow, index, fallback) {
    return [flow.from, flow.to].every(id => (index.nodes.get(id) ?? fallback.nodes.get(id))?.level === 0);
  }
  if (flows.some(flow => (flow.status !== 'added' && atLevelZero(flow, base, head)) ||
      (flow.status !== 'removed' && atLevelZero(flow, head, base)))) return null;

  const lineages = hasUnownedFiles ? [[]] : [];
  for (const [index, files] of [[head, paths.head], [base, paths.base]]) {
    for (const file of files) {
      const owner = index.owners.get(file);
      // File cards and childless boxes are displayed by their parent.
      lineages.push(ancestry(owner?.children.length ? owner.id : index.parents.get(owner?.id), index));
    }
  }
  if (!lineages.length) return null;
  const first = lineages[0];
  const common = new Set(first);
  for (const lineage of lineages.slice(1)) {
    for (const id of common) if (!lineage.includes(id)) common.delete(id);
  }
  const ancestor = first.find(id => common.has(id) && head.nodes.get(id)?.children.length);
  if (ancestor) return ancestor;
  const roots = boxes.filter(box => box.level === 0 && box.status === 'changed');
  return roots.length === 1 ? roots[0].id : null;
}

function openAt(diff, head, base) {
  if (diff.summary && Object.hasOwn(diff.summary, 'openAt')) return diff.summary.openAt;
  const files = new Map(diff.boxes.flatMap(box => box.files.map(file => [file.path, file])));
  const paths = pathsBySide([...files.values()]);
  const hasUnownedFiles = files.size < Math.min(diff.summary?.counts?.files ?? files.size, FILE_LIMIT);
  return initialLayer(diff, indexModel(head, paths.head), indexModel(base, paths.base), paths, hasUnownedFiles);
}

const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function countStatuses(items, statuses) {
  const counts = Object.fromEntries(statuses.map(status => [status, 0]));
  for (const { status } of items) counts[status]++;
  return counts;
}

function commonFolder(folder, other) {
  while (folder !== '.' && folder !== other && !other.startsWith(folder + '/')) folder = posix.dirname(folder);
  return folder;
}

function groupUnmapped(files) {
  const groups = new Map();
  for (const file of files) {
    const folder = posix.dirname(file.path);
    let group = { path: folder };
    let key = JSON.stringify([folder]);
    if (file.from) {
      const source = posix.dirname(file.from);
      const from = source.split('/');
      const to = folder.split('/');
      // Shared trailing directories belong to the same rename of their parent folders.
      while (source !== folder && from.length > 1 && to.length > 1 && from.at(-1) === to.at(-1)) {
        from.pop();
        to.pop();
      }
      key = JSON.stringify([from.join('/'), to.join('/')]);
      const existing = groups.get(key);
      group = { from: existing ? commonFolder(existing.from, source) : source,
        to: existing ? commonFolder(existing.to, folder) : folder };
    }
    groups.set(key, { ...group, files: (groups.get(key)?.files ?? 0) + 1 });
  }
  return [...groups.values()];
}

function diffModels(baseModel, headModel, changedFiles, { lineStats, changedLines } = {}) {
  const sorted = [...changedFiles].sort(byPath);
  const files = sorted.map(file => {
    const stats = lineStats instanceof Map ? lineStats.get(file.path) :
      lineStats && Object.hasOwn(lineStats, file.path) ? lineStats[file.path] : undefined;
    return stats ? { ...file, add: stats.add, del: stats.del } : { ...file };
  });
  const paths = pathsBySide(sorted);
  const base = indexModel(baseModel, paths.base);
  const head = indexModel(headModel, paths.head);
  const renames = new Map(sorted.filter(file => file.status === 'R').map(file => [file.from, file.path]));
  const addedPaths = new Set([...renames.values(), ...sorted.filter(file => file.status === 'A').map(file => file.path)]);
  const removedPaths = new Set([...renames.keys(), ...sorted.filter(file => file.status === 'D').map(file => file.path)]);
  const unmapped = sorted.filter(file => !base.owners.has(pathOnSide(file, 'base')) && !head.owners.has(pathOnSide(file, 'head')))
    .map(({ path, status, from }) => ({ path, status, ...(from ? { from } : {}) }));
  const summary = { regrouped: { boxes: 0, flows: 0 }, testOnlyFlows: 0 };
  const moves = matchMoves(base, head, renames);
  const uncappedFiles = new Map();
  const boxes = buildBoxes(base, head, files, moves, diffFacts(baseModel, headModel, renames),
    { addedPaths, removedPaths, regrouped: summary.regrouped, uncappedFiles });
  // Line ranges apply to files modified in place; renamed paths differ between the sides.
  const modified = new Set(sorted.filter(file => file.status === 'M').map(file => file.path));
  const lineRanges = changedLines instanceof Map ?
    new Map([...changedLines].filter(([file]) => modified.has(file))) : undefined;
  const flows = diffFlows(baseModel.edges, headModel.edges, moves, paths, summary, lineRanges, boxes);
  markAffected(boxes, headModel.edges, moves, head);
  const layerPaths = { ...paths, base: removedPaths };
  const result = { boxes, flows, summary: {
    ...summary,
    openAt: unmapped.length === sorted.length ? null : initialLayer({ boxes, flows }, head, base, layerPaths),
    counts: { files: changedFiles.length, boxes: countStatuses(boxes, BOX_STATUSES), flows: countStatuses(flows, FLOW_STATUSES) },
    unmapped: unmapped.slice(0, FILE_LIMIT), unmappedCount: unmapped.length,
    unmappedGroups: groupUnmapped(unmapped).slice(0, FILE_LIMIT),
    notAnalysed: files.filter(file => notAnalysed(file.path)).slice(0, FILE_LIMIT).map(file => file.path),
    truncated: changedFiles.length > FILE_LIMIT
  } };
  // Commit attribution uses all changed paths. Only the bounded details are serialized.
  return Object.defineProperty(result, 'uncappedFiles', { value: uncappedFiles });
}

function claimStrength(item) {
  if (item.evidence) {
    const [mark, text] = {
      added: ['solid-green', 'New flow'], removed: ['solid-red', 'Flow removed'], relabelled: ['solid-amber', 'Flow relabelled']
    }[item.status];
    return { mark, text, basis: 'Edge in the deterministic model' };
  }
  if (item.status === 'affected') {
    const count = item.via.length;
    return { mark: 'dashed', text: `Depends on changed code (${count} edge${count === 1 ? '' : 's'})`,
      basis: 'Evidenced head edge into a changed box' };
  }
  if (item.status === 'changed') {
    if (item.testsOnly && !item.regrouped) return { mark: 'filled-amber', text: 'tests only', basis: 'Git diff' };
    const unanalysedOnly = item.unanalysedOnly ?? (item.files.length > 0 && item.files.every(file => notAnalysed(file.path)));
    if (!item.regrouped && unanalysedOnly) {
      return { mark: 'hatched', text: 'Changed, not analysed', basis: 'File without an analyser' };
    }
    const counts = item.kinds.map(kind => item.fileCounts?.[kind] ?? item.files.filter(file => fileKind(file.path) === kind).length);
    const kinds = item.kinds.map((kind, index) => {
      const count = counts[index];
      return `${count} ${kind === 'tests' && count === 1 ? 'test' : kind}`;
    });
    const count = counts.reduce((sum, count) => sum + count, 0);
    const detail = kinds.length ? ` (${kinds.join(', ')})` : '';
    const regrouping = item.regrouped ? ' · regrouped' : '';
    return { mark: 'filled-amber', text: `Changed: ${count} file${count === 1 ? '' : 's'}${detail}${regrouping}`, basis: 'Git diff' };
  }
  const [mark, text, basis] = {
    added: ['green', 'Added', 'New files in Git diff'],
    removed: ['red', 'Removed', 'Removed files in Git diff'],
    moved: ['moved', 'Moved', 'Git rename pairs'],
    unchanged: ['none', 'Unchanged', 'Git diff']
  }[item.status];
  const runtimeChange = item.id && isRuntime(item) && ['added', 'removed'].includes(item.status);
  return { mark, text: item.testsOnly ? 'tests only' : text, basis: runtimeChange ? 'Runtime box in the deterministic model' : basis };
}

module.exports = { FILE_LIMIT, changedFilesFromNameStatus, diffModels, openAt, claimStrength, indexModel, ancestry, pathOnSide, testOnlyEdge };
