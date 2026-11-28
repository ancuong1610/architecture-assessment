'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBoxResolver } = require('../src/unified-boxes.cjs');

const unified = { nodes: [
  { id: 'box:@runtime/backend', parent: null, title: 'Backend service', files: ['backend/app.py', 'backend/api/a.py', 'backend/api/b.py', 'backend/infra/c.py', 'backend/__init__.py'] },
  { id: 'cb:2', parent: 'box:@runtime/backend', title: 'Api', files: ['backend/api/a.py', 'backend/api/b.py'] },
  { id: 'cb:2.1', parent: 'cb:2', title: 'Routes', files: ['backend/api/a.py'] },
  { id: 'cb:3', parent: 'box:@runtime/backend', title: 'Infrastructure', files: ['backend/infra/c.py'] },
  { id: 'box:@runtime/frontend', parent: null, title: 'Staff app', files: [] }
] };

test('maps files to the level-0 and level-1 box of the unified map', () => {
  const classify = createBoxResolver(unified);
  assert.deepEqual(classify('backend/api/a.py'), { kind: 'box', id: 'cb:2', title: 'Backend service › Api', parentId: 'box:@runtime/backend' });
  assert.equal(classify('backend/app.py').title, 'Backend service');
});

test('tests and documents are counted, never boxed', () => {
  const classify = createBoxResolver(unified);
  assert.deepEqual(classify('backend/tests/test_a.py'), { kind: 'tests' });
  assert.deepEqual(classify('docs/guide.png'), { kind: 'docs' });
  assert.deepEqual(classify('backend/api/README.md'), { kind: 'docs' });
});

test('new files join their neighbours, then the runtime owner by folder, otherwise they are not on the map', () => {
  const classify = createBoxResolver(unified);
  assert.equal(classify('backend/api/new.py').title, 'Backend service › Api');
  assert.equal(classify('backend/infra/new.py').title, 'Backend service › Infrastructure');
  assert.equal(classify('backend/other/new.py').title, 'Backend service');
  assert.equal(classify('frontend/x.ts').kind, 'box');
  assert.equal(classify('somewhere/else.py').kind, 'outside');
});
