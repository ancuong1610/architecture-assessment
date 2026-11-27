'use strict';

const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
const modulePrefix = file => file.replace(/\.[^/.]+$/, '').replaceAll('/', '.') + '.';
function methodKey(method, side, git) {
  const file = git.fileKey(method.file, side);
  let name = method.qualifiedName;
  if (file !== method.file) {
    const prefix = modulePrefix(method.file);
    if (name.startsWith(prefix)) name = modulePrefix(file) + name.slice(prefix.length);
  }
  return JSON.stringify([file, name]);
}
const pair = (from, to) => JSON.stringify([from, to]);
const hasLine = ({ file, line }) => !!file && Number.isSafeInteger(line) && line > 0;

function membership(analysis, side, git) {
  return new Map([...analysis.components].map(([id, component]) => [id, {
    component, files: new Set(component.files.map(file => git.fileKey(file, side))),
    methods: new Map(component.methods.map(id => analysis.methods.get(id))
      .map(method => [methodKey(method, side, git), method]))
  }]));
}

function overlap(first, second) {
  const [small, large] = first.size <= second.size ? [first, second] : [second, first];
  if (!large.size || small.size * 2 < large.size) return 0;
  let shared = 0;
  for (const key of small.keys()) if (large.has(key)) shared++;
  return shared / (first.size + second.size - shared);
}

// A pure partition forms new boxes even if one part meets the ordinary overlap threshold.
function partitioned(source, targets, sharedMethods) {
  const retained = entry => [...entry.methods.keys()].filter(key => sharedMethods.has(key));
  const ownerByMethod = new Map();
  const retainedByTarget = new Map();
  for (const target of targets) {
    const methods = retained(target);
    retainedByTarget.set(target, methods);
    for (const key of methods) ownerByMethod.set(key, target);
  }
  return new Set(source.filter(entry => {
    const parts = new Set(retained(entry).map(key => ownerByMethod.get(key)));
    if (parts.has(undefined) || parts.size < 2) return false;
    return [...parts].every(part => retainedByTarget.get(part).every(key => entry.methods.has(key)));
  }).map(({ component }) => component.id));
}

function matchComponents(before, after, baseRoots, headRoots, sharedMethods) {
  const baseToHead = new Map();
  const headToBase = new Map();
  const scopes = [[baseRoots, headRoots]];
  for (const [oldIds, newIds] of scopes) {
    const oldSiblings = oldIds.map(id => before.get(id));
    const newSiblings = newIds.map(id => after.get(id));
    const split = partitioned(oldSiblings, newSiblings, sharedMethods);
    const merged = partitioned(newSiblings, oldSiblings, sharedMethods);
    const byFile = new Map();
    for (const { component: { id }, files } of oldSiblings) {
      if (split.has(id)) continue;
      for (const file of files) {
        if (!byFile.has(file)) byFile.set(file, []);
        byFile.get(file).push(id);
      }
    }
    const candidates = [];
    const siblingIds = new Set(oldIds);
    for (const next of newSiblings) {
      const head = next.component.id;
      if (merged.has(head)) continue;
      const baseIds = new Set();
      for (const file of next.files) for (const id of byFile.get(file) ?? []) baseIds.add(id);
      if (!next.files.size && siblingIds.has(head) && !before.get(head).files.size) {
        candidates.push({ head, base: head, score: 1 });
      }
      for (const base of baseIds) {
        const prev = before.get(base);
        const withMethods = prev.methods.size && next.methods.size;
        const score = withMethods ? overlap(prev.methods, next.methods) : overlap(prev.files, next.files);
        if (score >= 0.5) candidates.push({ head, base, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score || byId(a.head, b.head) || byId(a.base, b.base));
    for (const { head, base } of candidates) {
      if (baseToHead.has(base) || headToBase.has(head)) continue;
      baseToHead.set(base, head);
      headToBase.set(head, base);
      scopes.push([before.get(base).component.children, after.get(head).component.children]);
    }
  }
  return { baseToHead, headToBase };
}

function changedLine(start, end, ranges) {
  const range = ranges?.find(([first, last]) => first <= end && last >= start);
  return range && Math.max(range[0], start);
}

function gitEvidence(changedLines, files = changedLines?.changedFiles) {
  const knownLines = changedLines !== undefined;
  changedLines ??= new Map();
  const changes = new Map((files ?? []).map(file => [file.path, file]));
  const renames = new Map((files ?? []).filter(file => file.status === 'R').map(file => [file.from, file.path]));
  const originals = new Map([...renames].map(([from, to]) => [to, from]));
  const fileKey = (file, side) => side === 'base' ? renames.get(file) ?? file : file;
  const ranges = (file, side) => changedLines.get(fileKey(file, side))?.[side === 'base' ? 'before' : 'after'];
  const pathChanged = (file, side) => changes.get(fileKey(file, side))?.status === (side === 'base' ? 'D' : 'A');

  function siteChange(site, side) {
    if (!hasLine(site)) return undefined;
    return pathChanged(site.file, side) ? site.line :
      changedLine(site.line, site.endLine ?? site.line, ranges(site.file, side));
  }

  // Unaffected lines have the same ordinal in the common text after each side's
  // changed ranges are removed. Git's zero-length hunk sides need no synthetic lines.
  function lineKey(file, line, side) {
    if (!Number.isSafeInteger(line)) return line;
    if (pathChanged(file, side)) return [side, line];
    let changed = 0;
    for (const [first, last] of ranges(file, side) ?? []) {
      if (line < first) break;
      if (line <= last) return ['edit', first - changed, line - first];
      changed += last - first + 1;
    }
    return line - changed;
  }

  return { fileKey, originals, changes, knownFiles: files !== undefined, knownLines, ranges, pathChanged, siteChange, lineKey };
}

function methodLocation(method, side, kind, detail, line = method.start) {
  return { kind, name: method.qualifiedName, file: method.file, line, side, ...(detail && { detail }) };
}

function sourceFacts(before, after, base, head, git) {
  const membership = { movedIn: [], movedOut: [], indexedIn: [], indexedOut: [] };
  const reasons = [];
  const unknown = [];
  for (const key of new Set([...after.keys(), ...before.keys()])) {
    const previous = base.methods.get(key);
    const current = head.methods.get(key);
    const baseMember = before.has(key);
    const headMember = after.has(key);
    if (baseMember !== headMember) {
      const moved = !!previous && !!current;
      const side = headMember ? 'head' : 'base';
      const kind = moved ? (headMember ? 'moved-in' : 'moved-out') : (headMember ? 'indexed-in' : 'indexed-out');
      const slot = moved ? (headMember ? 'movedIn' : 'movedOut') : (headMember ? 'indexedIn' : 'indexedOut');
      const detail = moved ? (headMember ? 'Moved into the component' : 'Moved out of the component') : undefined;
      membership[slot].push(methodLocation(headMember ? current : previous, side, kind, detail));
    }
    const baseFile = previous?.file ?? git.originals.get(current.file) ?? current.file;
    const headFile = current?.file ?? git.fileKey(baseFile, 'base');
    const baseHash = base.files.get(baseFile)?.contentHash;
    const headHash = head.files.get(headFile)?.contentHash;
    const sameFile = typeof baseHash === 'string' && !!baseHash && baseHash === headHash;
    const oldRange = previous && git.ranges(previous.file, 'base');
    const newRange = current && git.ranges(current.file, 'head');
    const oldLine = previous && changedLine(previous.start, previous.end, oldRange);
    const newLine = current && changedLine(current.start, current.end, newRange);

    if (previous && current) {
      const sameGitContent = oldRange && newRange || git.knownFiles && !git.changes.has(headFile);
      if (newLine !== undefined) {
        reasons.push(methodLocation(current, 'head', 'changed', 'Changed Git lines overlap the method', newLine));
      } else if (oldLine !== undefined) {
        reasons.push(methodLocation(previous, 'base', 'changed', 'Removed Git lines overlap the method', oldLine));
      } else if (!sameGitContent && previous.hash && current.hash && previous.hash !== current.hash) {
        reasons.push(methodLocation(current, 'head', 'changed', 'Method content changed'));
      } else if (!sameGitContent && !sameFile && (!previous.hash || !current.hash)) {
        unknown.push(methodLocation(headMember ? current : previous, headMember ? 'head' : 'base',
          'content-unknown', 'No comparable method hash or Git evidence'));
      }
      continue;
    }

    const side = current ? 'head' : 'base';
    const method = current ?? previous;
    const ranges = current ? newRange : oldRange;
    const spanChanged = ranges?.some(([first, last]) => first <= method.start && last >= method.end);
    if (!sameFile && (git.pathChanged(method.file, side) || spanChanged)) {
      reasons.push(methodLocation(method, side, current ? 'added' : 'removed'));
    } else {
      unknown.push(methodLocation(method, side, 'content-unknown',
        'Method appears in only one analysis; source addition or removal is unverified'));
    }
  }
  const source = { status: reasons.length ? 'modified' : unknown.length ? 'content-unknown' : 'unchanged',
    reasons, unknownCount: unknown.length };
  return { membership, source, unknown };
}

function descendantStatus(children) {
  if (children.some(status => ['modified', 'added', 'deleted'].includes(status))) return 'modified';
  if (children.includes('regrouped')) return 'regrouped';
  return children.includes('content-unknown') ? 'content-unknown' : 'unchanged';
}

function rollupStatus(status, descendants, formation) {
  if (formation || ['added', 'deleted'].includes(status)) return status;
  if (descendants === 'modified' || status === 'unchanged') return descendants;
  return status;
}

function callRows(edges) {
  return edges.flatMap(({ from, to, sites }) => sites.length ? sites.map(site => ({ ...site, from, to })) : [{ from, to }]);
}

function evidenceChange(before, after, { key, supportingLine, name, allBefore, allAfter }, basePresent, headPresent) {
  function index(rows, side, totals) {
    const byIdentity = new Map();
    for (const row of rows) {
      const id = key(row, side);
      if (!byIdentity.has(id)) byIdentity.set(id, []);
      const group = byIdentity.get(id);
      // Several relation declarations may refer to the same underlying sites.
      if (!(totals instanceof Map) || group.length < (totals.get(id) ?? 1)) group.push(row);
    }
    return byIdentity;
  }
  const base = index(before, 'base', allBefore);
  const head = index(after, 'head', allAfter);
  const reasons = [];
  const regrouped = [];
  const unknownSites = [];
  let unsupported = false;
  for (const [from, to, other, side, kind] of [
    [head, base, allBefore, 'head', 'added'], [base, head, allAfter, 'base', 'removed']
  ]) {
    for (const [id, rows] of from) {
      const matched = to.get(id)?.length ?? 0;
      const counted = other instanceof Map;
      if (counted ? matched >= rows.length : matched) continue;
      const movedCount = counted ? Math.max(0, (other.get(id) ?? 0) - matched) : Number(other?.has(id));
      let witnessed = false;
      for (let i = matched; i < rows.length; i++) {
        const row = rows[i];
        if (!hasLine(row)) continue;
        const moved = i - matched < movedCount;
        const line = moved ? row.line : supportingLine(row, side);
        if (line === undefined) {
          if (counted) unknownSites.push({ kind: 'content-unknown', side, name: name(row), file: row.file, line: row.line,
            detail: 'The call site has no supporting Git change' });
          continue;
        }
        const reason = { kind, side, name: name(row), file: row.file, line };
        if (moved) regrouped.push({ ...reason, kind: 'projection', detail: 'Evidence projects to a different box' });
        else reasons.push(reason);
        witnessed = true;
        if (!counted) break;
      }
      unsupported ||= !witnessed;
    }
  }
  if (reasons.length) {
    return { status: !basePresent ? 'added' : !headPresent ? 'deleted' : 'modified',
      reasons: [...reasons, ...regrouped, ...unknownSites] };
  }
  if (unknownSites.length) return { status: 'content-unknown', reasons: [...unknownSites, ...regrouped] };
  if (regrouped.length) return { status: 'regrouped', reasons: regrouped };
  if (unsupported || basePresent !== headPresent) {
    return { status: 'content-unknown', reasons: [{ kind: 'content-unknown', detail: 'The evidence does not establish a source change' }] };
  }
  return { status: 'unchanged', reasons: [] };
}

function callEvidence(base, head, git) {
  const methodPair = ({ from, to }, side) => pair(methodKey(from, side, git), methodKey(to, side, git));
  // A declared pair without a site is weaker evidence than an observed call.
  const key = (site, side) => JSON.stringify([methodPair(site, side), hasLine(site) ? [git.fileKey(site.file, side),
    git.lineKey(site.file, site.line, side), site.column] : null]);
  function index(analysis, side) {
    const pairs = new Set(analysis.edges.map(edge => methodPair(edge, side)));
    const totals = new Map();
    for (const site of callRows(analysis.edges)) if (hasLine(site)) {
      const id = key(site, side);
      totals.set(id, (totals.get(id) ?? 0) + 1);
    }
    return { pairs, totals };
  }
  const before = index(base, 'base');
  const after = index(head, 'head');
  return {
    key, allBefore: before.totals, allAfter: after.totals,
    name: site => site.from.qualifiedName + ' → ' + site.to.qualifiedName,
    supportingLine(site, side) {
      const other = side === 'base' ? after : before;
      // Analysis-only callers can still compare a wholly new or missing method pair.
      if (!git.knownFiles && !git.knownLines && !other.pairs.has(methodPair(site, side))) return site.line;
      return git.siteChange(site, side);
    }
  };
}

function relationIndex(analysis, resolve) {
  const index = new Map();
  for (const relation of analysis.relations) {
    const from = resolve(relation.from);
    const to = resolve(relation.to);
    const key = pair(from, to);
    if (!index.has(key)) index.set(key, { from, to, ids: [], rows: [] });
    const item = index.get(key);
    item.ids.push(relation.id);
    item.rows.push(...callRows([...relation.edges, ...relation.keyEdges]));
  }
  return index;
}

function compareRelations(base, head, resolve, evidence) {
  const before = relationIndex(base, resolve);
  const after = relationIndex(head, id => id);
  return [...new Set([...after.keys(), ...before.keys()])].map(key => {
    const prev = before.get(key);
    const next = after.get(key);
    const { from, to } = next ?? prev;
    return { from, to, baseIds: prev?.ids ?? [], headIds: next?.ids ?? [],
      ...evidenceChange(prev?.rows ?? [], next?.rows ?? [], evidence, !!prev, !!next) };
  });
}

function diffAnalyses(base, head, { changedLines, changedFiles, fileComparison = false } = {}) {
  const git = gitEvidence(changedLines, changedFiles);
  const index = (analysis, side) => ({ files: analysis.files, methods: new Map([...analysis.methods.values()]
    .map(method => [methodKey(method, side, git), method])) });
  const baseIndex = index(base, 'base');
  const headIndex = index(head, 'head');
  const shared = new Set([...baseIndex.methods.keys()].filter(key => headIndex.methods.has(key)));
  const before = membership(base, 'base', git);
  const after = membership(head, 'head', git);
  const { baseToHead, headToBase } = matchComponents(before, after, base.roots, head.roots, shared);
  const components = new Map();
  const ghosts = new Map();
  const used = new Set(after.keys());
  for (const id of before.keys()) {
    if (baseToHead.has(id)) continue;
    let ghost = 'deleted:' + id;
    while (used.has(ghost)) ghost = 'deleted:' + ghost;
    used.add(ghost);
    ghosts.set(id, ghost);
  }
  const resolve = id => baseToHead.get(id) ?? ghosts.get(id);
  const empty = { files: new Set(), methods: new Map() };
  function fileOnlyChanges(entry, previous, side) {
    const methodFiles = new Set([...entry.methods.values()].map(method => git.fileKey(method.file, side)));
    return [...entry.files].filter(file => !methodFiles.has(file) && !previous.files.has(file)).map(key => {
      const file = side === 'base' ? git.originals.get(key) ?? key : key;
      return { file, side, line: git.ranges(file, side)?.[0]?.[0] };
    });
  }
  function change(before, after, formation) {
    const { membership, source, unknown } = sourceFacts(before.methods, after.methods, baseIndex, headIndex, git);
    membership.filesIn = fileOnlyChanges(after, before, 'head');
    membership.filesOut = fileOnlyChanges(before, after, 'base');
    for (const file of [...membership.filesIn, ...membership.filesOut]) {
      unknown.push({ kind: 'content-unknown', name: file.file, detail: 'File membership changed without comparable methods',
        ...(hasLine(file) && file) });
    }
    if (fileComparison && formation && !before.files.size && !after.files.size) {
      unknown.push({ kind: 'content-unknown', detail: 'No source files were recorded for this component' });
    }
    source.unknownCount = unknown.length;
    if (unknown.length && source.status === 'unchanged') source.status = 'content-unknown';
    const { movedIn, movedOut, indexedIn, indexedOut } = membership;
    const moves = [...movedIn, ...movedOut];
    const sourceIdentity = formation === 'formed' ? 'added' : 'removed';
    const allSource = source.reasons.length > 0 && !source.unknownCount && !moves.length &&
      source.reasons.length === (formation === 'formed' ? after.methods.size : before.methods.size) &&
      source.reasons.every(reason => reason.kind === sourceIdentity);
    const anchor = moves[0] ?? indexedIn[0] ?? indexedOut[0] ?? [...membership.filesIn, ...membership.filesOut].find(hasLine);
    const membershipChange = formation && (fileComparison || allSource);
    const status = membershipChange ? (formation === 'formed' ? 'added' : 'deleted') :
      formation ? (anchor ? 'regrouped' : 'content-unknown') :
      source.reasons.length ? 'modified' : moves.length ? 'regrouped' : source.unknownCount ? 'content-unknown' : 'unchanged';
    const reasons = [...source.reasons, ...moves];
    if (formation && !allSource) {
      reasons.push({ ...anchor, kind: formation, detail: formation === 'formed' ? 'Component formed' : 'Component dissolved' });
    }
    if (unknown.length) reasons.push({ ...unknown[0], count: unknown.length });
    return { status, reasons, membership, source, formation };
  }
  for (const [id, next] of after) {
    const baseId = headToBase.get(id);
    const prev = before.get(baseId);
    const renamedFrom = prev && prev.component.title !== next.component.title ? prev.component.title : undefined;
    components.set(id, { ...next.component, children: [...next.component.children],
      ...change(prev ?? empty, next, prev ? undefined : 'formed'), renamedFrom, baseId, headId: id });
  }
  for (const [baseId, id] of ghosts) {
    const entry = before.get(baseId);
    const { component } = entry;
    const parent = resolve(component.parent) ?? null;
    components.set(id, { ...component, id, parent, children: [], ...change(entry, empty, 'dissolved'), baseId });
  }
  for (const id of ghosts.values()) {
    const { parent } = components.get(id);
    if (parent !== null) components.get(parent).children.push(id);
  }
  const roots = [...components.values()].filter(component => component.parent === null).map(component => component.id).sort(byId);
  function rollup(id) {
    const component = components.get(id);
    const children = component.children.sort(byId).map(rollup);
    const status = descendantStatus(children.map(child => child.status));
    component.status = rollupStatus(component.status, status, component.formation);
    for (const child of children) if (child.status !== 'unchanged') {
      const { file, line, side } = child.reasons.find(reason => reason.file) ?? {};
      component.reasons.push({ kind: 'child', name: child.title, status: child.status, file, line, side });
    }
    return component;
  }
  for (const root of roots) rollup(root);
  return { components, roots, baseToHead, ghosts, relations: compareRelations(base, head, resolve, callEvidence(base, head, git)) };
}

module.exports = { diffAnalyses, descendantStatus, rollupStatus, gitEvidence, callEvidence, evidenceChange, hasLine };
