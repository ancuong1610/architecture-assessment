'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { forecastPrompt, parseForecast, llmForecast } = require('../src/forecast-llm.cjs');
const { baselineForecast } = require('../src/forecast-baseline.cjs');

const model = {
  nodes: [
    { id: 'box:.', level: 0, title: 'repo', children: ['box:api'], code: ['api/a.js', 'api/deep/x.js'] },
    { id: 'box:api', level: 1, title: 'API', children: ['box:api/deep'], code: ['api/a.js', 'api/deep/x.js'] },
    { id: 'box:web', level: 1, title: 'Web', children: [], code: ['web/a.js'] },
    { id: 'box:api/deep', level: 2, title: 'Deep', children: [], code: ['api/deep/x.js'] }
  ],
  edges: [{ from: 'box:api', to: 'box:web', kind: 'http' }]
};
const input = {
  base: 'b', head: 'h',
  docs: [{ path: 'docs/a.md', status: 'M', added: [{ line: 7, text: 'The billing service charges cards.' }] }],
  tests: [{ path: 'tests/a.test.js', status: 'A', added: [{ line: 1, text: "import a from '../api/a'" }], imports: ['../api/a'] }],
  code: [{ path: 'src/secret.js', added: [{ line: 1, text: 'LEAKED_CODE_LINE' }] }]
};
const good = { boxes: [{ id: 'box:api', status: 'changed', evidence: [{ file: 'tests/a.test.js', line: 1 }], reason: 'x' }], arrows: [] };

test('the prompt carries the map, the docs and test lines with file:line, the hints and no code line', () => {
  const prompt = forecastPrompt(input, model, baselineForecast(input, model));
  assert.match(prompt, /tests\/a\.test\.js:1/);
  assert.match(prompt, /docs\/a\.md:7/);
  assert.ok(prompt.includes("import a from '../api/a'"));
  assert.ok(prompt.includes('The billing service charges cards.'));
  assert.ok(prompt.includes('box:api'));
  assert.ok(!prompt.includes('box:api/deep'), 'level 2 boxes stay out of the map');
  assert.ok(prompt.includes('box:api') && prompt.includes('box:web'), 'base edges are listed');
  assert.ok(!prompt.includes('LEAKED_CODE_LINE'));
  assert.match(prompt, /never invent box ids/i);
  assert.match(prompt, /evidence/i);
});

test('parseForecast accepts bare, fenced and prose-wrapped JSON and nothing else', () => {
  const text = JSON.stringify(good);
  assert.deepEqual(parseForecast(text), good);
  assert.deepEqual(parseForecast('```json\n' + text + '\n```'), good);
  assert.deepEqual(parseForecast('Here is the forecast: ' + text + ' Hope that helps {not json}'), good);
  assert.deepEqual(parseForecast('noise {"a": "}" , "boxes": []} tail').boxes, []);
  assert.equal(parseForecast('no json at all'), null);
  assert.equal(parseForecast('{ broken'), null);
  assert.equal(parseForecast('[1,2]'), null);
  assert.equal(parseForecast(undefined), null);
});

test('llmForecast records unparseable and failing runs without throwing', async () => {
  const garbage = await llmForecast(input, model, { run: async () => ({ text: 'sorry, I cannot' }) });
  assert.equal(garbage.length, 1);
  assert.equal(garbage[0].ok, false);
  assert.equal(garbage[0].raw, null);
  assert.equal(typeof garbage[0].seconds, 'number');
  const thrown = await llmForecast(input, model, { run: async () => { throw new Error('engine down'); } });
  assert.equal(thrown[0].ok, false);
  assert.match(thrown[0].error, /engine down/);
});

test('llmForecast runs the engine the requested number of times and keeps tokens', async () => {
  const prompts = [];
  const results = await llmForecast(input, model, { runs: 3, run: async prompt => {
    prompts.push(prompt);
    return { text: '```json\n' + JSON.stringify(good) + '\n```', tokens: 42 };
  } });
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts).size, 1);
  assert.deepEqual(results.map(result => [result.ok, result.tokens]), [[true, 42], [true, 42], [true, 42]]);
  assert.deepEqual(results[0].raw, good);
});

test('parseForecast prefers an object with boxes or arrows over earlier fenced or prose objects', () => {
  const text = JSON.stringify(good);
  const fenced = '```json\n{"example": 1}\n```\nand then\n```json\n' + text + '\n```';
  assert.deepEqual(parseForecast(fenced), good);
  assert.deepEqual(parseForecast('first {"note": "x"} then ' + text), good);
  assert.deepEqual(parseForecast('{"only": "plain"} nothing else'), { only: 'plain' });
});

test('the prompt caps its material at about 60,000 characters and says so', () => {
  const lines = Array.from({ length: 400 }, (_, i) => ({ line: i + 1, text: 'x'.repeat(200) + i }));
  const big = { base: 'b', head: 'h', docs: Array.from({ length: 6 }, (_, i) => ({ path: `docs/${i}.md`, status: 'A', added: lines })),
    tests: [{ path: 'tests/a.test.js', status: 'A', added: [{ line: 1, text: 'KEEP_THIS_TEST_LINE' }], imports: [] }] };
  const prompt = forecastPrompt(big, model, baselineForecast(big, model));
  assert.ok(prompt.length < 75000, String(prompt.length));
  assert.match(prompt, /truncated/i);
  assert.equal(prompt, forecastPrompt(big, model, baselineForecast(big, model)));
});

test('forecastSchema is strict (every property required, no extra properties) so Codex --output-schema accepts it', () => {
  const { forecastSchema } = require('../src/forecast-llm.cjs');
  const objects = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object' && !objects.includes(node)) objects.push(node);
    for (const value of Object.values(node)) walk(value);
  };
  walk(forecastSchema);
  assert.equal(objects.length, 4);
  for (const object of objects) {
    assert.equal(object.additionalProperties, false);
    assert.deepEqual([...object.required].sort(), Object.keys(object.properties).sort());
  }
});
