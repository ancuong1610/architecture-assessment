const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '../media/unified.css'), 'utf8');

// The side panels can leave the canvas narrow in a wide window, so these follow the canvas width, not the window's.
test('a narrow canvas stacks the step-through above its diagram and lifts the legend above the search bar', () => {
  assert.match(css, /\.unified-viewport\s*\{[^}]*container:\s*canvas\s*\/\s*inline-size/);
  const narrow = css.slice(css.indexOf('@container canvas (max-width: 760px)'));
  assert.match(narrow, /\.unified-step-split\s*\{[^}]*flex-direction:\s*column/);
  assert.match(narrow, /\.unified-legend-dock\s*\{[^}]*inset-block-end:\s*64px/);
});
