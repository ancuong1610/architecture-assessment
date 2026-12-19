'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { detectLayers } = require('../src/layers.cjs');

const SAMPLELIB = path.join(__dirname, 'fixtures', 'samplelib', '.codeboarding', 'analysis.json');
const LAYERED = path.join(__dirname, 'fixtures', 'layered');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function layeredSources() {
  return new Map(['frontend/App.jsx', 'frontend/main.jsx', 'server/app.js', 'server/routes.js', 'data/client.js', 'data/store.js']
    .map(file => [file, fs.readFileSync(path.join(LAYERED, file), 'utf8')]));
}

test('detectLayers returns no bands for SampleLib', () => {
  assert.equal(detectLayers({ analysis: readJson(SAMPLELIB) }), null);
});

test('detectLayers finds React, Express, and Prisma bands from analysis imports', () => {
  const result = detectLayers({ analysis: readJson(path.join(LAYERED, '.codeboarding', 'analysis.json')) });
  assert.deepEqual(result.bands.map(({ id }) => id), ['frontend', 'backend', 'data']);
  assert.deepEqual(result.bands.map(({ label }) => label), ['Frontend', 'Backend', 'Data']);
  assert.equal(result.byFile['frontend/App.jsx'], 'frontend');
  assert.equal(result.byFile['server/app.js'], 'backend');
  assert.equal(result.byFile['data/client.js'], 'data');
});

test('detectLayers scans Python and JavaScript imports when an old analysis has no imports', () => {
  const analysis = readJson(path.join(LAYERED, '.codeboarding', 'analysis.json'));
  for (const entry of Object.values(analysis.files)) delete entry.imports;
  analysis.files['server/app.js'].source = "const express = require('express');";
  const result = detectLayers({ analysis, sources: layeredSources() });
  assert.deepEqual(result.bands.map(({ id }) => id), ['frontend', 'backend', 'data']);
  assert.equal(result.byFile['data/store.js'], 'data');
});

test('detectLayers requires two layers with at least fifteen percent of files each', () => {
  const analysis = { files: {
    'app.jsx': { imports: ['react'] },
    'server.js': { imports: ['express'] },
    'db.js': { imports: ['prisma'] },
    'README.js': {}
  } };
  assert.deepEqual(detectLayers({ analysis }).bands.map(({ id }) => id), ['frontend', 'backend', 'data']);
  analysis.files['extra.js'] = {};
  analysis.files['more.js'] = {};
  analysis.files['last.js'] = {};
  assert.equal(detectLayers({ analysis }), null);
});

test('layers module exposes a browser global', () => {
  const context = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'layers.cjs'), 'utf8'), context);
  assert.equal(typeof context.Layers.detectLayers, 'function');
});

test('detectLayers reads the engine imports object ({internal, external, external_stdlib})', () => {
  const { detectLayers } = require('../src/layers.cjs');
  const files = {};
  for (let i = 0; i < 4; i += 1) files[`web/c${i}.tsx`] = { imports: { internal: [], external: ['react'], external_stdlib: [] } };
  for (let i = 0; i < 4; i += 1) files[`api/s${i}.py`] = { imports: { internal: [], external: ['fastapi'], external_stdlib: ['json'] } };
  const result = detectLayers({ analysis: { files }, sources: new Map() });
  assert.ok(result, 'bands found');
  assert.deepEqual(result.bands.map(band => band.id).sort(), ['backend', 'frontend']);
});

test('detectLayers lets unclassified files join the clear majority layer of their top folder', () => {
  const { detectLayers } = require('../src/layers.cjs');
  const files = {};
  for (let i = 0; i < 6; i += 1) files[`frontend/c${i}.tsx`] = { imports: { internal: [], external: ['react'], external_stdlib: [] } };
  files['backend/main.py'] = { imports: { internal: [], external: ['fastapi'], external_stdlib: [] } };
  for (let i = 0; i < 6; i += 1) files[`backend/m${i}.py`] = { imports: { internal: [], external: ['pydantic'], external_stdlib: [] } };
  const result = detectLayers({ analysis: { files }, sources: new Map() });
  assert.ok(result, 'bands found');
  assert.equal(result.byFile['backend/m3.py'], 'backend');
  assert.equal(result.byFile['frontend/c1.tsx'], 'frontend');
});
