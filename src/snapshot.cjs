const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;

const exec = promisify(execFile);
const INTENT = '.architecture-assessment/requirements.json';
const VIEW = '.architecture-assessment/view.json';
const HISTORY_VIEW = '.architecture-assessment/history-view.json';
const SELECTION = '.architecture-assessment/selection.json';
const MAX_JSON = 32 * 1024 * 1024;

function localPath(value) {
  return typeof value === 'string' && value.length > 0 &&
    !/^[A-Za-z]:|[\\\u0000]/.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

async function localStat(root, file) {
  if (!localPath(file)) return null;
  let target = root;
  let stat;
  for (const part of file.split('/')) {
    target += '/' + part;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
    if (stat.isSymbolicLink()) break;
  }
  return stat;
}

async function localFile(root, file) {
  if (!localPath(file)) return null;
  const target = path.join(root, file);
  try {
    // Reject both escaping paths and symlink aliases within the workspace.
    if (await fs.realpath(target) !== target || !(await fs.stat(target)).isFile()) return null;
    return target;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(error.code)) return null;
    throw error;
  }
}

async function readJson(file, budget = MAX_JSON) {
  const handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > budget) throw new Error('Expected a regular JSON file within the size limit.');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error('JSON changed while reading. Refresh and try again.');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await handle.close();
  }
}

async function projectOverview(root, directory = '') {
  for (const name of ['README.md', 'README.MD', 'readme.md']) {
    const file = directory ? directory + '/' + name : name;
    const target = await localFile(root, file);
    if (!target) continue;
    const handle = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r\n?|\n/);
      const heading = lines.findIndex(line => /^#\s+\S/.test(line));
      if (heading < 0) continue;
      for (let index = heading + 1; index < Math.min(lines.length, heading + 30); index++) {
        const line = lines[index].trim();
        if (/^#{1,6}\s/.test(line)) break;
        if (!/^[\p{L}\p{N}]/u.test(line) || line.length < 35) continue;
        const paragraph = [line];
        for (let next = index + 1; next < Math.min(lines.length, index + 5); next++) {
          if (!lines[next].trim() || /^\s*(?:#|\||[-*]\s|<)/.test(lines[next])) break;
          paragraph.push(lines[next].trim());
        }
        const plain = value => value.replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '');
        const summary = plain(paragraph.join(' ')).slice(0, 600);
        const highlights = [];
        if (directory) {
          for (let next = index + paragraph.length; next < Math.min(lines.length, index + 10); next++) {
            if (/^#{1,6}\s/.test(lines[next])) break;
            const bullet = /^[-*]\s+(.*)/.exec(lines[next]);
            if (bullet) highlights.push(plain(bullet[1]).slice(0, 160));
          }
        }
        return { title: lines[heading].replace(/^#\s+/, '').trim().slice(0, 120),
          summary, highlights: highlights.slice(0, 4), source: { file, line: index + 1 } };
      }
    } finally {
      await handle.close();
    }
  }
}

async function addOverview(root, graph) {
  graph.overview = await projectOverview(root).catch(() => undefined);
  const components = graph.nodes.filter(node => !node.parent && node.kind === 'component' && node.id.startsWith('component:')).slice(0, 24);
  await Promise.all(components.map(async node => {
    const directory = node.id.slice('component:'.length);
    const overview = await projectOverview(root, directory).catch(() => undefined);
    if (overview) {
      node.description = overview.summary;
      node.overview = overview;
    }
  }));
}
async function git(root, args, { input, literalPathspecs = true, ...options } = {}) {
  const argv = ['-c', 'core.fsmonitor=false', '--no-optional-locks'];
  if (literalPathspecs) argv.push('--literal-pathspecs');
  argv.push('-C', root, ...args);
  const configuration = {
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    ...options
  };
  if (input !== undefined) {
    return new Promise((resolve, reject) => {
      const child = execFile('git', argv, configuration, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }
  const result = await exec('git', argv, configuration);
  return result.stdout;
}

async function sourceGraph(root, pythonOptions, { signal } = {}) {
  signal?.throwIfAborted();
  const graph = await require('./analyze.cjs').analyze(root);
  signal?.throwIfAborted();
  const augmented = await require('./polyglot.cjs').augment(root, graph, pythonOptions);
  signal?.throwIfAborted();
  return augmented;
}

function redactTemporaryPath(error, temp) {
  const message = typeof error?.message === 'string' ? error.message : String(error);
  // System and subprocess errors can also carry the path outside their message.
  return new Error(message.replaceAll(temp, '<commit tree>'));
}

async function materializeTree(root, commit, gitOptions, fn) {
  const signal = gitOptions?.signal;
  signal?.throwIfAborted();
  const top = (await git(root, ['rev-parse', '--show-toplevel'], gitOptions)).replace(/\r?\n$/, '');
  const prefix = path.relative(top, root).split(path.sep).join('/');
  if (prefix && !localPath(prefix)) throw new Error('Invalid Git workspace path.');
  const tree = await git(top, ['ls-tree', '-rlz', '--full-tree', commit, '--', ...(prefix ? [prefix] : [])], gitOptions);
  const files = [];
  const blobs = new Map();
  const budget = 64 * 1024 * 1024;
  let bytes = 0;
  for (const entry of tree.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, type, oid, declaredSize] = entry.slice(0, tab).trim().split(/\s+/);
    if (type !== 'blob' || !/^100[0-7]{3}$/.test(mode)) continue;
    const full = entry.slice(tab + 1);
    if (prefix && full === prefix) continue;
    if (prefix && !full.startsWith(prefix + '/')) throw new Error('Git tree path is outside the workspace.');
    const file = prefix ? full.slice(prefix.length + 1) : full;
    const size = Number(declaredSize);
    if (tab < 0 || !localPath(file) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) ||
        !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid Git tree entry.');
    bytes += size;
    if (bytes > budget || files.length >= 100000) throw new Error('Git baseline exceeded its materialization limit.');
    files.push({ file, oid });
    blobs.set(oid, size);
  }
  let temp;
  signal?.throwIfAborted();
  for (const directory of new Set([os.tmpdir(), os.homedir()])) {
    const location = await fs.realpath(directory).catch(() => null);
    if (!location) continue;
    const relative = path.relative(top, location);
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) continue;
    const template = path.join(location, 'architecture-baseline-');
    try {
      temp = await fs.mkdtemp(template);
    } catch (error) {
      throw redactTemporaryPath(error, template);
    }
    break;
  }
  if (!temp) throw new Error('No temporary directory is available outside the Git worktree.');
  try {
    if (blobs.size) {
      // Read the committed bytes directly. Archive attributes and checkout
      // filters can omit or rewrite source, which fabricates graph changes.
      const output = await git(top, ['cat-file', '--batch'], {
        ...gitOptions,
        input: [...blobs.keys()].join('\n') + '\n', encoding: 'buffer',
        maxBuffer: budget + blobs.size * 100, timeout: 20000
      });
      let offset = 0;
      for (const [oid, size] of blobs) {
        const newline = output.indexOf(10, offset);
        const end = newline + 1 + size;
        if (newline < 0 || output.subarray(offset, newline).toString() !== `${oid} blob ${size}` ||
            output[end] !== 10) throw new Error('Git baseline blob stream did not match the tree.');
        blobs.set(oid, output.subarray(newline + 1, end));
        offset = end + 1;
      }
      if (offset !== output.length) throw new Error('Unexpected data after Git baseline blobs.');
      for (const { file, oid } of files) {
        signal?.throwIfAborted();
        const outputFile = path.join(temp, file);
        try {
          await fs.mkdir(path.dirname(outputFile), { recursive: true });
          await fs.writeFile(outputFile, blobs.get(oid), { flag: 'wx', mode: 0o600, signal });
        } catch (error) {
          if (error.code === 'EEXIST') {
            const relative = prefix ? prefix + '/' + file : file;
            throw new Error('Two files in this commit differ only by letter case: ' + relative);
          }
          throw error;
        }
      }
    }
    signal?.throwIfAborted();
    const result = await fn(temp, { top, prefix });
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw redactTemporaryPath(error, temp);
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(error => {
      throw redactTemporaryPath(error, temp);
    });
  }
}

async function historicalGraph(root, commit, gitOptions, pythonOptions) {
  return materializeTree(root, commit, gitOptions, (temp, { top }) =>
    sourceGraph(temp, { ...pythonOptions, workspaceRoot: top }, { signal: gitOptions?.signal }));
}

async function gitState(root, base = 'HEAD') {
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
  const prefix = path.relative(top, root).split(path.sep).join('/');
  const workspacePath = file => prefix ? file.startsWith(prefix + '/') ? file.slice(prefix.length + 1) : null : file;
  const revision = (await git(root, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']).catch(() => '')).trim();
  const resolved = base === 'HEAD' ? revision :
    (await git(root, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}'])).trim();
  const files = new Map();

  if (resolved) {
    const raw = await git(root, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', resolved, '--', '.']);
    const fields = raw.split('\0');
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const file = workspacePath(fields[index + 1]);
      if (localPath(file) && ![VIEW, HISTORY_VIEW, SELECTION].includes(file)) files.set(file, fields[index]);
    }
  }
  const inventory = await git(root, ['ls-files', '--full-name', ...(resolved ? ['--others', '--exclude-standard'] : ['--cached', '--others', '--exclude-standard']), '-z', '--', '.']);
  for (const value of inventory.split('\0')) {
    const file = workspacePath(value);
    if (localPath(file) && ![VIEW, HISTORY_VIEW, SELECTION].includes(file) && !files.has(file)) files.set(file, resolved ? '?' : 'A');
  }
  return { revision: revision || undefined, changes: { base: resolved ? base : 'Initial workspace', commit: resolved || undefined,
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, status]) => ({ file, status })) } };
}

function positiveLine(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

async function evidence(root, value, inventory) {
  if (!value || !localPath(value.file) || (value.line !== undefined && !positiveLine(value.line))) {
    throw new Error('Evidence must reference a workspace-relative file and an optional 1-based line.');
  }
  const { file, line } = value;
  if (!inventory.has(file)) {
    if (inventory.size >= 250) throw new Error('Requirements may reference up to 250 distinct files.');
    const target = await localFile(root, file);
    inventory.set(file, { target });
  }
  const entry = inventory.get(file);
  if (entry.target && line !== undefined && entry.lines === undefined) {
    const handle = await fs.open(entry.target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) entry.lines = 0;
      else {
        const buffer = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        entry.lines = bytesRead === stat.size ? buffer.subarray(0, bytesRead).toString('utf8').split(/\r\n?|\n/).length : 0;
        entry.hash = createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
      }
    } finally {
      await handle.close();
    }
  }
  const exists = !!entry.target && (line === undefined || entry.lines >= line);
  return { file, line, exists, role: ['implementation', 'test', 'verification'].includes(value.role) ? value.role : undefined };
}

async function requirements(root, file) {
  const data = await readJson(file, 1024 * 1024);
  if (data?.version !== 1 || !Array.isArray(data.requirements) || data.requirements.length > 200) {
    throw new Error('Expected version 1 and up to 200 requirements.');
  }
  const ids = new Set();
  const inventory = new Map();
  const items = [];
  for (const item of data.requirements) {
    if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(item.id) || ids.has(item.id) ||
      typeof item.title !== 'string' || !item.title.trim() || item.title.length > 500 ||
      !['FR', 'NFR'].includes(item.kind) || !Array.isArray(item.evidence) || item.evidence.length > 40) {
      throw new Error('Each requirement needs a unique ID, a title, FR or NFR, and an evidence array.');
    }
    ids.add(item.id);
    const source = item.source && await evidence(root, item.source, inventory);
    const citations = [];
    for (const entry of item.evidence) citations.push(await evidence(root, entry, inventory));
    items.push({
      id: item.id, title: item.title, kind: item.kind, source, evidence: citations,
      reviewNotes: typeof item.reviewNotes === 'string' ? item.reviewNotes.trim().slice(0, 500) : undefined,
      status: citations.length === 0 ? 'Needs evidence' : citations.every(entry => entry.exists) ? 'Evidence linked · Review pending' : 'Missing evidence'
    });
  }
  return { items, hashes: [...inventory].map(([name, entry]) => [name, entry.hash]) };
}

// Where an agent points the map: a feature of the Meaning lens or a file of the Structure lens.
function validateTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return undefined;
  if (target.kind === 'feature' && typeof target.key === 'string' && target.key && target.key.length <= 1000) {
    return { kind: 'feature', key: target.key };
  }
  if (target.kind === 'file' && typeof target.file === 'string' && target.file && target.file.length <= 1000) {
    return { kind: 'file', file: target.file };
  }
  return undefined;
}

function validateFocus(report, graph) {
  const target = report?.target === undefined ? undefined : validateTarget(report.target);
  if (report?.target !== undefined && !target) throw new Error('The focus target must be a feature key or a file path.');
  if (report?.version !== 1 || typeof report.title !== 'string' || !report.title.trim() || report.title.length > 160 ||
    (report.summary !== undefined && (typeof report.summary !== 'string' || report.summary.length > 2500)) ||
    !Array.isArray(report.nodes) || report.nodes.length < (target ? 0 : 1) || report.nodes.length > 40 ||
    report.nodes.some(id => typeof id !== 'string')) {
    throw new Error('Expected a version 1 focus view with a title and 1–40 node IDs.');
  }
  const known = new Set(graph.nodes.map(node => node.id));
  const nodes = [...new Set(report.nodes)].filter(id => known.has(id));
  if (nodes.length !== new Set(report.nodes).size) throw new Error('Some focus node IDs are absent in this map. Export a new snapshot.');
  if (report.revision && report.revision !== graph.revision) throw new Error('Focus view belongs to a different Git revision.');
  if (report.fingerprint && report.fingerprint !== graph.fingerprint) throw new Error('Focus view is older than the current analysis. Ask your agent to refresh it.');
  const notes = Array.isArray(report.notes) ? report.notes.filter(note => typeof note === 'string') : [];
  return { title: report.title, summary: report.summary, nodes, ...(target ? { target } : {}), ...(notes.length ? { notes } : {}) };
}

async function snapshot(directory, { base, importFile, analysisDocument, loadFocus = true, compareArchitecture = false,
  fileCoverage = false, includeReview = false, python, pythonExecutable } = {}) {
  const root = await fs.realpath(directory);
  const pythonOptions = { python, pythonExecutable };
  const imported = analysisDocument ?? (importFile ? await readJson(importFile) : undefined);
  const result = imported
    ? require('./codeboarding.cjs').importCodeBoarding(imported, path.basename(root))
    : await sourceGraph(root, pythonOptions);
  result.origin ??= 'Local static analysis';
  if (analysisDocument) result.origin = 'CodeBoarding provider analysis';
  result.warnings ??= [];
  await addOverview(root, result);
  try {
    Object.assign(result, await gitState(root, base));
  } catch (error) {
    if (base && base !== 'HEAD') throw new Error('Git could not compare that revision with this workspace.');
    result.warnings.push('Git changes unavailable for this workspace.');
  }
  if ((compareArchitecture || includeReview) && !imported && result.changes?.commit) {
    try {
      const index = await git(root, ['ls-files', '-t', '-z', '--', '.']);
      if (/(?:^|\0)S /.test(index)) {
        result.warnings.push('Architecture comparison fell back to path-level changes because some tracked files are excluded from the working tree.');
      } else {
        const baseline = await historicalGraph(root, result.changes.commit, undefined, pythonOptions);
        if ([baseline.coverage, result.coverage].some(coverage => coverage.truncated || coverage.incomplete)) {
          result.warnings.push('Architecture comparison fell back to path-level changes because source analysis was incomplete.');
        } else {
          result.baseline = baseline;
        }
      }
    } catch {
      result.warnings.push('Architecture comparison fell back to path-level changes because the Git baseline could not be analyzed.');
    }
  }
  if (fileCoverage || includeReview) {
    const analyzed = [...new Set(result.nodes.filter(node => node.kind === 'file' && node.file).map(node => node.file))].sort();
    const inventory = await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z', '--', '.']).catch(() => '');
    if (inventory) {
      const paths = new Set(inventory.split('\0').filter(file => localPath(file) && ![VIEW, HISTORY_VIEW, SELECTION].includes(file)));
      for (const file of analyzed) paths.delete(file);
      const summary = { analyzed: analyzed.length, not_analyzed: paths.size, total_files: analyzed.length + paths.size };
      if (includeReview) result.reviewCoverage = { mapped: summary.analyzed, inventory: summary.total_files };
      if (fileCoverage) result.fileCoverage = {
        version: 1, analyzed_files: analyzed,
        not_analyzed_files: [...paths].sort().map(file => ({
          path: file, reason: /\.(?:[cm]?[jt]s|[jt]sx|py)$/i.test(file) ? 'outside analysis scope' : 'outside supported source formats'
        })),
        summary
      };
    }
  }

  let evidenceHashes;
  const intent = await localFile(root, INTENT);
  if (intent) {
    try {
      const { items, hashes } = await requirements(root, intent);
      result.requirements = items;
      evidenceHashes = hashes;
    } catch (error) {
      result.requirementsError = 'The requirement mapping could not be read.';
      result.warnings.push('Cannot read requirements. ' + error.message);
    }
  }

  result.fingerprint = createHash('sha256').update(JSON.stringify([
    result.origin, result.revision, result.sourceHash, result.nodes, result.edges, result.requirements, evidenceHashes
  ])).digest('hex');
  const view = loadFocus && await localFile(root, VIEW);
  if (view) {
    try {
      const report = await readJson(view, 128 * 1024);
      if (!report?.fingerprint) throw new Error('Publish the focus view with the CLI to bind it to this analysis.');
      result.focus = validateFocus(report, result);
    } catch (error) {
      result.warnings.push('Cannot load focus view. ' + error.message);
    }
  }
  if (includeReview && result.changes) {
    result.review = require('./slice-review.cjs').buildReview(result);
    if (!compareArchitecture) delete result.baseline;
  }
  return result;
}

module.exports = { validateTarget, INTENT, VIEW, HISTORY_VIEW, SELECTION, localPath, localStat, localFile, readJson, snapshot,
  validateFocus, git, sourceGraph, materializeTree, historicalGraph };
