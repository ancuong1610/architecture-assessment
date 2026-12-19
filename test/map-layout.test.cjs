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
