'use strict';
// pr-report: Markdown for a pull request comment. A Mermaid diagram of the changed boxes, a table of file counts per
// box, and the health score before and after. Names, paths, line numbers and counts only; never source text.

const fs = require('node:fs/promises');
const { git } = require('./snapshot.cjs');
const { GIT_OPTIONS } = require('./architecture-history.cjs');
const { analysisAt, healthAt, stateAt } = require('./cb-at-commit.cjs');

const MARKER = '<!-- alpha-architecture -->';
const MAX_NODES = 15;
const MAX_FINDINGS = 10;
const REBUILD_SHARE = 0.25;
const NAME_LIMIT = 80;
const FINDING_LIMIT = 300; // long enough for the closing caveat of a possibly-unused finding
const byName = (a, b) => (a < b ? -1 : Number(a > b));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const clean = (text, limit = NAME_LIMIT) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit);

// Box names come from the analysed repository. In Mermaid a quoted label only breaks on these characters, and the
// "#NN;" form is Mermaid's own escape for any of them.
function mermaidText(text) {
  return clean(text).replace(/["#&<>[\](){}|`\\]/g, c => `#${c.charCodeAt(0)};`);
}

// In Markdown (table cells, list items) the same names could break the table, add HTML or mention a user.
// An underscore between letters or digits is plain text in Markdown, so file and symbol names keep it.
function markdownText(text, limit) {
  return clean(text, limit).replace(/[&<>|`@[\]\\*~]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, c => `&#${c.charCodeAt(0)};`);
}

// nodes: [{ id, title, changed }], edges: [[fromId, toId]] over node ids. At most MAX_NODES nodes are drawn.
function mermaidBlock(nodes, edges) {
  const drawn = nodes.slice(0, MAX_NODES);
  const ids = new Map(drawn.map((node, index) => [node.id, `b${index + 1}`]));
  const lines = ['flowchart LR', '  classDef changed stroke-width:3px'];
  drawn.forEach(node => lines.push(`  ${ids.get(node.id)}["${mermaidText(node.title)}"]${node.changed ? ':::changed' : ''}`));
  const seen = new Set();
  for (const [from, to] of edges) {
    if (!ids.has(from) || !ids.has(to) || from === to) continue;
    const line = `  ${ids.get(from)} --> ${ids.get(to)}`;
    if (!seen.has(line)) { seen.add(line); lines.push(line); }
  }
  return '```mermaid\n' + lines.join('\n') + '\n```';
}

async function resolveCommit(root, ref, role) {
  const missing = () => new Error(`The ${role} commit ${JSON.stringify(ref)} is not in this checkout. ` +
    'In GitHub Actions, check out with fetch-depth: 0 so the whole history, including the base commit, is fetched.');
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw missing();
  try {
    return (await git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], GIT_OPTIONS)).trim();
  } catch {
    throw missing();
  }
}

async function mergeBase(root, base, head, ref) {
  try {
    return (await git(root, ['merge-base', base, head], GIT_OPTIONS)).trim();
  } catch {
    throw new Error(`The base commit ${JSON.stringify(ref)} shares no history with the head in this checkout. ` +
      'In GitHub Actions, check out with fetch-depth: 0 so the whole history is fetched.');
  }
}

// Changed files between two commits, split by what happened. Renames count as a delete plus an add.
async function changedFiles(root, base, head) {
  const raw = await git(root, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, head],
    { ...GIT_OPTIONS, maxBuffer: 64 * 1024 * 1024 });
  const fields = raw.split('\0');
  const result = { added: [], changed: [], removed: [] };
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index][0];
    (status === 'A' ? result.added : status === 'D' ? result.removed : result.changed).push(fields[index + 1]);
  }
  return result;
}

// The boxes drawn: the top level, or the first level below it with more than one box.
function displayLevel(state) {
  const children = new Map();
  for (const [id, box] of Object.entries(state.boxes)) {
    const key = box?.parent ?? null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(id);
  }
  let scope = null;
  let level = children.get(null) ?? [];
  while (level.length === 1 && children.get(level[0])?.length) {
    scope = level[0];
    level = children.get(level[0]);
  }
  return { scope, ids: new Set(level) };
}

function ancestorIn(state, boxId, ids) {
  for (let id = boxId, hops = 0; id != null && hops < 64; id = state.boxes[id]?.parent, hops++) if (ids.has(id)) return id;
  return null;
}

function boxChanges(baseState, headState, files) {
  const { scope, ids } = displayLevel(headState);
  const rows = new Map();
  const row = (key, title) => {
    if (!rows.has(key)) rows.set(key, { key, title, added: 0, changed: 0, removed: 0, present: ids.has(key) });
    return rows.get(key);
  };
  const place = (state, file, kind) => {
    const box = state.files[file]?.box;
    if (box === undefined) return; // not a mapped code file
    const shown = ancestorIn(state, box, ids);
    if (shown) row(shown, headState.boxes[shown].name)[kind]++;
    else {
      // The box is gone from the head: group by its top-level ancestor in the base.
      let top = box;
      while (baseState.boxes[top]?.parent != null) top = baseState.boxes[top].parent;
      row(`gone:${top}`, baseState.boxes[top]?.name ?? top)[kind]++;
    }
  };
  for (const file of files.added) place(headState, file, 'added');
  for (const file of files.changed) place(headState, file, 'changed');
  for (const file of files.removed) place(baseState, file, 'removed');
  return { scope, ids, rows: [...rows.values()].sort((a, b) =>
    (b.added + b.changed + b.removed) - (a.added + a.changed + a.removed) || byName(a.title, b.title)) };
}

function diagramFor(headAnalysis, headState, changes) {
  const changedRows = changes.rows.filter(row => row.present);
  if (!changedRows.length) return null;
  const edges = headAnalysis.relations.filter(r => (r.scope ?? null) === changes.scope && changes.ids.has(r.from) && changes.ids.has(r.to))
    .map(r => [r.from, r.to]);
  const changed = new Set(changedRows.map(row => row.key));
  const nodes = changedRows.map(row => ({ id: row.key, title: row.title, changed: true }));
  const neighbours = new Map();
  for (const [from, to] of edges) {
    if (changed.has(from) && !changed.has(to)) neighbours.set(to, (neighbours.get(to) ?? 0) + 1);
    if (changed.has(to) && !changed.has(from)) neighbours.set(from, (neighbours.get(from) ?? 0) + 1);
  }
  const title = id => headState.boxes[id]?.name ?? id;
  for (const [id] of [...neighbours].sort((a, b) => b[1] - a[1] || byName(title(a[0]), title(b[0])))) {
    nodes.push({ id, title: title(id), changed: false });
  }
  return { nodes: nodes.slice(0, MAX_NODES), edges, hiddenChanged: Math.max(0, changedRows.length - MAX_NODES) };
}

function allFindings(health) {
  return Object.entries(health.files ?? {}).flatMap(([file, entry]) => entry.findings.map(f => ({ file, ...f })));
}

// Findings in the head that the base did not have. A finding is identified by file, check and symbol (or text), not
// by line, so code that only moved is not new; when the head has more of one kind than the base, the later ones are new.
function newFindings(baseHealth, headHealth) {
  const key = f => JSON.stringify([f.file, f.check, f.symbol ?? f.text]);
  const left = new Map();
  for (const f of allFindings(baseHealth)) left.set(key(f), (left.get(key(f)) ?? 0) + 1);
  const fresh = [];
  for (const f of allFindings(headHealth).sort((a, b) => a.line - b.line)) {
    const remaining = left.get(key(f)) ?? 0;
    if (remaining > 0) left.set(key(f), remaining - 1);
    else fresh.push(f);
  }
  return fresh.sort((a, b) => (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1) ||
    byName(a.file, b.file) || a.line - b.line);
}

// The engine starts from scratch when more than a quarter of the files were added, changed or deleted. States are
// all a cached run leaves, so the same rule is applied to them.
function wasRebuilt(baseState, headState) {
  const before = baseState.files;
  const after = headState.files;
  let touched = 0;
  for (const [file, info] of Object.entries(after)) if (!before[file] || before[file].hash !== info.hash) touched++;
  for (const file of Object.keys(before)) if (!after[file]) touched++;
  const total = Math.max(Object.keys(after).length, Object.keys(before).length);
  return total > 0 && touched > REBUILD_SHARE * total;
}

function skippedLine(health) {
  const count = health.skipped?.length ?? 0;
  if (!count) return null;
  const reasons = Object.entries(health.skippedReasons ?? {}).sort((a, b) => b[1] - a[1] || byName(a[0], b[0])).slice(0, 3)
    .map(([reason, n]) => `${markdownText(reason.replace(/^not analysed: /, ''))} ${n}`);
  return `Not analysed: ${plural(count, 'file', 'files')}${reasons.length ? ` (${reasons.join(', ')})` : ''}`;
}

const signed = n => (n > 0 ? `+${n}` : n < 0 ? `-${-n}` : '0');

function render({ baseHealth, headHealth, headAnalysis, headState, changes, rebuilt }) {
  const out = [MARKER, '## Architecture changes', ''];
  const diagram = diagramFor(headAnalysis, headState, changes);
  if (diagram) {
    out.push(mermaidBlock(diagram.nodes, diagram.edges), '');
    if (diagram.hiddenChanged) out.push(`${plural(diagram.hiddenChanged, 'more changed box is', 'more changed boxes are')} listed in the table only.`, '');
  } else out.push('No boxes of the map changed.', '');
  if (changes.rows.length) {
    out.push('| Box | Added | Changed | Removed |', '| --- | ---: | ---: | ---: |');
    for (const r of changes.rows) {
      out.push(`| ${markdownText(r.title)}${r.present ? '' : ' (no longer in the map)'} | ${r.added} | ${r.changed} | ${r.removed} |`);
    }
    out.push('');
  }
  if (rebuilt) out.push('The map was rebuilt for this change, so some boxes may be renamed.', '');
  const scored = Number.isFinite(baseHealth.score) && Number.isFinite(headHealth.score);
  out.push('## Health', '', scored ? `Health ${baseHealth.score} → ${headHealth.score} (${signed(headHealth.score - baseHealth.score)})`
    : 'Health not available (no file was analysed)');
  const fresh = newFindings(baseHealth, headHealth);
  if (fresh.length) {
    out.push('', `New findings (${Math.min(MAX_FINDINGS, fresh.length)} of ${fresh.length}):`);
    for (const f of fresh.slice(0, MAX_FINDINGS)) out.push(`- ${markdownText(f.file, 200)}:${f.line} ${markdownText(f.text, FINDING_LIMIT)}`);
  }
  const skipped = skippedLine(headHealth);
  if (skipped) out.push('', skipped);
  return out.join('\n') + '\n';
}

async function prReport(root, { base, head = 'HEAD', signal, onProgress, python, runEngine } = {}) {
  root = await fs.realpath(root);
  const baseOid = await resolveCommit(root, base, 'base');
  const headOid = await resolveCommit(root, head, 'head');
  const start = await mergeBase(root, baseOid, headOid, base);
  const options = { signal, onProgress, python, ...(runEngine ? { runEngine } : {}) };
  // The base is analysed in full. The head is placed from the base's boxes, so the same box keeps the same id.
  const baseState = await stateAt(root, start, options);
  const baseHealth = await healthAt(root, start, options);
  const seeded = { ...options, seed: baseState };
  const headAnalysis = await analysisAt(root, headOid, seeded);
  const headHealth = await healthAt(root, headOid, seeded);
  const headState = await stateAt(root, headOid, seeded);
  const files = await changedFiles(root, start, headOid);
  return render({ baseHealth, headHealth, headAnalysis, headState, changes: boxChanges(baseState, headState, files),
    rebuilt: wasRebuilt(baseState, headState) });
}

module.exports = { prReport, mermaidBlock, mermaidText, markdownText, MARKER };
