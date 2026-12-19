'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ELK = require('elkjs/lib/elk.bundled.js');
const { arrangeGraph } = require('../media/map-layout.js');

test('arrangeGraph puts each layer partition in its own row: every frontend box sits above every backend box', async () => {
  const nodes = ['f1', 'b1', 'f2', 'b2', 'b3'].map(id => ({ id }));
  const edges = [{ id: 'e1', from: 'b1', to: 'f1' }, { id: 'e2', from: 'b2', to: 'f2' }];
  const sizes = new Map(nodes.map(node => [node.id, { width: 120, height: 40 }]));
  const partition = new Map([['f1', 0], ['f2', 0], ['b1', 1], ['b2', 1], ['b3', 1]]);
  const layout = await arrangeGraph(new ELK(), { nodes, edges }, sizes, 1.6, { partition });
  const y = id => layout.positions.get(id).y;
  for (const front of ['f1', 'f2']) for (const back of ['b1', 'b2', 'b3']) assert.ok(y(front) < y(back), `${front} above ${back}`);
});

test('structural frames lay their files out in layers with room: wide gaps, labels clear of every card, a slim top band', async () => {
  const names = ['hub', 'bleak', 'errors', 'ports', 'light', 'motor'];
  const nodes = [{ id: 'frame', expanded: true }, ...names.map(name => ({ id: name, parent: 'frame' }))];
  const edge = (from, to, label) => ({ id: from + '>' + to, from, to, label });
  const edges = [edge('hub', 'bleak', 'connect · discover ×6'), edge('hub', 'errors', 'raises ×23'), edge('hub', 'ports', 'port snapshots ×4'),
    edge('light', 'hub', 'binds ⇄ writes'), edge('motor', 'hub', 'binds ⇄ writes'), edge('bleak', 'ports', 'FoundDevice ×8')];
  const sizes = new Map([['frame', { width: 170, height: 40 }], ...names.map(name => [name, { width: 190, height: 60 }])]);
  const labelSizes = new Map(edges.map(({ id, label }) => [id, { width: label.length * 6.4 + 16, height: 20 }]));
  const layout = await arrangeGraph(new ELK(), { nodes, edges }, sizes, undefined, { structural: true, edgeLabels: labelSizes });
  const box = id => { const p = layout.positions.get(id); return { x1: p.x - p.width / 2, x2: p.x + p.width / 2, y1: p.y - p.height / 2, y2: p.y + p.height / 2 }; };
  const gapOf = (a, b) => Math.max(box(b).x1 - box(a).x2, box(a).x1 - box(b).x2, box(b).y1 - box(a).y2, box(a).y1 - box(b).y2);
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    assert.ok(gapOf(names[i], names[j]) >= 59.5, `${names[i]} and ${names[j]} keep 60px apart (got ${gapOf(names[i], names[j])})`);
  }
  const frame = box('frame');
  const top = Math.min(...names.map(name => box(name).y1)) - frame.y1;
  assert.ok(top <= 40, `the first row starts right under the frame tag (band ${top}px)`);
  const layers = [...new Set(names.map(name => Math.round(box(name).y1)))].sort((a, b) => a - b);
  for (let i = 1; i < layers.length; i++) assert.ok(layers[i] - layers[i - 1] >= 60 + 90 - 1e-6 || layers[i] - layers[i - 1] < 1,
    'rows are at least a card plus the layer spacing apart');
  for (const { id, label } of edges) {
    const at = layout.labels.get(id);
    assert.ok(at && Number.isFinite(at.x) && Number.isFinite(at.y), `${label} has a place`);
    const w = label.length * 6.4 + 16;
    for (const name of names) {
      const b = box(name);
      const overlaps = at.x + w / 2 > b.x1 && at.x - w / 2 < b.x2 && at.y + 10 > b.y1 && at.y - 10 < b.y2;
      assert.ok(!overlaps, `${label} must not sit on ${name}`);
    }
  }
  for (const { id } of edges) assert.ok(layout.routes.get(id)?.points.length >= 2, id + ' is routed');
});
