#!/usr/bin/env node
const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { readJson, snapshot } = require('../src/snapshot.cjs');
const { historyFrame } = require('../src/architecture-history.cjs');
const { historyFingerprint, publishFocus } = require('../src/visual-focus.cjs');
const { runUpstream } = require('../src/upstream.cjs');
const { renderBoardingDocs } = require('../src/boarding-docs.cjs');
const { reviewMarkdown } = require('../src/slice-review.cjs');
const { checkAnchoredClaims } = require('../src/intent.cjs');

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function runTurn([action, directory, ...options]) {
  const { beginTurn, endTurn, recordTouched } = require('../src/turns.cjs');
  const actions = new Map([['begin', beginTurn], ['end', endTurn], ['touch', recordTouched]]);
  if (!actions.has(action) || !directory || directory.startsWith('--')) {
    throw new Error('Use turn begin|end|touch <folder> --session <session> [--index <index>] [--path <file>].');
  }
  const flags = new Map();
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = options.slice(index, index + 2);
    if (!['--session', '--index', '--path'].includes(flag) || !value || flags.has(flag)) {
      throw new Error('Unexpected turn option: ' + flag);
    }
    flags.set(flag, value);
  }
  const index = flags.get('--index');
  if (index !== undefined && !/^\d+$/.test(index)) throw new Error('Pass a non-negative turn index.');
  if (flags.has('--path') !== (action === 'touch')) throw new Error('Pass --path for turn touch only.');
  const result = await actions.get(action)(directory, flags.get('--session'),
    index === undefined ? undefined : Number(index), flags.get('--path'));
  if (action === 'end') {
    const { hashes, intent, ...changeSet } = result;
    print(changeSet);
  } else print(result);
}

async function runExtract(directory, options) {
  if (!directory) throw new Error('Pass a repository folder to extract claims from.');
  const names = new Map([['--engine', 'engine'], ['--executable', 'executable'], ['--model', 'model'],
    ['--docs', 'docs'], ['--max-docs', 'maxDocuments'], ['--max-claims', 'maxClaims'], ['--concurrency', 'concurrency'],
    ['--output', 'output'], ['--timeout', 'timeoutMs']]);
  const settings = {};
  for (let index = 0; index < options.length; index++) {
    const flag = options[index];
    if (flag === '--dry-run') {
      settings.dryRun = true;
      continue;
    }
    if (flag === '--per-document' || flag === '--single-call') {
      settings.perDocument = flag === '--per-document';
      continue;
    }
    const name = names.get(flag);
    if (!name) throw new Error('Unexpected extract option: ' + flag);
    const value = options[++index];
    if (!value || value.startsWith('--')) throw new Error('Pass a value for ' + flag + '.');
    if (name === 'maxClaims' && !/^\d+$/.test(value)) throw new Error('Max claims must be an integer from 1 to 1000.');
    if (name === 'concurrency' && !/^\d+$/.test(value)) throw new Error('Concurrency must be an integer from 1 to 4.');
    if (name === 'timeoutMs' && !/^\d+$/.test(value)) throw new Error('Pass the engine time limit in whole seconds (1..1800).');
    if (name === 'timeoutMs') settings[name] = Number(value) * 1000;
    else if (name === 'maxClaims' || name === 'concurrency' || name === 'maxDocuments') {
      if (!/^\d+$/.test(value)) throw new Error('Pass a whole number for ' + flag + '.');
      settings[name] = Number(value);
    }
    else if (name === 'docs') settings[name] = value.split(',');
    else settings[name] = value;
  }
  if (settings.engine && !['codex', 'claude'].includes(settings.engine)) throw new Error('Choose the codex or claude engine.');
  const { extractClaims } = require('../src/extract.cjs');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const result = await extractClaims(directory, { ...settings, signal: controller.signal,
      onEngineStart(engine, documents) {
        const paths = documents.map(({ doc }) => JSON.stringify(doc)).join(', ');
        process.stderr.write(`Extracting with ${engine}: ${paths || '(no documents)'}\n`);
      }
    });
    const { output, generated: { report, documents } } = result;
    print(settings.dryRun ? result : { output, report, documents });
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

async function runModel(directory, options) {
  if (!directory) throw new Error('Pass a repository folder to build an architecture model.');
  const settings = { llm: true };
  for (let index = 0; index < options.length; index++) {
    const flag = options[index];
    if (flag === '--no-llm') settings.llm = false;
    else if (flag === '--dry-run') settings.dryRun = true;
    else if (flag === '--engine' || flag === '--executable') {
      const value = options[++index];
      if (!value || value.startsWith('--')) throw new Error('Pass a value for ' + flag + '.');
      settings[flag.slice(2)] = value;
    } else throw new Error('Unexpected model option: ' + flag);
  }
  if (settings.engine && !['codex', 'claude'].includes(settings.engine)) throw new Error('Choose the codex or claude engine.');
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Select a repository directory.');
  const { buildSystemModel } = require('../src/architect.cjs');
  const { MODEL_PATH } = require('../src/system-model.cjs');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const { model, report } = await buildSystemModel(root, { ...settings, signal: controller.signal,
      onConsent({ engine, requests }) {
        process.stderr.write(`Building with ${engine} (${requests} ${requests === 1 ? 'request' : 'requests'})\n`);
        return true;
      }
    });
    const levels = model.nodes.filter(node => node.level === 0).map(({ title, kind }) => ({ title, kind }));
    print({ output: path.join(root, MODEL_PATH), report, levels });
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

async function runStructure(directory, options) {
  if (!directory) throw new Error('Pass a repository folder.');
  const json = options.includes('--json');
  const full = options.includes('--full');
  const unexpected = options.find(option => option !== '--json' && option !== '--full');
  if (unexpected) throw new Error('Unexpected structure option: ' + unexpected);
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Select a repository directory.');
  const { runNativeEngine, GENERATOR } = require('../src/engine/index.cjs');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const { stats, health, update } = await runNativeEngine(root, { full, signal: controller.signal, onProgress: status => process.stderr.write(status + '\n') });
    if (json) print({ generator: GENERATOR, stats, health: health.score, update });
    else process.stdout.write(`${GENERATOR}: ${stats.boxes} boxes, ${stats.files} files, ${stats.edges} edges, ` +
      `${stats.unresolvedCalls} unresolved calls, ${stats.ms} ms, Health ${health.score ?? 'not available'}\n`);
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

const SKIP_COPY = new Map([
  ['not analysed: Python interpreter not found', 'Python was not found — install Python 3 to include them'],
  ['not analysed: Python parse failure', 'could not be parsed'],
  ['not analysed: unreadable', 'could not be read'],
  ['not analysed: not parsed', 'no analyser could read them']
]);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function healthMarkdown(report) {
  const c = report.counts;
  const findings = Object.entries(report.files).flatMap(([file, f]) => f.findings.map(x => ({ file, ...x })))
    .sort((a, b) => (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const lines = [report.score === null ? 'Health not available: no file was analysed' : `Health ${report.score} out of 100`,
    `${plural(c.long, 'long function', 'long functions')}, ${plural(c.cycles, 'circular dependency', 'circular dependencies')}, ` +
    `${c.unused} possibly unused, ${plural(c.imports, 'unused import', 'unused imports')}`];
  const reasons = Object.entries(report.skippedReasons ?? {});
  const known = reasons.reduce((sum, [, n]) => sum + n, 0);
  const unknown = (report.skipped?.length ?? 0) - known;
  for (const [reason, n] of reasons.sort()) {
    lines.push(`Not analysed: ${plural(n, 'file', 'files')} (${SKIP_COPY.get(reason) ?? 'no analyser for ' + reason.replace(/^not analysed: /, '') + ' yet'})`);
  }
  if (unknown > 0) lines.push(`Not analysed: ${plural(unknown, 'file', 'files')} (reason not recorded)`);
  if (report.skipped?.length) lines.push('The score covers only the analysed files.');
  if (findings.length) lines.push('', `Top ${Math.min(20, findings.length)} of ${findings.length} findings:`);
  for (const f of findings.slice(0, 20)) lines.push(`- ${f.file}:${f.line} ${f.text}`);
  return lines.join('\n') + '\n';
}

async function runHealth(directory, options) {
  if (!directory) throw new Error('Pass a repository folder.');
  let format = 'markdown';
  for (let index = 0; index < options.length; index += 2) {
    if (options[index] !== '--format' || !['markdown', 'json'].includes(options[index + 1])) {
      throw new Error('Use health [folder] [--format markdown|json].');
    }
    format = options[index + 1];
  }
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Select a repository directory.');
  const { runNativeEngine } = require('../src/engine/index.cjs');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  // A map another engine wrote (CodeBoarding) is never replaced: the health is computed in a private temp folder.
  const existing = await fs.readFile(path.join(root, '.codeboarding', 'analysis.json'), 'utf8').then(JSON.parse)
    .catch(error => (error.code === 'ENOENT' ? null : {})); // unreadable or not JSON: treated as another engine's
  const generator = existing?.metadata?.generator;
  const foreign = existing !== null && !(typeof generator === 'string' && generator.startsWith('alpha-native@'));
  const temp = foreign ? await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'assessment-health-')) : undefined;
  try {
    const { health } = await runNativeEngine(root, { signal: controller.signal, ...(temp && { outputDir: temp }) });
    if (foreign) {
      process.stderr.write('Health computed in a temporary folder and not written to the repository: ' +
        '.codeboarding/analysis.json was made by another engine (CodeBoarding) and is left as it is.\n');
    }
    if (format === 'json') print(health);
    else process.stdout.write(healthMarkdown(health));
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true });
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

async function runPrReport(directory, options) {
  const settings = {};
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = options.slice(index, index + 2);
    const name = { '--base': 'base', '--head': 'head', '--output': 'output' }[flag];
    if (!name || !value || value.startsWith('--') || Object.hasOwn(settings, name)) {
      throw new Error('Use pr-report [folder] --base <ref> [--head <ref>] [--output <file>].');
    }
    settings[name] = value;
  }
  if (!settings.base) throw new Error('Pass --base <ref>, the commit or branch the pull request starts from.');
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Select a repository directory.');
  const { prReport } = require('../src/pr-report.cjs');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const markdown = await prReport(root, { base: settings.base, head: settings.head, signal: controller.signal,
      onProgress: status => process.stderr.write(status + '\n') });
    if (!settings.output) process.stdout.write(markdown);
    else {
      const file = path.resolve(settings.output);
      // O_NOFOLLOW makes the open itself refuse a symlink, with no gap between a check and the write.
      const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o644)
        .catch(error => { throw error.code === 'ELOOP' ? new Error('Choose a regular file for --output, not a symlink.') : error; });
      try { await handle.writeFile(markdown); } finally { await handle.close(); }
      process.stderr.write(`Wrote ${file}\n`);
    }
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

async function runReadiness(directory, options) {
  const json = options.includes('--json');
  const unexpected = options.find(option => option !== '--json');
  if (unexpected) throw new Error('Unexpected readiness option: ' + unexpected);
  const root = await fs.realpath(path.resolve(directory ?? '.'));
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Select a repository directory.');
  const { readiness } = require('../src/readiness.cjs');
  const report = await readiness(root);
  if (json) {
    print(report);
    return;
  }
  const mark = { ok: '\u2713', thin: '~', missing: '\u2717' };
  const short = { code: 'Code', docs: 'Docs', tests: 'Tests' };
  const summary = report.layers.map(layer => `${short[layer.id] ?? layer.label} ${mark[layer.status] ?? '?'}`).join(' \u00b7 ');
  const lines = [`Readiness: ${summary} (${report.outcome})`];
  for (const layer of report.layers) {
    lines.push(`- ${layer.label}: ${layer.status}${layer.status === 'ok' ? '' : ` — ${layer.hint}`}`);
  }
  if (report.readingOrder.length) {
    lines.push('Read first: ' + report.readingOrder.slice(0, 8).map(item => `${item.file} (${item.kind})`).join(', '));
  }
  process.stdout.write(lines.join('\n') + '\n');
}

async function main(args) {
  const [command, ...options] = args;
  if (['turn', 'serve', 'model', 'pr-report'].includes(command)) {
    // Analysis of local Git objects must not trigger a partial-clone fetch.
    Object.assign(process.env, { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' });
  }
  if (command === 'turn') return runTurn(options);
  if (command === 'serve') {
    if (options.length !== 1 || options[0].startsWith('--')) throw new Error('Use serve <folder>.');
    const root = await fs.realpath(options[0]);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('Select a repository directory.');
    return require('../src/mcp.cjs').serve(root);
  }
  const directory = options[0]?.startsWith('--') ? undefined : options.shift();
  if (!command || ['--help', '-h'].includes(command)) {
    process.stdout.write('architecture-assessment snapshot [folder] [--base ref] [--python path] [--codeboarding analysis.json | --revision sha [--parent sha]]\n' +
      'architecture-assessment intent <folder> --claims <file.json> [--python path]\n' +
      'architecture-assessment extract <folder> [--engine codex|claude] [--executable path] [--model m] [--docs a.md,b.md | --max-docs n (default 15)] [--per-document|--single-call] [--max-claims n (1..1000, default 400)] [--concurrency n (1..4, default 3)] [--timeout seconds (default 600)] [--output file] [--dry-run]\n' +
      'architecture-assessment structure <folder> [--json] [--full]\n' +
      'architecture-assessment health [folder] [--format markdown|json]\n' +
      'architecture-assessment readiness [folder] [--json]\n' +
      'architecture-assessment pr-report [folder] --base <ref> [--head <ref>] [--output <file>]\n' +
      'architecture-assessment model <repo> [--engine codex|claude] [--executable path] [--no-llm] [--dry-run]\n' +
      'architecture-assessment review [folder] [--base ref] [--format markdown|json] [--python path]\n' +
      'architecture-assessment render <analysis.json> --output-dir <parent-folder> [--format md|html|mdx|rst] [--executable path]\n' +
      'architecture-assessment upstream [folder] [--executable path] [--local-model model] [--depth-cap n]\n' +
      'architecture-assessment focus <folder> <draft.json> [--base ref] [--python path] [--codeboarding analysis.json | --revision sha [--parent sha]]\n' +
      'architecture-assessment turn begin|end|touch <folder> --session <session> [--index <index>] [--path <file>]\n' +
      'architecture-assessment serve <folder>\n');
    return;
  }
  if (command === 'extract') return runExtract(directory, options);
  if (command === 'model') return runModel(directory, options);
  if (command === 'structure') return runStructure(directory, options);
  if (command === 'health') return runHealth(directory ?? '.', options);
  if (command === 'readiness') return runReadiness(directory ?? '.', options);
  if (command === 'pr-report') return runPrReport(directory ?? '.', options);
  if (!['snapshot', 'focus', 'upstream', 'review', 'render', 'intent'].includes(command)) {
    throw new Error('Unknown command. Run architecture-assessment --help.');
  }

  let base;
  let revision;
  let parent;
  let importFile;
  let executable;
  let localModel;
  let depthCap;
  let outputDirectory;
  let claimsFile;
  let python;
  let format = command === 'render' ? 'md' : 'markdown';
  const draft = command === 'focus' ? options.shift() : undefined;
  if (command === 'focus' && !draft) throw new Error('Pass a focus draft JSON file.');
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = options.slice(index, index + 2);
    if (flag === '--base' && value && ['snapshot', 'review', 'focus'].includes(command)) base = value;
    else if (flag === '--revision' && value && ['snapshot', 'focus'].includes(command)) revision = value;
    else if (flag === '--parent' && value && ['snapshot', 'focus'].includes(command)) parent = value;
    else if (flag === '--format' && ['markdown', 'json'].includes(value) && command === 'review') format = value;
    else if (flag === '--format' && ['md', 'html', 'mdx', 'rst'].includes(value) && command === 'render') format = value;
    else if (flag === '--output-dir' && value && command === 'render') outputDirectory = value;
    else if (flag === '--claims' && value && command === 'intent') claimsFile = value;
    else if (flag === '--python' && value && ['snapshot', 'intent', 'review', 'focus'].includes(command)) python = value;
    else if (flag === '--codeboarding' && value && ['snapshot', 'focus'].includes(command)) importFile = path.resolve(value);
    else if (flag === '--executable' && value && ['upstream', 'render'].includes(command)) executable = value;
    else if (flag === '--local-model' && value && command === 'upstream') localModel = value;
    else if (flag === '--depth-cap' && value && command === 'upstream') depthCap = Number(value);
    else throw new Error('Unexpected option: ' + flag);
  }
  if (command === 'render') {
    if (!directory || !outputDirectory) throw new Error('Pass an analysis.json file and an existing output parent folder.');
    print(await renderBoardingDocs(directory, outputDirectory, { format, executable }));
    return;
  }
  let claims;
  if (command === 'intent') {
    if (!directory || !claimsFile) throw new Error('Pass a repository folder and --claims <file.json>.');
    try {
      const document = await readJson(await fs.realpath(claimsFile));
      if (!Array.isArray(document?.claims)) throw new Error('Expected a top-level claims array.');
      if (document.claims.some(claim => typeof claim?.id !== 'string')) throw new Error('Each claim needs a string id.');
      claims = document.claims;
    } catch (error) {
      process.stderr.write('Alpha Architecture: Invalid claims file. ' + error.message + '\n');
      process.exitCode = 2;
      return;
    }
  }
  const root = await fs.realpath(path.resolve(directory ?? '.'));
  if (command === 'upstream') {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const { analysis } = await runUpstream(root, {
        executable, localModel, depthCap, signal: controller.signal,
        onOutput: status => process.stderr.write(status + '\n')
      });
      print(analysis);
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
    return;
  }
  if (revision && importFile) throw new Error('Choose a Git revision or an imported CodeBoarding analysis.');
  if (parent && (!revision || base)) throw new Error('Use --parent with --revision and without --base.');
  const graph = revision ? await historyFrame(root, revision, parent ?? base, parent ? 'parent' : undefined, { python }) :
    await snapshot(root, { base, importFile, python, includeReview: command === 'review', loadFocus: command === 'snapshot' });
  if (command === 'intent') {
    const repositoryFiles = await require('../src/analyze.cjs').repositoryFiles(root);
    const statuses = await checkAnchoredClaims(root, graph, claims, { repositoryFiles });
    const summary = {};
    for (const { value } of statuses) summary[value] = (summary[value] ?? 0) + 1;
    print({ statuses, summary });
    return;
  }
  if (command === 'review') {
    if (!graph.review?.baseCommit) throw new Error('A committed Git baseline is required for a review.');
    if (format === 'json') print(graph.review);
    else process.stdout.write(reviewMarkdown(graph.review));
    return;
  }
  if (command === 'snapshot') {
    if (graph.history) {
      const { baseline, ...visible } = graph;
      print({ ...visible, fingerprint: historyFingerprint(graph) });
    } else print(graph);
    return;
  }
  print(await publishFocus(root, graph, draft));
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write('Alpha Architecture: ' + error.message + '\n');
  process.exitCode = 1;
});
