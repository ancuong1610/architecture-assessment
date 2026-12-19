'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { symbolDocs } = require('../src/symbol-docs.cjs');

test('Python: classes, methods and functions with multi-line signatures and docstrings', () => {
  const docs = symbolDocs('src/demohub.py', [
    '"""Module docstring."""',
    '',
    'class DemoHub:',
    '    """Hub facade. Talks to trains."""',
    '',
    '    def connect(self, address,',
    '                timeout=10):',
    '        """',
    '        Connect to the hub.',
    '',
    '        More details that are not the first line.',
    '        """',
    '        pass',
    '',
    '    async def refresh(self):',
    "        '''Refresh state.'''",
    '        pass',
    '',
    'def _helper(value):',
    '    """Hide details."""',
    '    return value',
    '',
    'def undocumented(x):',
    '    return x',
  ].join('\n'));
  assert.equal(docs.DemoHub, 'Hub facade.');
  assert.equal(docs['DemoHub.connect'], 'Connect to the hub.');
  assert.equal(docs['DemoHub.refresh'], 'Refresh state.');
  assert.equal(docs._helper, 'Hide details.');
  assert.equal(Object.hasOwn(docs, 'undocumented'), false, 'a def without a docstring is absent');
});

test('JS/TS: JSDoc on functions, classes, methods and const arrows', () => {
  const docs = symbolDocs('src/demohub.ts', [
    '/**',
    ' * Adds two numbers. Returns their sum.',
    ' * @param {number} a first',
    ' */',
    'export async function add(a, b) {',
    '  return a + b;',
    '}',
    '',
    '/** A demo hub. */',
    'export class DemoHub {',
    '  /**',
    '   * Connect to the hub.',
    '   * @param address the hub address',
    '   */',
    '  async connect(address) {',
    '    return address;',
    '  }',
    '',
    '  /**',
    '   * @param x only tags, no description',
    '   */',
    '  hidden(x) {',
    '    return x;',
    '  }',
    '}',
    '',
    '/** Builds a helper. */',
    'const makeHelper = (x) => x;',
    '',
    '/** Runs later. */',
    'const later = async (x) => x;',
  ].join('\n'));
  assert.equal(docs.add, 'Adds two numbers.');
  assert.equal(docs.DemoHub, 'A demo hub.');
  assert.equal(docs['DemoHub.connect'], 'Connect to the hub.');
  assert.equal(Object.hasOwn(docs, 'DemoHub.hidden'), false, '@param-only block gives nothing');
  assert.equal(docs.makeHelper, 'Builds a helper.');
  assert.equal(docs.later, 'Runs later.');
});

test('JSDoc blocks are only used when they sit directly before a declaration', () => {
  const docs = symbolDocs('src/a.js', [
    '/** Not attached to anything. */',
    'const value = 1;',
    '/** Far away. */',
    '',
    'const between = 2;',
    'function real() {}',
    '/** Trailing comment. */',
  ].join('\n'));
  assert.equal(Object.hasOwn(docs, 'real'), false);
  assert.deepEqual(docs, {});
  const attached = symbolDocs('src/a.js', '/** Still attached. */\n\n\nfunction yes() {}');
  assert.equal(attached.yes, 'Still attached.');
});

test('Long summaries are truncated to 140 characters with an ellipsis', () => {
  const long = 'word '.repeat(60).trim();
  const docs = symbolDocs('src/long.py', `def talk():\n    """${long}"""\n`);
  assert.equal(docs.talk.length, 140);
  assert.ok(docs.talk.endsWith('…'));
  assert.equal(docs.talk, long.slice(0, 139) + '…');
  assert.equal(docs.talk, docs.talk.replace(/\s+/g, ' ').trim());
});

test('Other languages return an empty object and inputs never throw', () => {
  assert.deepEqual(symbolDocs('README.md', '# Title'), {});
  assert.deepEqual(symbolDocs('src/main.go', 'package main'), {});
  assert.deepEqual(symbolDocs('src/a.py', null), {});
  assert.deepEqual(symbolDocs(undefined, undefined), {});
});
