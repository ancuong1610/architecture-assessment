#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const ELK = require('elkjs');
const cytoscape = require('cytoscape');
const { readAnalysis } = require('../src/cb-analysis.cjs');
const { loadModel } = require('../src/system-model.cjs');
const { composeUnified, visibleGraph } = require('../src/unified-model.cjs');
const { prepareUnifiedSide, attachTestFiles } = require('../src/unified-evidence.cjs');
const { loadUnifiedIntent } = require('../src/unified-intent.cjs');
const { createDocStructureLoader, attachDocStructure } = require('../src/doc-structure.cjs');
const { arrangeGraph, hasIndependentRoots, measureCard, boxTitles, documentCounts,
  graphStyle, routeEdges, mapGraph, canvasLabel, labelFits, edgeWidth } = require('../media/unified-view.js');

async function loadUnified(repo) {
  const root = path.resolve(repo);
  const [model, analysis] = await Promise.all([loadModel(root), readAnalysis(path.join(root, '.codeboarding', 'analysis.json'))]);
  if (!model) throw new Error('No .architecture-assessment/model.json. Build the map first.');
  const side = await prepareUnifiedSide({ root, model, analysis });
  const unified = composeUnified({ ...side, model: side.runtimeModel ?? model });
  await attachTestFiles(unified, side.proof);
  const intent = await loadUnifiedIntent(root, unified);
  const structure = await createDocStructureLoader()(root);
  return { unified, docs: attachDocStructure(unified, structure, analysis, side.siteKinds), counts: documentCounts(intent) };
}

function pointsAlongEdges(graph, { positions, routes }) {
  // The base Cytoscape renderer computes the same endpoints and taxi turns without a browser canvas.
  const style = graphStyle();
  const cy = cytoscape({ headless: true, styleEnabled: true, style, layout: { name: 'preset' }, elements: [
    ...graph.nodes.map(node => {
      const { x, y, width, height, depth } = positions.get(node.id);
      return { data: { id: node.id, width, height, depth }, position: { x, y },
        classes: node.expanded ? 'unified-frame' : '' };
    }),
    ...graph.edges.map(edge => ({ data: { id: edge.id, source: edge.from, target: edge.to, width: edgeWidth(edge) },
      classes: edge.bidirectional ? 'unified-bidirectional' : '' }))
  ] });
  try {
    routeEdges(cy, routes);
    const renderer = Object.create(cytoscape('renderer', 'base').prototype);
    Object.assign(renderer, { cy, recalculateEdgeLabelProjections() {}, calculateLabelAngles() {} });
    renderer.registerNodeShapes();
    renderer.registerArrowShapes();
    renderer.findEdgeControlPoints(cy.edges());
    return new Map(cy.edges().map(edge => {
      const { allpts: coordinates = [], midX, midY } = edge[0]._private.rscratch;
      const points = [];
      for (let i = 0; i < coordinates.length; i += 2) {
        points.push({ x: coordinates[i], y: coordinates[i + 1] });
      }
      return [edge.id(), { points, midpoint: { x: midX, y: midY } }];
    }));
  } finally {
    cy.destroy();
  }
}

const epsilon = 1e-5;
const subtract = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const cross = (a, b) => a.x * b.y - a.y * b.x;

function crossing(a, b, c, d) {
  const along = subtract(b, a), across = subtract(d, c), between = subtract(c, a);
  const area = cross(along, across);
  if (Math.abs(area) <= epsilon) return;
  const t = cross(between, across) / area;
  const u = cross(between, along) / area;
  if (t < -epsilon || t > 1 + epsilon || u < -epsilon || u > 1 + epsilon) return;
  if ((t <= epsilon || t >= 1 - epsilon) && (u <= epsilon || u >= 1 - epsilon)) return;
  return [a.x + t * along.x, a.y + t * along.y].map(value => Math.round(value / epsilon)).join(',');
}

function entersBox(a, b, box) {
  let start = 0, end = 1;
  for (const [axis, size] of [['x', 'width'], ['y', 'height']]) {
    const low = box[axis] - box[size] / 2 + epsilon;
    const high = box[axis] + box[size] / 2 - epsilon;
    const delta = b[axis] - a[axis];
    if (Math.abs(delta) < epsilon) {
      if (a[axis] <= low || a[axis] >= high) return false;
    } else {
      const limits = [(low - a[axis]) / delta, (high - a[axis]) / delta].sort((x, y) => x - y);
      start = Math.max(start, limits[0]);
      end = Math.min(end, limits[1]);
    }
  }
  return start < end - epsilon;
}

async function main() {
  const { positionals: [repo, ...extra], values } = parseArgs({
    allowPositionals: true, options: { expand: { type: 'string' }, mode: { type: 'string', default: 'focused' } }
  });
  if (!repo || extra.length || !['focused', 'all', 'same-level'].includes(values.mode)) {
    throw new Error('Usage: node scripts/edge-metrics.cjs <repo> [--expand id,id] [--mode focused|all|same-level]');
  }
  const { unified, docs, counts } = await loadUnified(repo);
  const nodes = new Map(unified.nodes.map(node => [node.id, node]));
  const expanded = values.expand?.split(',').filter(Boolean) ?? [];
  for (const id of expanded) {
    if (!nodes.get(id)?.canExpand) {
      throw new Error(`Unknown expandable box ${id}. Choices: ${unified.nodes.filter(node => node.canExpand)
        .map(node => `${node.id} (${node.title})`).join(', ')}`);
    }
  }
  const graph = mapGraph(unified, { expanded, mode: values.mode }, visibleGraph);
  const layoutGraph = mapGraph(unified, { expanded, mode: 'all', layout: true }, visibleGraph);
  const titles = boxTitles(graph.nodes, nodes);
  // Use the view's card sizing with deterministic text widths in place of the browser's font metrics.
  const sizes = new Map(graph.nodes.map(node => [node.id, measureCard({ ...node, title: titles.get(node.id),
    documentCounts: counts[node.id], moduleId: docs.byBox[node.id]?.catalog?.id },
  (text, part) => [...text].length * (part === 'title' ? 7.5 : 6.5))]));
  const placement = await arrangeGraph(new ELK(), layoutGraph, sizes, hasIndependentRoots(layoutGraph) ? 1.5 : undefined);
  const { positions } = placement;
  const drawn = pointsAlongEdges(graph, placement);
  const labelObstacles = [...positions.values()].map(({ x, y, width, height }) => ({
    x1: x - width / 2, x2: x + width / 2, y1: y - height / 2, y2: y + height / 2
  }));
  const isAncestor = (id, endpoint) => {
    for (let node = nodes.get(endpoint); node; node = nodes.get(node.parent)) if (node.id === id) return true;
    return false;
  };
  const pairs = new Map();
  const kinds = {};
  let labels = 0, crossings = 0, segmentsThroughBoxes = 0;
  const segments = graph.edges.map(edge => {
    const pair = [edge.from, edge.to].sort();
    const key = JSON.stringify(pair);
    if (!pairs.has(key)) pairs.set(key, [0, 0]);
    pairs.get(key)[edge.from === pair[0] ? 0 : 1]++;
    const kindsOnEdge = new Set(edge.directions.flatMap(({ counts }) => Object.keys(counts)));
    for (const kind of kindsOnEdge) kinds[kind] = (kinds[kind] ?? 0) + 1;
    const { points, midpoint: { x, y } } = drawn.get(edge.id);
    const { text } = canvasLabel(edge, { levelZero: !graph.nodes.some(node => node.expanded) });
    if (text && Number.isFinite(x) && Number.isFinite(y)) {
      const halfWidth = Math.max(19, text.length * 6.5 + 10) / 2 + 2;
      const bounds = { x1: x - halfWidth, x2: x + halfWidth, y1: y - 10, y2: y + 10 };
      if (labelFits(bounds, labelObstacles)) {
        labels++;
        labelObstacles.push(bounds);
      }
    }
    return points.slice(1).map((point, index) => {
      const segment = [points[index], point];
      if ([...positions].some(([id, box]) => !isAncestor(id, edge.from) && !isAncestor(id, edge.to) &&
        entersBox(...segment, box))) segmentsThroughBoxes++;
      return segment;
    });
  });
  for (let first = 0; first < segments.length; first++) {
    for (let second = first + 1; second < segments.length; second++) {
      const hits = new Set();
      for (const a of segments[first]) for (const b of segments[second]) {
        const hit = crossing(...a, ...b);
        if (hit) hits.add(hit);
      }
      crossings += hits.size;
    }
  }
  const parallelPairs = [...pairs.values()].reduce((total, [a, b]) => total + (a * (a - 1) + b * (b - 1)) / 2, 0);
  const oppositePairs = [...pairs.values()].reduce((total, [a, b]) => total + a * b, 0);
  console.log(JSON.stringify({ expanded, mode: values.mode, visibleEdges: graph.edges.length, kinds,
    parallelPairs, oppositePairs, labels, crossings, segmentsThroughBoxes,
    elkRouted: graph.edges.filter(edge => placement.routes.has(edge.id)).length, weakerHidden: graph.hiddenEdges.length }));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
