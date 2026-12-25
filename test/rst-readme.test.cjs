'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { rstToMarkdown } = require('../src/rst.cjs');
const { loadReadmeLead } = require('../src/unified-tab.cjs');
const { readiness } = require('../src/readiness.cjs');

const RST = ['=====', 'Sample', '=====', '', '.. image:: https://example.test/badge.svg', '    :target: https://example.test',
  '    :alt: Build', '', '.. container::', '', '    .. image:: logo.png', '        :alt: Logo', '',
  'Sample is a small client that talks to a `demo hub <https://example.test>`_ over ``TCP``.', '',
  'Features', '--------', '', '* one', ...Array.from({ length: 20 }, (_, i) => `Line ${i} of the guide.`)].join('\n');

async function repo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rst-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'README.rst'), RST);
  return root;
}

test('reStructuredText becomes plain Markdown: titles as headings, directives gone, links and literals as text', () => {
  const text = rstToMarkdown(RST);
  assert.match(text, /^# Sample$/m);
  assert.match(text, /^# Features$/m);
  assert.doesNotMatch(text, /badge|logo\.png|:alt:|^=+$|^-+$/m);
  assert.match(text, /talks to a demo hub over TCP\./);
});

test('a README.rst gives the project description', async t => {
  assert.equal(await loadReadmeLead(await repo(t)), 'Sample is a small client that talks to a demo hub over TCP.');
});

test('a README.rst counts as documentation for readiness', async t => {
  const report = await readiness(await repo(t));
  const docs = report.layers.find(layer => layer.id === 'docs');
  assert.equal(docs.evidence.intentDocs, 1);
  assert.notEqual(docs.status, 'missing');
});
