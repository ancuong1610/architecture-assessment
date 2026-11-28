const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdown } = require('../media/markdown.js');

class Node {
  constructor(tag, className, text) {
    Object.assign(this, { tag, className, children: [] });
    if (text !== undefined) this.children.push(String(text));
  }
  append(...children) { this.children.push(...children); }
  set innerHTML(value) { throw new Error('innerHTML must not be used: ' + value); }
}
const make = (tag, className, text) => new Node(tag, className, text);
const shape = node => typeof node === 'string' ? node : { [node.tag]: node.children.map(shape) };
const render = text => renderMarkdown(text, make).map(shape);

test('renders paragraphs, bold, italic and code from the real Ask answer', () => {
  const nodes = render('**What the map does show:**\n- **Package dependencies:** `@cct/staff` uses *Mantine*\n- Second item\n\nA second paragraph\nwraps.');
  assert.deepEqual(nodes, [
    { p: [{ strong: ['What the map does show:'] }] },
    { ul: [
      { li: [{ strong: ['Package dependencies:'] }, ' ', { code: ['@cct/staff'] }, ' uses ', { em: ['Mantine'] }] },
      { li: ['Second item'] }
    ] },
    { p: ['A second paragraph wraps.'] }
  ]);
});

test('renders numbered lists and keeps unclosed markers literal', () => {
  assert.deepEqual(render('1. one\n2) two\n\n2*3 and **open'), [
    { ol: [{ li: ['one'] }, { li: ['two'] }] },
    { p: ['2*3 and **open'] }
  ]);
});

test('builds only text, never markup: HTML and links stay literal text', () => {
  const nodes = render('<img src=x onerror=alert(1)> [click](javascript:alert(1)) **<b>bold</b>**');
  assert.deepEqual(nodes, [{ p: ['<img src=x onerror=alert(1)> [click](javascript:alert(1)) ', { strong: ['<b>bold</b>'] }] }]);
  const tags = new Set();
  (function walk(node) { if (typeof node !== 'string') { tags.add(node.tag); node.children.forEach(walk); } })({ tag: 'root', children: renderMarkdown('<a href="x">y</a> [z](http://e)', make) });
  assert.deepEqual([...tags].sort(), ['p', 'root']);
});

test('empty and non-string input renders nothing', () => {
  assert.deepEqual(render(''), []);
  assert.deepEqual(render(undefined), []);
});
