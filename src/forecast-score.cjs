'use strict';

const BOX_STATUSES = new Set(['added', 'removed', 'changed']);
const ARROW_STATUSES = new Set(['added', 'removed']);
const isScored = level => level === 0 || level === 1;
const arrowLevel = (from, to) => from === 0 && to === 0 ? 0 : 1;

// The Git compare's box and flow changes at levels 0 and 1; moved, affected and unanalysed boxes are not forecast.
function trueDelta(diff, baseModel, headModel) {
  const nodes = new Map([...baseModel.nodes, ...headModel.nodes].map(node => [node.id, node]));
  const levels = Object.fromEntries([...nodes.values()].filter(node => isScored(node.level)).map(node => [node.id, node.level]));
  const boxes = diff.boxes.filter(box => isScored(box.level) && BOX_STATUSES.has(box.status)).map(box => {
    const files = (box.files ?? []).map(file => typeof file === 'string' ? file : file.path);
    return { id: box.id, level: box.level, status: box.status, files: files.length ? files : [...(nodes.get(box.id)?.code ?? [])] };
  });
  const arrows = diff.flows.filter(flow => ARROW_STATUSES.has(flow.status) && isScored(levels[flow.from]) && isScored(levels[flow.to]))
    .map(({ from, to, status }) => ({ from, to, status, level: arrowLevel(levels[from], levels[to]) }));
  return { boxes, arrows, levels };
}

const SAME_LEVEL_BONUS = 0.1;
const normalise = text => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
const folderOf = name => String(name).trim().replace(/^\.\//, '').replace(/\/+$/, '');

function overlap(name, files) {
  const folder = folderOf(name);
  if (!folder || !files.length) return 0;
  const inside = files.filter(file => file.startsWith(folder + '/') || file.includes('/' + folder + '/')).length;
  return inside / files.length;
}

function nameMatches(name, id) {
  const path = id.replace(/^box:/, '');
  const wanted = normalise(name);
  return wanted !== '' && [path, path.slice(path.lastIndexOf('/') + 1)].some(candidate => normalise(candidate) === wanted);
}

// One-to-one, greedy: exact ids first, then larger folder overlap, then name equality.
function matchBoxes(forecast, truth) {
  const pairs = [];
  forecast.forEach((box, f) => truth.forEach((real, t) => {
    if (box.status !== real.status) return;
    if (box.id !== undefined) {
      if (box.id === real.id) pairs.push({ f, t, score: 3 });
    } else if (real.status === 'added') {
      const share = overlap(box.newName, real.files);
      const sameLevel = (box.level ?? 1) === real.level ? SAME_LEVEL_BONUS : 0;
      if (share >= 0.5) pairs.push({ f, t, score: 1 + share + sameLevel });
      else if (nameMatches(box.newName, real.id)) pairs.push({ f, t, score: 1 + sameLevel });
    }
  }));
  pairs.sort((a, b) => b.score - a.score || a.f - b.f || a.t - b.t);
  const byForecast = new Map();
  const taken = new Set();
  for (const { f, t } of pairs) {
    if (byForecast.has(f) || taken.has(t)) continue;
    byForecast.set(f, t);
    taken.add(t);
  }
  return byForecast;
}

function metrics({ tp, fp, fn }) {
  const empty = tp + fp + fn === 0;
  const precision = empty ? 1 : tp + fp ? tp / (tp + fp) : 0;
  const recall = empty ? 1 : tp + fn ? tp / (tp + fn) : 0;
  return { tp, fp, fn, precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0 };
}

const counts = () => ({ tp: 0, fp: 0, fn: 0 });

function scoreForecast(forecast, truth) {
  const boxes = (forecast?.boxes ?? []).filter(box => BOX_STATUSES.has(box.status));
  const matched = matchBoxes(boxes, truth.boxes);
  const levels = { 0: { boxes: counts(), arrows: counts() }, 1: { boxes: counts(), arrows: counts() } };
  const total = { boxes: counts(), arrows: counts() };
  const count = (kind, level, field) => {
    total[kind][field]++;
    if (levels[level]) levels[level][kind][field]++;
  };
  const taken = new Set(matched.values());
  boxes.forEach((box, f) => matched.has(f) ? count('boxes', truth.boxes[matched.get(f)].level, 'tp') : count('boxes', box.level ?? 1, 'fp'));
  truth.boxes.forEach((box, t) => { if (!taken.has(t)) count('boxes', box.level, 'fn'); });

  // A forecast new box stands for the true box it matched, so arrows to it can be compared by id.
  const alias = new Map();
  boxes.forEach((box, f) => { if (box.newName !== undefined && matched.has(f)) alias.set(box.newName, truth.boxes[matched.get(f)].id); });
  const forecastLevel = new Map(boxes.filter(box => box.id === undefined).map(box => [box.newName, box.level ?? 1]));
  const levelOf = end => truth.levels?.[end] ?? forecastLevel.get(end) ?? 1;
  const key = arrow => JSON.stringify([arrow.from, arrow.to, arrow.status]);
  const wanted = new Map(truth.arrows.map(arrow => [key(arrow), arrow]));
  const seen = new Set();
  for (const arrow of forecast?.arrows ?? []) {
    if (!ARROW_STATUSES.has(arrow.status)) continue;
    const mapped = { from: alias.get(arrow.from) ?? arrow.from, to: alias.get(arrow.to) ?? arrow.to, status: arrow.status };
    const id = key(mapped);
    if (seen.has(id)) continue;
    seen.add(id);
    if (wanted.has(id)) count('arrows', wanted.get(id).level ?? 1, 'tp');
    else count('arrows', arrowLevel(levelOf(arrow.from), levelOf(arrow.to)), 'fp');
  }
  for (const [id, arrow] of wanted) if (!seen.has(id)) count('arrows', arrow.level ?? 1, 'fn');

  const both = counter => ({ boxes: metrics(counter.boxes), arrows: metrics(counter.arrows) });
  return { boxes: metrics(total.boxes), arrows: metrics(total.arrows), byLevel: { 0: both(levels[0]), 1: both(levels[1]) } };
}

module.exports = { trueDelta, scoreForecast };
