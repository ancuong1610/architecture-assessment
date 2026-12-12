'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseArguments, runBaseline } = require('../scripts/baseline/run-baseline.cjs');

test('arguments need a repository, an output folder and an engine checkout', () => {
  assert.deepEqual(parseArguments(['repo', 'out', '--engine', 'fork']),
    { repo: path.resolve('repo'), outDir: path.resolve('out'), engine: path.resolve('fork') });
  assert.throws(() => parseArguments(['repo', 'out']), /Usage/);
  assert.throws(() => parseArguments(['repo', '--engine', 'fork']), /Usage/);
});

test('the baseline runs the fork without an LLM in safe static mode and copies analysis.json to the output folder', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'run-baseline-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const calls = [];
  const target = await runBaseline({ repo: '/repo', outDir: path.join(base, 'nested/out'), engine: '/fork' }, {
    validate: async engine => calls.push(['validate', engine]),
    run: async (repo, options) => {
      calls.push(['run', repo, options.engine, options.llm, options.safeStatic]);
      await fs.writeFile(path.join(options.outputDir, 'analysis.json'), '{"ok":true}');
    }
  });
  assert.deepEqual(calls, [['validate', '/fork'], ['run', '/repo', '/fork', 'none', true]]);
  assert.equal(target, path.join(base, 'nested/out/analysis.json'));
  assert.equal(await fs.readFile(target, 'utf8'), '{"ok":true}');
});
