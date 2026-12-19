'use strict';

// The map layout the Architecture tab and the Git tab share: ELK places the boxes, and the routed arrows are copied onto Cytoscape.
// Pure apart from the Cytoscape handle that routeEdges styles.

(function () {
  const layoutOptions = {
    'elk.algorithm': 'layered',
    'elk.direction': 'DOWN',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    'elk.spacing.nodeNode': '36',
    'elk.layered.spacing.nodeNodeBetweenLayers': '56',
    'elk.spacing.edgeNode': '18',
    'elk.spacing.edgeEdge': '12',
    'elk.layered.spacing.edgeNodeBetweenLayers': '18',
    'elk.layered.spacing.edgeEdgeBetweenLayers': '12'
  };

  function elkGraph(graph, sizes, extraWidth = new Map(), options = {}) {
    const structural = Boolean(options?.structural);
    const childCounts = new Map();
    if (structural) {
      for (const node of graph.nodes) {
        if (node.parent) childCounts.set(node.parent, (childCounts.get(node.parent) ?? 0) + 1);
      }
    }
    const boxes = new Map(graph.nodes.map(node => {
      const { width, height } = sizes.get(node.id);
      const box = { id: node.id, width, height };
      if (node.expanded) {
        box.children = [];
        box.layoutOptions = structural ? {
          'elk.algorithm': 'rectpacking',
          'elk.aspectRatio': (childCounts.get(node.id) ?? 0) <= 6 ? '12' : '4',
          'elk.spacing.nodeNode': '20',
          'elk.padding': `[top=${height + 12},left=18,bottom=18,right=${18 + (extraWidth.get(node.id) ?? 0)}]`,
          'elk.nodeSize.constraints': 'MINIMUM_SIZE',
          'elk.nodeSize.minimum': `(${width}, ${height})`
        } : {
          'elk.padding': `[top=${height + 8},left=18,bottom=18,right=${18 + (extraWidth.get(node.id) ?? 0)}]`,
          'elk.nodeSize.constraints': 'MINIMUM_SIZE',
          'elk.nodeSize.minimum': `(${width}, ${height})`
        };
      }
      // Meaning layers: top-level boxes of one layer share a row (partition), so a layer band never overlaps another.
      const part = !node.parent && options?.partition instanceof Map ? options.partition.get(node.id) : undefined;
      if (Number.isInteger(part)) box.layoutOptions = { ...(box.layoutOptions ?? {}), 'elk.partitioning.partition': String(part) };
      return [node.id, box];
    }));
    const children = [];
    for (const node of graph.nodes) {
      const siblings = node.parent ? boxes.get(node.parent).children : children;
      siblings.push(boxes.get(node.id));
    }
    const partitioned = !structural && options?.partition instanceof Map && options.partition.size > 0;
    const rootOptions = structural ? { ...layoutOptions, 'elk.hierarchyHandling': 'SEPARATE_CHILDREN' } :
      partitioned ? { ...layoutOptions, 'elk.partitioning.activate': 'true' } : layoutOptions;
    return { id: 'unified-root', layoutOptions: rootOptions, children,
      edges: graph.edges.map(edge => ({ id: edge.id, sources: [edge.from], targets: [edge.to] })) };
  }

  function graphPositions(layout) {
    const result = new Map();
    function visit(parent, x, y, depth) {
      for (const node of parent.children ?? []) {
        const left = x + node.x;
        const top = y + node.y;
        result.set(node.id, { x: left + node.width / 2, y: top + node.height / 2,
          width: node.width, height: node.height, depth });
        visit(node, left, top, depth + 1);
      }
    }
    visit(layout, 0, 0, 0);
    return result;
  }

  async function arrangeGraph(elk, graph, sizes, aspectRatio, options = {}) {
    let layout = await elk.layout(elkGraph(graph, sizes, new Map(), options));
    const positions = graphPositions(layout);
    const extraWidth = new Map();
    for (const node of graph.nodes) {
      if (!node.expanded) continue;
      const missing = Math.ceil(sizes.get(node.id).width - positions.get(node.id).width);
      if (missing > 0) extraWidth.set(node.id, missing);
    }
    // The layered algorithm can ignore a compound minimum when it lays out the hierarchy together.
    if (extraWidth.size) layout = await elk.layout(elkGraph(graph, sizes, extraWidth, options));
    if (aspectRatio) {
      // Pack the independent top-level frames after ELK has sized their children.
      // With layer partitions, pack each layer on its own and stack the rows, so layers never mix.
      const pack = async children => (await elk.layout({ id: layout.id, layoutOptions: {
        'elk.algorithm': 'rectpacking', 'elk.aspectRatio': String(aspectRatio),
        'elk.spacing.nodeNode': layoutOptions['elk.spacing.nodeNode']
      }, children: children.map(({ id, width, height }) => ({ id, width, height })) })).children;
      const partition = options?.partition instanceof Map && options.partition.size ? options.partition : null;
      const rows = new Map();
      for (const node of layout.children) {
        const key = partition ? (partition.get(node.id) ?? Number.MAX_SAFE_INTEGER) : 0;
        if (!rows.has(key)) rows.set(key, []);
        rows.get(key).push(node);
      }
      const locations = new Map();
      let top = 0;
      for (const key of [...rows.keys()].sort((a, b) => a - b)) {
        const packed = await pack(rows.get(key));
        let bottom = top;
        for (const { id, x, y, height } of packed) {
          locations.set(id, { x, y: y + top });
          bottom = Math.max(bottom, y + top + height);
        }
        top = bottom + Number(layoutOptions['elk.layered.spacing.nodeNodeBetweenLayers']);
      }
      for (const node of layout.children) Object.assign(node, locations.get(node.id));
    }
    const placed = extraWidth.size || aspectRatio ? graphPositions(layout) : positions;
    return { positions: placed, routes: elkRoutes(layout, placed) };
  }

  function elkRoutes(layout, positions) {
    const routes = new Map();
    function visit(parent) {
      for (const edge of parent.edges ?? []) {
        const sections = new Map((edge.sections ?? []).map(section => [section.id, section]));
        let section = [...sections.values()].find(section => section.incomingShape === edge.sources[0]) ??
          [...sections.values()].find(section => !section.incomingSections?.length);
        const first = section?.startPoint;
        if (!first) continue;
        const points = [first];
        const visited = new Set();
        while (section && !visited.has(section.id)) {
          visited.add(section.id);
          const last = points.at(-1);
          if (section.startPoint.x !== last.x || section.startPoint.y !== last.y) points.push(section.startPoint);
          points.push(...(section.bendPoints ?? []), section.endPoint);
          section = sections.get(section.outgoingSections?.[0]);
        }
        if (visited.size !== sections.size || !points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y))) continue;
        const owner = positions.get(edge.container ?? parent.id);
        const left = owner ? owner.x - owner.width / 2 : 0;
        const top = owner ? owner.y - owner.height / 2 : 0;
        routes.set(edge.id, { from: edge.sources[0], points: points.map(({ x, y }) => ({ x: x + left, y: y + top })) });
      }
      for (const child of parent.children ?? []) visit(child);
    }
    visit(layout);
    return routes;
  }

  const CORNER_RADIUS = 8;

  function routeStyle(points, source, target) {
    const start = points[0], end = points.at(-1);
    const deltaX = end.x - start.x, deltaY = end.y - start.y;
    const length = Math.hypot(deltaX, deltaY);
    if (!length) return;
    const offset = (point, center) => `${point.x - center.x}px ${point.y - center.y}px`;
    const style = { 'curve-style': points.length > 2 ? 'round-segments' : 'straight',
      'source-endpoint': offset(start, source), 'target-endpoint': offset(end, target) };
    if (points.length > 2) {
      // Small rounded corners on the orthogonal routes (Cytoscape 3.2x+); a bend never rounds past its own segment.
      style['radius-type'] = 'arc-radius';
      style['segment-radii'] = points.slice(1, -1).map(() => CORNER_RADIUS).join(' ');
      style['edge-distances'] = 'endpoints';
      style['segment-weights'] = points.slice(1, -1)
        .map(({ x, y }) => ((x - start.x) * deltaX + (y - start.y) * deltaY) / (length * length)).join(' ');
      style['segment-distances'] = points.slice(1, -1)
        .map(({ x, y }) => ((y - start.y) * deltaX - (x - start.x) * deltaY) / length).join(' ');
    }
    return style;
  }

  function routeEdges(cy, routes) {
    cy.edges().removeStyle('curve-style source-endpoint target-endpoint edge-distances segment-weights segment-distances segment-radii radius-type');
    for (const line of cy.edges()) {
      const route = routes.get(line.id());
      if (!route) continue; // The base style uses the previous taxi route.
      const points = route.from === line.source().id() ? route.points : [...route.points].reverse();
      const style = routeStyle(points, line.source().position(), line.target().position());
      if (style) line.style(style);
    }
  }

  const api = { arrangeGraph, elkRoutes, routeStyle, routeEdges };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.mapLayout = api;
})();
