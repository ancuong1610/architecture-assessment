'use strict';

const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
const methodKey = method => method.file + '|' + method.qualifiedName;
const pair = (from, to) => JSON.stringify([from, to]);

function membership(analysis) {
  return new Map([...analysis.components].map(([id, component]) => [id, {
    component, files: new Set(component.files),
    methods: new Map(component.methods.map(id => analysis.methods.get(id)).map(method => [methodKey(method), method]))
  }]));
}

function overlap(first, second) {
  const [small, large] = first.size <= second.size ? [first, second] : [second, first];
  if (!large.size || small.size * 2 < large.size) return 0;
  let shared = 0;
  for (const key of small.keys()) if (large.has(key)) shared++;
  return shared / (first.size + second.size - shared);
}

function matchComponents(before, after) {
  const byFile = new Map();
  for (const [id, { files }] of before) {
    for (const file of files) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(id);
    }
  }
  const candidates = [];
  for (const [head, next] of after) {
    const baseIds = new Set();
    for (const file of next.files) for (const id of byFile.get(file) ?? []) baseIds.add(id);
    for (const base of baseIds) {
      const prev = before.get(base);
      const withMethods = prev.methods.size && next.methods.size;
      const score = withMethods ? overlap(prev.methods, next.methods) : overlap(prev.files, next.files);
      if (score >= 0.5) candidates.push({ head, base, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || byId(a.head, b.head) || byId(a.base, b.base));
  const baseToHead = new Map();
  const headToBase = new Map();
  for (const { head, base } of candidates) {
    if (baseToHead.has(base) || headToBase.has(head)) continue;
    baseToHead.set(base, head);
    headToBase.set(head, base);
  }
  return { baseToHead, headToBase };
}

function changedLine(method, ranges) {
  const range = ranges?.find(([start, end]) => start <= method.end && end >= method.start);
  return range && Math.max(range[0], method.start);
}

function methodChange(previous, method, changedLines) {
  const ranges = changedLines.get(method.file);
  const headLine = changedLine(method, ranges?.after);
  const baseLine = changedLine(previous, ranges?.before);
  if (method.hash && previous.hash && method.hash !== previous.hash) {
    return { side: 'head', line: headLine ?? method.start, detail: 'Method content changed' };
  }
  if (headLine !== undefined) return { side: 'head', line: headLine, detail: 'Changed Git lines overlap the method' };
  if (baseLine !== undefined) return { side: 'base', line: baseLine, detail: 'Removed Git lines overlap the method' };
}

function methodReasons(before, after, baseMethods, headMethods, changedLines, sameFile) {
  const reasons = [];
  let movedIn = 0;
  let movedOut = 0;
  let unverified = 0;
  const sameContent = (left, right) => (left.hash && left.hash === right.hash) || sameFile(left.file);
  function add(kind, method, location) {
    reasons.push({ kind, name: method.qualifiedName, file: method.file, line: method.start, ...location });
  }
  for (const [key, method] of after) {
    const previous = baseMethods.get(key);
    if (!previous) {
      add('added', method, { side: 'head' });
      continue;
    }
    const change = methodChange(previous, method, changedLines);
    if (change) add('changed', method, change);
    else if (!before.has(key)) {
      if (sameContent(previous, method)) movedIn++;
      else unverified++;
    }
  }
  for (const [key, method] of before) {
    if (after.has(key)) continue;
    const current = headMethods.get(key);
    if (!current) {
      add('removed', method, { side: 'base' });
      continue;
    }
    const change = methodChange(method, current, changedLines);
    if (change) add('changed', method, change);
    else if (sameContent(method, current)) movedOut++;
    else unverified++;
  }
  return { reasons, unverified, movement: movedIn || movedOut ? { kind: 'regrouped', movedIn, movedOut } : undefined };
}

function descendantStatus(children) {
  if (children.some(status => ['modified', 'added', 'deleted'].includes(status))) return 'modified';
  return children.includes('regrouped') ? 'regrouped' : 'unchanged';
}

function relationIndex(analysis, resolve) {
  const index = new Map();
  for (const relation of analysis.relations) {
    const from = resolve(relation.from);
    const to = resolve(relation.to);
    const key = pair(from, to);
    if (!index.has(key)) index.set(key, { from, to, ids: [], sites: new Map() });
    const item = index.get(key);
    item.ids.push(relation.id);
    for (const edge of [...relation.edges, ...relation.keyEdges]) {
      for (const { file, line, column } of edge.sites) {
        const key = JSON.stringify([methodKey(edge.from), methodKey(edge.to), file, line, column]);
        item.sites.set(key, { name: edge.from.qualifiedName + ' → ' + edge.to.qualifiedName, file, line, column });
      }
    }
  }
  return index;
}

function compareRelations(base, head, resolve) {
  const before = relationIndex(base, resolve);
  const after = relationIndex(head, id => id);
  return [...new Set([...after.keys(), ...before.keys()])].map(key => {
    const prev = before.get(key);
    const next = after.get(key);
    const reasons = [];
    for (const [id, site] of next?.sites ?? []) {
      if (!prev?.sites.has(id)) reasons.push({ ...site, kind: 'added', side: 'head' });
    }
    for (const [id, site] of prev?.sites ?? []) {
      if (!next?.sites.has(id)) reasons.push({ ...site, kind: 'removed', side: 'base' });
    }
    const status = !prev ? 'added' : !next ? 'deleted' : reasons.length ? 'modified' : 'unchanged';
    const { from, to } = next ?? prev;
    return { from, to, status, reasons, baseIds: prev?.ids ?? [], headIds: next?.ids ?? [] };
  });
}

function diffAnalyses(base, head, { changedLines = new Map() } = {}) {
  const before = membership(base);
  const after = membership(head);
  const { baseToHead, headToBase } = matchComponents(before, after);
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
  const empty = new Map();
  const baseMethods = new Map([...base.methods.values()].map(method => [methodKey(method), method]));
  const headMethods = new Map([...head.methods.values()].map(method => [methodKey(method), method]));
  function sameFile(file) {
    const hash = base.files.get(file)?.contentHash;
    return !!hash && hash === head.files.get(file)?.contentHash;
  }
  function change(before, after, unmatched) {
    const { reasons, movement, unverified } = methodReasons(before, after, baseMethods, headMethods, changedLines, sameFile);
    const status = reasons.length ? unmatched ?? 'modified' :
      movement && !unverified ? 'regrouped' : unmatched ?? 'unchanged';
    if (movement) reasons.push(movement);
    if (unverified) reasons.push({ kind: 'unverified-moves', count: unverified });
    return { status, reasons };
  }
  for (const [id, next] of after) {
    const baseId = headToBase.get(id);
    const prev = before.get(baseId);
    const renamedFrom = prev && prev.component.title !== next.component.title ? prev.component.title : undefined;
    components.set(id, { ...next.component, children: [...next.component.children],
      ...change(prev?.methods ?? empty, next.methods, prev ? undefined : 'added'), renamedFrom, baseId, headId: id });
  }
  for (const [baseId, id] of ghosts) {
    const { component, methods } = before.get(baseId);
    const parent = resolve(component.parent) ?? null;
    components.set(id, { ...component, id, parent, children: [], ...change(methods, empty, 'deleted'), baseId });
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
    if (status === 'modified' || (status === 'regrouped' && component.status === 'unchanged')) component.status = status;
    for (const child of children) if (child.status !== 'unchanged') {
      const { file, line, side } = child.reasons.find(reason => reason.file) ?? {};
      component.reasons.push({ kind: 'child', name: child.title, status: child.status, file, line, side });
    }
    return component;
  }
  for (const root of roots) rollup(root);
  return { components, roots, baseToHead, ghosts, relations: compareRelations(base, head, resolve) };
}

module.exports = { diffAnalyses, descendantStatus };
