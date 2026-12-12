#!/usr/bin/env node
'use strict';

// Thesis baseline: run the CodeBoarding fork (no LLM, safe static) on a repository and copy its analysis.json
// next to the native engine's output for comparison. Not part of the extension and not shipped in the vsix.
//
//   node scripts/baseline/run-baseline.cjs <repo> <outDir> --engine <fork checkout>

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCodeBoarding, validateEngine } = require('./cb-engine.cjs');

function parseArguments(argv) {
  const positional = [];
  let engine;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--engine') engine = argv[++index];
    else positional.push(argv[index]);
  }
  if (positional.length !== 2 || !engine) {
    throw new Error('Usage: run-baseline.cjs <repo> <outDir> --engine <fork checkout>');
  }
  return { repo: path.resolve(positional[0]), outDir: path.resolve(positional[1]), engine: path.resolve(engine) };
}

async function runBaseline({ repo, outDir, engine }, { run = runCodeBoarding, validate = validateEngine, onProgress } = {}) {
  await validate(engine);
  const staging = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'baseline-'));
  try {
    await run(repo, { engine, llm: 'none', safeStatic: true, outputDir: staging, onProgress });
    await fs.mkdir(outDir, { recursive: true });
    const target = path.join(outDir, 'analysis.json');
    await fs.copyFile(path.join(staging, 'analysis.json'), target);
    return target;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

if (require.main === module) {
  (async () => {
    const target = await runBaseline(parseArguments(process.argv.slice(2)), { onProgress: line => process.stderr.write(line + '\n') });
    console.log(target);
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArguments, runBaseline };
