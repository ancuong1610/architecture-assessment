'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { modelAt } = require('./model-at.cjs');
const { forecastInput } = require('./forecast-input.cjs');
const { baselineForecast } = require('./forecast-baseline.cjs');
const { llmForecast } = require('./forecast-llm.cjs');
const { checkForecast } = require('./forecast-check.cjs');
const { writeBranchArtifact, readBranchArtifact } = require('./branch-summary.cjs');

const FOLDER = '.architecture-assessment/forecasts';
const METHODS = ['baseline', 'llm'];

const forecastKey = (base, head, method, branch) => crypto.createHash('sha256').update(JSON.stringify([base, head, method, branch ?? null])).digest('hex');
const fileFor = (base, head, method, branch) => `${FOLDER}/${forecastKey(base, head, method, branch)}.json`;

// Forecasts a branch from its docs and tests (never its code) and stores the checked result.
async function runForecast(root, { base, head, method, run, branch, signal }) {
  if (!METHODS.includes(method)) throw new Error('Choose the baseline or llm forecast method.');
  const input = await forecastInput(root, { base, head, signal });
  signal?.throwIfAborted();
  // Base descriptions only: the checked-out map may already describe the branch.
  const model = await modelAt(root, input.base, { describeFromWorkspace: false, signal });
  signal?.throwIfAborted();
  let raw;
  let tokens;
  if (method === 'baseline') raw = baselineForecast(input, model);
  else {
    if (typeof run !== 'function') throw new Error('The LLM forecast needs an engine.');
    const [result] = await llmForecast(input, model, { run, runs: 1 });
    signal?.throwIfAborted();
    if (!result.ok) throw new Error(result.error ?? 'The engine returned no forecast.');
    raw = result.raw;
    tokens = result.tokens;
  }
  const { boxes, arrows, dropped } = checkForecast(raw, { model, input });
  const record = { base: input.base, head: input.head, method, ...(branch ? { branch } : {}), createdAt: new Date().toISOString(),
    forecast: { boxes, arrows }, dropped, ...(tokens === undefined ? {} : { tokens }),
    ...(input.skipped ? { skipped: input.skipped } : {}), ...(input.reason ? { reason: input.reason } : {}) };
  signal?.throwIfAborted();
  await writeBranchArtifact(root, fileFor(input.base, input.head, method, branch), record);
  return record;
}

const readForecast = (root, { base, head, method, branch }) => readBranchArtifact(root, fileFor(base, head, method, branch));

// The newest stored forecast of a branch; stale when the branch head is no longer the head it was made for.
async function latestForecast(root, { branch, head }) {
  const names = await fs.readdir(path.join(root, FOLDER)).catch(() => []);
  const records = [];
  for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort()) {
    const record = await readBranchArtifact(root, `${FOLDER}/${name}`);
    if (record && record.branch === branch && typeof record.head === 'string') records.push(record);
  }
  records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const record = records[0];
  return record && { record, stale: record.head !== head };
}

module.exports = { forecastKey, runForecast, readForecast, latestForecast };
