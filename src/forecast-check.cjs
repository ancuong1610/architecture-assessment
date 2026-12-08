'use strict';

const BOX_STATUS = ['added', 'removed', 'changed'];
const ARROW_STATUS = ['added', 'removed'];
const isName = value => typeof value === 'string' && value.trim() !== '';
const isLevel = value => value === 0 || value === 1;
// Bounds on what is stored: the checked forecast is written as a branch artifact with a size limit.
const MAX_EVIDENCE = 20;
const DROPPED_SITES = 3;
const DROPPED_TEXT = 300;
const shortText = value => typeof value === 'string' && value.length > DROPPED_TEXT ? value.slice(0, DROPPED_TEXT) + '…' : value;
function compact(element) {
  if (!element || typeof element !== 'object') return typeof element === 'string' ? shortText(element) : element ?? null;
  if (Array.isArray(element)) return `array of ${element.length}`;
  const out = {};
  for (const [key, value] of Object.entries(element)) {
    out[key] = key === 'evidence' && Array.isArray(value) ? value.slice(0, DROPPED_SITES)
      : value && typeof value === 'object' ? shortText(JSON.stringify(value)) : shortText(value);
  }
  return out;
}

function evidenceLines(input) {
  const lines = new Set();
  for (const file of [...(input?.docs ?? []), ...(input?.tests ?? [])]) {
    for (const { line } of file.added ?? []) lines.add(`${file.path}:${line}`);
  }
  return lines;
}

// Returns the evidence entries that exist in the branch's docs and tests, or the reason there are none.
function checkEvidence(evidence, lines) {
  if (!Array.isArray(evidence) || !evidence.length) return { reason: 'no evidence' };
  const kept = evidence.filter(site => isName(site?.file) && lines.has(`${site.file}:${site.line}`))
    .slice(0, MAX_EVIDENCE).map(({ file, line }) => ({ file, line }));
  return kept.length ? { kept } : { reason: 'evidence not in docs or tests' };
}

function checkForecast(raw, { model, input }) {
  const nodes = new Map((model?.nodes ?? []).map(node => [node.id, node]));
  const lines = evidenceLines(input);
  const result = { boxes: [], arrows: [], dropped: [] };
  const drop = (element, reason) => result.dropped.push({ element: compact(element), reason });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    drop(raw ?? null, 'schema');
    return result;
  }
  const boxes = raw.boxes ?? [];
  const arrows = raw.arrows ?? [];
  if (!Array.isArray(boxes)) drop(boxes, 'schema');
  if (!Array.isArray(arrows)) drop(arrows, 'schema');
  const names = new Map();

  for (const box of Array.isArray(boxes) ? boxes : []) {
    const existing = isName(box?.id);
    if (!box || typeof box !== 'object' || existing === isName(box.newName) || !BOX_STATUS.includes(box.status) ||
        (existing && box.status === 'added')) {
      drop(box, 'schema');
      continue;
    }
    const node = existing ? nodes.get(box.id) : undefined;
    if (existing && !node) { drop(box, 'unknown box'); continue; }
    if (!existing && box.status !== 'added') { drop(box, 'status needs existing box'); continue; }
    const level = existing ? node.level : box.level ?? 1;
    if (!isLevel(level)) { drop(box, 'level'); continue; }
    const { kept, reason } = checkEvidence(box.evidence, lines);
    if (!kept) { drop(box, reason); continue; }
    const out = existing ? { id: box.id } : { newName: box.newName.trim() };
    result.boxes.push({ ...out, level, status: box.status, evidence: kept, reason: typeof box.reason === 'string' ? box.reason : '' });
    if (!existing) names.set(out.newName, true);
  }

  // A changed box changes the box that contains it; the same rule for every method.
  for (const box of [...result.boxes]) {
    if (!box.id || box.level !== 1) continue;
    const parent = [...nodes.values()].find(node => node.level === 0 && node.children?.includes(box.id));
    if (!parent || result.boxes.some(other => other.id === parent.id)) continue;
    result.boxes.push({ id: parent.id, level: 0, status: 'changed', evidence: box.evidence.map(site => ({ ...site })), reason: 'contains a changed box' });
  }

  for (const arrow of Array.isArray(arrows) ? arrows : []) {
    if (!arrow || typeof arrow !== 'object' || !isName(arrow.from) || !isName(arrow.to) || !isName(arrow.kind) ||
        !ARROW_STATUS.includes(arrow.status)) {
      drop(arrow, 'schema');
      continue;
    }
    const ends = [arrow.from, arrow.to].map(end => nodes.get(end) ?? (names.has(end) ? { level: 1 } : undefined));
    if (ends.some(end => !end)) { drop(arrow, 'unknown arrow end'); continue; }
    if (ends.some(end => !isLevel(end.level))) { drop(arrow, 'level'); continue; }
    const { kept, reason } = checkEvidence(arrow.evidence, lines);
    if (!kept) { drop(arrow, reason); continue; }
    result.arrows.push({ from: arrow.from, to: arrow.to, kind: arrow.kind, status: arrow.status, evidence: kept,
      reason: typeof arrow.reason === 'string' ? arrow.reason : '' });
  }
  return result;
}

module.exports = { checkForecast };
