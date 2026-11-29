'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Every message the map webview sends must reach the map tab; a missing case drops it silently.
test('the extension routes every unified-* message the map view sends', () => {
  const view = fs.readFileSync(path.join(__dirname, '../media/unified-view.js'), 'utf8');
  const extension = fs.readFileSync(path.join(__dirname, '../src/extension.cjs'), 'utf8');
  const sent = new Set([...view.matchAll(/send\('(unified-[a-z-]+)'/g)].map(match => match[1]));
  assert.ok(sent.has('unified-view-state'));
  const missing = [...sent].filter(type => !extension.includes(`case '${type}':`));
  assert.deepEqual(missing, []);
});

// And the other way: every message type the map tab posts must reach the view through map.js.
test('map.js forwards every unified-* message the map tab posts', () => {
  const tab = fs.readFileSync(path.join(__dirname, '../src/unified-tab.cjs'), 'utf8');
  const map = fs.readFileSync(path.join(__dirname, '../media/map.js'), 'utf8');
  const posted = new Set([...tab.matchAll(/type: '(unified[a-z-]*)'/g)].map(match => match[1]));
  assert.ok(posted.has('unified-journeys'));
  const missing = [...posted].filter(type => !map.includes(`'${type}'`));
  assert.deepEqual(missing, []);
});
