'use strict';

const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;
const path = require('node:path');
const { localFile, localPath } = require('./snapshot.cjs');
const { localGit } = require('./architecture-history.cjs');
const { plainMarkdownLines } = require('./intent.cjs');
const { hasLine } = require('./cb-compare.cjs');
const { evidenceOnlyFile } = require('./unified-model.cjs');
const { HARNESS_DOT_DIRS, walkHarnessDotDir, classifyDoc, docRank } = require('./harness-profiles.cjs');

const MAX_FILES = 400;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const MAX_RECORDS = 8_000;
const MAX_MODULE_PAIRS = 250_000;
const PAGE_LIMIT_NOTE = 'Document structure is partial. Some files exceeded the scan limits or could not be read.';
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox']);
const ID = /\b[A-Z][A-Z0-9]*-[A-Z0-9]+\b/;
const PACKAGE = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/;
const DIRECTORY_COLUMN = /\b(?:paths?|folders?|director(?:y|ies)|packages?|namespace)\b/i;
const MODULE_COLUMN = /\b(?:modules?|components?|architecture ownership)\b/i;
const ARCHITECTURE_COLUMN = /\b(?:modules?|packages?|components?|ownership|responsibilit(?:y|ies)|layers?|services?|paths?)\b/i;
const OVERVIEW_READMES = ['README.md', 'docs/README.md'];
const parent = path.posix.dirname;
const inFolder = (file, folder) => folder === '.' || file.startsWith(folder + '/');
const plain = text => plainMarkdownLines(text)[0];
const linesOf = text => text.split(/\r\n?|\n/);
const pair = (from, to) => JSON.stringify([from, to]);

const STEP_STATUS = {
  call: 'module call recorded',
  http: 'module HTTP recorded',
  missing: 'module has no analysed code',
  unrecorded: 'no call recorded',
  unmatchedHttp: 'no HTTP call recorded'
};

function docKind(file) {
  const classified = classifyDoc(file);
  if (classified) return classified.kind;
  const top = file.split('/')[0];
  if (HARNESS_DOT_DIRS.has(top)) return undefined;
  const name = path.posix.basename(file);
  if (file.startsWith('docs/') && /\.puml$/i.test(name)) return 'uml';
  if (/\.md$/i.test(name) && (parent(file) === '.' || file.startsWith('docs/') || name === 'README.md')) {
    return name === 'README.md' ? 'readme' : 'markdown';
  }
}

function scanned(file) {
  return localPath(file) && !file.split('/').some(part => SKIP.has(part));
}

async function localInventory(root, select = docKind) {
  const directories = new Set(['.']);
  const files = new Map();
  let partial = false;
  let entries = 0;

  async function visit(folder) {
    const target = path.join(root, folder);
    if (target !== await fs.realpath(target)) return;
    directories.add(folder);
    const names = [];
    for await (const entry of await fs.opendir(target)) {
      if (++entries > MAX_ENTRIES) {
        partial = true;
        break;
      }
      if (!entry.isSymbolicLink() && !SKIP.has(entry.name)) names.push(entry);
    }
    names.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
    const children = [];
    for (const entry of names) {
      const file = folder === '.' ? entry.name : folder + '/' + entry.name;
      if (!localPath(file)) continue;
      if (entry.isDirectory()) {
        const top = file.split('/')[0];
        if (!HARNESS_DOT_DIRS.has(top) || walkHarnessDotDir(file)) children.push(file);
      }
      if (!entry.isFile() || !select(file)) continue;
      try {
        const stat = await fs.lstat(path.join(root, file));
        if (stat.isFile()) files.set(file, {
          size: stat.size, version: [stat.ino, stat.mtimeMs, stat.ctimeMs]
        });
      } catch {
        partial = true;
      }
    }
    // Scan harness and docs folders first so a large package tree cannot displace rules, specs and diagrams.
    if (folder === '.') {
      for (const priorityDir of ['docs', 'specs', '.cursor', '.github', '.kiro', '.specify']) {
        const index = children.indexOf(priorityDir);
        if (index >= 0) {
          children.splice(index, 1);
          children.unshift(priorityDir);
        }
      }
    }
    for (const child of children) {
      if (entries > MAX_ENTRIES) break;
      try {
        await visit(child);
      } catch {
        partial = true;
      }
    }
  }
  await visit('.');
  return { directories, files, partial };
}

async function gitInventory(root, commit, select = docKind) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw new Error('Expected a commit ID.');
  // Paths are relative to the workspace, including when it is a Git subdirectory.
  const tree = await localGit(root, ['ls-tree', '-rtzl', '--full-name', commit, '--', '.'], { maxBuffer: 16 * 1024 * 1024 });
  const prefix = (await localGit(root, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
  const directories = new Set(['.']);
  const files = new Map();
  let count = 0;
  for (const row of tree.split('\0')) {
    if (!row) continue;
    if (++count > MAX_ENTRIES) return { directories, files, partial: true };
    const match = /^(040000 tree|100(?:644|755) blob) ([a-f0-9]+) +(\d+|-)\t([\s\S]+)$/.exec(row);
    if (!match || !match[4].startsWith(prefix)) continue;
    const file = match[4].slice(prefix.length);
    if (!scanned(file)) continue;
    if (match[1] === '040000 tree') directories.add(file);
    else if (select(file)) files.set(file, { size: Number(match[3]), version: match[2] });
  }
  return { directories, files, partial: false };
}

function decode(buffer) {
  if (buffer.includes(0)) throw new Error('Expected a text document.');
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}

async function readDoc(root, file, metadata) {
  const target = await localFile(root, file);
  if (!target) throw new Error('Expected a regular document.');
  const handle = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const [ino, mtime, ctime] = metadata.version;
    if (!stat.isFile() || stat.size !== metadata.size || stat.ino !== ino || stat.mtimeMs !== mtime || stat.ctimeMs !== ctime) {
      throw new Error('Document changed.');
    }
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size || target !== await localFile(root, file)) throw new Error('Document changed.');
    return decode(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function directoryResolver(directories) {
  const suffixes = new Map();
  for (const folder of directories) {
    const parts = folder.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join('/');
      if (!suffixes.has(suffix)) suffixes.set(suffix, []);
      suffixes.get(suffix).push({ folder, inSrc: parts.slice(0, i).includes('src') });
    }
  }
  return value => {
    const relative = value.replace(/^\.\//, '').replace(/\/+$/, '') || (value === './' ? '.' : '');
    if (directories.has(relative)) return relative;
    if (!PACKAGE.test(value)) return;
    const matches = suffixes.get(value.replaceAll('.', '/')) ?? [];
    const preferred = matches.filter(match => match.inSrc);
    const candidates = preferred.length ? preferred : matches;
    if (candidates.length === 1) return candidates[0].folder;
  };
}

function tableCells(line) {
  if (!line.includes('|')) return [];
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim());
}

function markdownLines(text) {
  let fence;
  let comment = false;
  return linesOf(text).map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return '';
    }
    if (comment || /^\s*<!--/.test(line)) {
      comment = !line.includes('-->');
      return '';
    }
    if (marker) {
      fence = marker[1];
      return '';
    }
    return line;
  });
}

function catalogRows(doc, lines, resolve) {
  const rows = [];
  let header;
  for (const [index, line] of lines.entries()) {
    const cells = tableCells(line);
    if (cells.length > 1 && cells.every(cell => /^:?-{3,}:?$/.test(cell))) {
      const names = tableCells(lines[index - 1] ?? '');
      header = names.length === cells.length ? names : undefined;
      continue;
    }
    if (!header || cells.length !== header.length) {
      header = undefined;
      continue;
    }
    const nameCell = plain(cells[0]);
    const id = nameCell.match(ID)?.[0] ?? cells.slice(1).map(plain).join(' ').match(ID)?.[0];
    if (!id && !header.some(cell => ARCHITECTURE_COLUMN.test(cell))) continue;
    const paths = [];
    for (let column = 0; column < cells.length; column++) {
      const explicit = DIRECTORY_COLUMN.test(header[column]);
      if (!explicit && cells[column].replace(/`+[^\n]*?`+/g, '').trim()) continue;
      for (const [, , raw] of cells[column].matchAll(/(?<!`)(`+)(?!`)(.+?)\1(?!`)/g)) {
        const reference = raw.trim();
        const directory = resolve(reference);
        const directoryLike = explicit || (MODULE_COLUMN.test(header[0]) &&
          (reference.includes('/') || PACKAGE.test(reference)));
        const pathLike = directoryLike && localPath(reference.replace(/^\.\//, '').replace(/\/+$/, '')) &&
          /^[\w./ -]+$/.test(reference) && !/\.(?:md|toml|ya?ml|json|[cm]?js|tsx?|py)$/i.test(reference);
        if (directory || pathLike) paths.push({ column, reference, directory, explicit });
      }
    }
    const resolved = paths.filter(candidate => candidate.directory);
    const candidates = resolved.length ? resolved : paths;
    const name = id ? nameCell.replace(id, '').replace(/^[\s/·:–—-]+|[\s/·:–—-]+$/g, '') || id : nameCell;
    if (!name) continue;
    const responsibility = cells.slice(1).flatMap((cell, index) =>
      paths.some(candidate => candidate.column === index + 1) ? [] : [plain(cell)]).filter(Boolean).join(' · ');
    const seen = new Set();
    for (const { reference, directory, explicit } of candidates) {
      const key = directory ?? reference;
      if (!seen.has(key)) {
        seen.add(key);
        rows.push({ id, name, responsibility, reference, directory, explicit, doc, line: index + 1 });
      }
    }
  }
  return rows;
}

function readmeParagraph(doc, lines) {
  const block = /^(?:\s{4}|\s*(?:#|>|\[?!\[|<|[-*+]\s|\d+\.\s|\||[-*_=]{3,}\s*$))/;
  const frontMatterEnd = lines[0]?.trim() === '---' ? lines.findIndex((line, index) => index > 0 && /^---\s*$/.test(line)) : -1;
  let start = frontMatterEnd + 1;
  while (start < lines.length) {
    if (!lines[start].trim() || block.test(lines[start])) start++;
    else if (/^\s{0,3}(?:=+|-+)\s*$/.test(lines[start + 1] ?? '')) start += 2;
    else break;
  }
  let end = start;
  while (end < lines.length && lines[end].trim() && !block.test(lines[end])) end++;
  const paragraph = plainMarkdownLines(lines.slice(start, end).join('\n')).filter(Boolean).join(' ');
  if (paragraph) return { doc, line: start + 1, directory: parent(doc),
    text: paragraph.length > 300 ? paragraph.slice(0, 299).trimEnd() + '…' : paragraph };
}

const SOURCE_NAME = /(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|java|kt))(?![\w/-])/g;
const MENTION_LIMIT = 200;

// Source file names a README writes down, each with the sentence that holds it.
function readmeNames(doc, lines) {
  const found = [];
  let start = 0;
  const flush = end => {
    const block = lines.slice(start, end);
    const plainLines = plainMarkdownLines(block.join('\n'));
    const sentences = [];
    plainLines.forEach((raw, offset) => {
      const item = /^(?:[-*+]|\d+\.)\s+/.test(raw);
      const text = raw.replace(/^(?:[-*+]|\d+\.)\s+/, '');
      for (const [index, part] of text.split(/(?<=[.!?])\s+(?=[A-Z`])/).entries()) {
        if (part) sentences.push({ text: part, line: start + offset + 1, fresh: item && !index });
      }
    });
    // Rejoin sentences that wrap across lines so the whole sentence is quoted.
    const joined = [];
    for (const sentence of sentences) {
      const last = joined.at(-1);
      if (last && !sentence.fresh && !/[.!?]$/.test(last.text)) last.text += ' ' + sentence.text;
      else joined.push({ ...sentence });
    }
    for (const sentence of joined) {
      const names = new Set([...sentence.text.matchAll(SOURCE_NAME)].map(match => match[1]));
      const text = sentence.text.length > MENTION_LIMIT ? sentence.text.slice(0, MENTION_LIMIT - 1).trimEnd() + '…' : sentence.text;
      for (const name of names) found.push({ doc, directory: parent(doc), name, line: sentence.line, text });
    }
  };
  for (let index = 0; index <= lines.length; index++) {
    if (index === lines.length || !lines[index].trim()) {
      if (index > start) flush(index);
      start = index + 1;
    }
  }
  return found;
}

function useCaseSteps(doc, text, catalogIds) {
  const lines = linesOf(text);
  const aliases = new Map();
  let title = { text: path.posix.basename(doc, path.posix.extname(doc)), line: 1 };
  let comment = false;
  const steps = [];
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith("/'")) comment = true;
    if (comment) {
      if (line.includes("'/")) comment = false;
      continue;
    }
    if (!line || line.startsWith("'")) continue;
    const heading = /^title\s+(.+)$/i.exec(line);
    if (heading) title = { text: heading[1], line: index + 1 };
    const labelFirst = /^participant\s+"([^"]+)"(?:\s+as\s+([\w.-]+))?/i.exec(line);
    const aliasFirst = /^participant\s+([\w.-]+)(?:\s+as\s+"([^"]+)")?/i.exec(line);
    const label = labelFirst?.[1] ?? aliasFirst?.[2] ?? aliasFirst?.[1];
    const alias = labelFirst?.[2] ?? aliasFirst?.[1] ?? label;
    if (label) {
      // A PlantUML line break is literal backslash-n in the source.
      const id = label.replaceAll('\\n', ' ').match(/\b[A-Z][A-Z0-9]*-[A-Z0-9]+\b/g)
        ?.find(candidate => catalogIds.has(candidate));
      if (id) aliases.set(alias, id);
    }
    const arrow = /^([\w.-]+)\s*->\s*([\w.-]+)\s*:\s*(.+)$/.exec(line);
    if (arrow) steps.push({ from: arrow[1], to: arrow[2], label: arrow[3], line: index + 1 });
  }
  return steps.flatMap(step => {
    const from = aliases.get(step.from);
    const to = aliases.get(step.to);
    return from && to && from !== to ? [{ ...step, doc, from, to, title: title.text, titleLine: title.line }] : [];
  });
}

async function parseInventory(root, inventory, candidates, commit) {
  const catalog = [];
  const readmes = [];
  const mentionNames = [];
  const diagrams = [];
  const resolve = directoryResolver(inventory.directories);
  let total = 0;
  let partial = inventory.partial || candidates.length > MAX_FILES;
  function addRecords(target, records) {
    const remaining = MAX_RECORDS - target.length;
    if (records.length > remaining) partial = true;
    for (const entry of records.slice(0, remaining)) target.push(entry);
  }
  for (const [doc, metadata] of candidates.slice(0, MAX_FILES)) {
    const { size, version } = metadata;
    if (size > MAX_BYTES || total + size > MAX_TOTAL_BYTES) {
      partial = true;
      continue;
    }
    total += size;
    try {
      const text = commit ? decode(await localGit(root, ['cat-file', 'blob', version], {
        encoding: 'buffer', maxBuffer: MAX_BYTES + 1
      })) : await readDoc(root, doc, metadata);
      if (docKind(doc) === 'uml') diagrams.push({ doc, text });
      else {
        const lines = markdownLines(text);
        if (doc.startsWith('docs/') || parent(doc) === '.' || classifyDoc(doc)) addRecords(catalog, catalogRows(doc, lines, resolve));
        if (docKind(doc) === 'readme') {
          const readme = readmeParagraph(doc, lines);
          if (readme) readmes.push(readme);
          addRecords(mentionNames, readmeNames(doc, lines));
        }
      }
    } catch {
      partial = true;
    }
  }
  const ids = new Set(catalog.map(row => row.id).filter(Boolean));
  const steps = [];
  for (const { doc, text } of diagrams) addRecords(steps, useCaseSteps(doc, text, ids));
  return { catalog, readmes, steps, ...(mentionNames.length && { mentionNames }), ...(partial && { note: PAGE_LIMIT_NOTE }) };
}

// The inventory is cheap to refresh and includes additions/removals of folders used by catalog paths.
function createDocStructureLoader() {
  let workspaceCache;
  let commitCache;
  return async (directory, commit) => {
    const root = await fs.realpath(directory);
    if (commit && commitCache?.root === root && commitCache.commit === commit) return commitCache.structure;
    const inventory = await (commit ? gitInventory(root, commit) : localInventory(root));
    const candidates = [...inventory.files].sort(([a], [b]) => docRank(a) - docRank(b) || (a < b ? -1 : Number(a > b)));
    if (commit) {
      const structure = await parseInventory(root, inventory, candidates, commit);
      commitCache = { root, commit, structure };
      return structure;
    }
    const signature = JSON.stringify([inventory.partial, [...inventory.directories],
      candidates.length, candidates.slice(0, MAX_FILES)]);
    if (workspaceCache?.root === root && workspaceCache.signature === signature) return workspaceCache.structure;
    const structure = await parseInventory(root, inventory, candidates);
    workspaceCache = { root, signature, structure };
    return structure;
  };
}

const TEST_FOLDER = /^(?:tests?|__tests__|e2e|specs?)$/i;

function commonFolder(files) {
  let folder = parent(files[0]);
  while (!files.every(file => inFolder(file, folder))) folder = parent(folder);
  return folder;
}

const isFunction = method => method?.type === 'FUNCTION' || method?.type === 'METHOD';
const containsLine = (method, line) => method.start <= line && line <= method.end;

function httpHandlerMethod({ file, line, handlerLine }, analysis) {
  const methods = (analysis.files.get(file)?.methods ?? []).map(id => analysis.methods.get(id)).filter(isFunction);
  // B1 records the definition as well as the decorator, which can span multiple lines.
  const location = handlerLine ?? line;
  const containing = methods.filter(method => containsLine(method, location))
    .sort((a, b) => (a.end - a.start) - (b.end - b.start) || b.start - a.start);
  return containing[0] ?? (handlerLine === undefined ? methods.find(method => method.start === line + 1) : undefined);
}

function matchHttpStep(from, to, httpSites, analysis, callsByMethod) {
  for (const site of httpSites) {
    if (!inFolder(site.file, from)) continue;
    const handler = httpHandlerMethod(site.handler, analysis);
    if (!handler) continue;
    const calls = callsByMethod.get(handler.id) ?? [];
    const direct = calls.find(call => inFolder(call.to.file, to));
    if (direct) return { site, moduleCall: direct.site };
    for (const call of calls) {
      if (call.to.file !== handler.file) continue;
      const helper = analysis.methods.get(call.to.id);
      const name = helper?.qualifiedName.split('.').at(-1);
      if (!isFunction(helper) || !name.startsWith('_') || /^__.*__$/.test(name)) continue;
      const moduleCall = callsByMethod.get(helper.id)?.find(call => inFolder(call.to.file, to));
      if (moduleCall) return { site, helperCall: call.site, moduleCall: moduleCall.site };
    }
  }
}

function attachDocStructure(unified, structure, analysis, siteKinds) {
  const nodes = new Map(unified.nodes.filter(node => node.revisionSide !== 'base').map(node => [node.id, node]));
  const chainOf = id => {
    const chain = [];
    for (let current = nodes.get(id); current && !chain.includes(current.id); current = nodes.get(current.parent)) chain.push(current.id);
    return chain;
  };
  const depth = node => {
    let count = 0;
    for (let current = nodes.get(node.parent); current; current = nodes.get(current.parent)) count++;
    return count;
  };
  const ancestors = function* (folder) {
    for (let current = folder; current !== '.'; current = parent(current)) yield current;
    yield '.';
  };
  const analysedCounts = new Map();
  const foldersByFile = new Map();
  for (const file of analysis.files.keys()) {
    if (!localPath(file) || evidenceOnlyFile(file)) continue;
    const folders = [...ancestors(parent(file))];
    foldersByFile.set(file, folders);
    for (const folder of folders) analysedCounts.set(folder, (analysedCounts.get(folder) ?? 0) + 1);
  }

  const readmes = structure.readmes.filter(readme => !OVERVIEW_READMES.includes(readme.doc));
  const directories = new Set([...structure.catalog, ...readmes].map(entry => entry.directory).filter(Boolean));
  const bestBox = new Map();
  for (const node of nodes.values()) {
    if (!node.files?.length) continue;
    const level = depth(node);
    // Only analysed files decide where a documented folder belongs: runtime boxes also list config and docs.
    const analysed = [...new Set(node.files.filter(file => foldersByFile.has(file)))];
    if (!analysed.length) continue;
    const inside = new Map();
    for (const file of analysed) {
      for (const dirname of foldersByFile.get(file)) {
        if (directories.has(dirname)) inside.set(dirname, (inside.get(dirname) ?? 0) + 1);
      }
    }
    for (const [dirname, count] of inside) {
      // A box represents a documented folder when most of its analysed files lie inside it.
      if (count * 2 < analysed.length) continue;
      const outside = analysed.filter(file => !foldersByFile.get(file).includes(dirname));
      const best = bestBox.get(dirname);
      if (!best || count > best.count || count === best.count &&
          (outside.length < best.outside.length || outside.length === best.outside.length && level < best.level)) {
        bestBox.set(dirname, { node, count, level, outside });
      }
    }
  }

  const bestEntry = new Map();
  const withoutCode = [];
  for (const entry of structure.catalog) {
    if (!analysedCounts.has(entry.directory)) {
      // A documented test folder is proof, not a module that is missing its code.
      if (!entry.directory?.split('/').some(part => TEST_FOLDER.test(part))) withoutCode.push(entry);
      continue;
    }
    const match = bestBox.get(entry.directory);
    if (!match) continue;
    const best = bestEntry.get(match.node.id);
    if (!best || entry.directory.length > best.directory.length || entry.directory === best.directory &&
        (entry.explicit && !best.explicit || entry.explicit === best.explicit && entry.id && !best.id)) {
      bestEntry.set(match.node.id, entry);
    }
  }
  const byBox = new Map();
  function box(id) {
    if (!byBox.has(id)) byBox.set(id, {});
    return byBox.get(id);
  }
  for (const [id, entry] of bestEntry) {
    const outside = bestBox.get(entry.directory)?.outside ?? [];
    box(id).catalog = outside.length ? { ...entry, outside: outside.slice(0, 20), outsideCount: outside.length } : entry;
  }
  for (const readme of readmes) {
    const match = bestBox.get(readme.directory);
    if (!match) continue;
    const docs = box(match.node.id);
    if (!docs.readme || readme.directory.length > docs.readme.directory.length) docs.readme = readme;
  }

  // A README that names a source file describes the box that holds the file, not only the README's own box.
  const analysedFiles = [...foldersByFile.keys()];
  const mentions = new Map();
  for (const { doc, directory, name, line, text } of structure.mentionNames ?? []) {
    const own = bestBox.get(directory)?.node;
    if (!own || own.revisionSide === 'base') continue;
    const candidates = analysedFiles.filter(file => inFolder(file, directory) && (name.includes('/') ?
      file === (directory === '.' ? name : directory + '/' + name) || file.endsWith('/' + name) :
      file.split('/').at(-1) === name));
    if (candidates.length !== 1) continue;
    const holders = [...nodes.values()].filter(node => node.id !== own.id && node.files?.includes(candidates[0]) &&
      chainOf(node.id).includes(own.id));
    const deepest = Math.max(...holders.map(depth));
    const [holder, ...rest] = holders.filter(node => depth(node) === deepest);
    if (!holder || rest.length) continue;
    const list = mentions.get(holder.id) ?? [];
    if (list.length < 10 && !list.some(item => item.doc === doc && item.line === line && item.text === text)) {
      list.push({ doc, line, text });
      mentions.set(holder.id, list);
    }
  }
  for (const [id, list] of mentions) box(id).mentions = list;

  const modules = new Map();
  for (const entry of structure.catalog) {
    if (!entry.id) continue;
    if (!modules.has(entry.id)) modules.set(entry.id, new Set());
    if (entry.directory) modules.get(entry.id).add(entry.directory);
  }
  // Accept a module ID for call matching only when its catalog rows agree on the directory.
  const moduleDirectory = id => modules.get(id)?.size === 1 ? modules.get(id).values().next().value : undefined;
  const apps = new Set([...bestEntry].filter(([id]) => {
    const node = nodes.get(id);
    return node.source === 'runtime' && node.kind === 'app';
  }).map(([, entry]) => entry.id).filter(Boolean));
  const services = [...nodes.values()].filter(node => node.source === 'runtime' && node.kind === 'service')
    .map(node => node.id.replace(/^box:@runtime\//, '')).filter(folder => localPath(folder));
  const isBackend = dir => !!dir && ['backend', ...services].some(folder => dir === folder || inFolder(dir, folder));
  const isFrontend = (id, dir) => apps.has(id) || dir === 'frontend' || !!dir && inFolder(dir, 'frontend');
  const modulesByDirectory = new Map();
  const moduleDocs = new Map();
  for (const { id, directory, doc, line } of structure.catalog) {
    if (directory && moduleDirectory(id) === directory && !moduleDocs.has(id)) moduleDocs.set(id, { doc, line });
  }
  for (const [id] of modules) {
    const directory = moduleDirectory(id);
    if (!directory) continue;
    if (!modulesByDirectory.has(directory)) modulesByDirectory.set(directory, []);
    modulesByDirectory.get(directory).push(id);
  }
  const fileModules = new Map([...foldersByFile].map(([file, folders]) =>
    [file, folders.map(folder => modulesByDirectory.get(folder)).filter(Boolean)]));
  const declared = new Set(structure.steps.map(step => pair(step.from, step.to)));
  const calls = new Map();
  const callsByMethod = new Map();
  const undescribed = new Map();
  const isCall = site => hasLine(site) && siteKinds?.get(site) === 'call';
  let inspectedPairs = 0;
  for (const edge of analysis.edges) {
    const site = edge.sites.find(isCall);
    if (!site) continue;
    const caller = analysis.methods?.get(edge.from.id);
    if (isFunction(caller) && localPath(edge.to.file)) {
      // CodeBoarding can attribute decorator expressions to the function they decorate.
      const bodyCall = edge.sites.find(site => isCall(site) && site.file === caller.file && containsLine(caller, site.line));
      if (bodyCall) {
        if (!callsByMethod.has(caller.id)) callsByMethod.set(caller.id, []);
        callsByMethod.get(caller.id).push({ to: edge.to, site: bodyCall });
      }
    }
    const sources = fileModules.get(edge.from.file) ?? [];
    const targets = fileModules.get(edge.to.file) ?? [];
    for (const [i, source] of sources.entries()) for (const [j, target] of targets.entries()) {
      for (const from of source) for (const to of target) {
        if (++inspectedPairs > MAX_MODULE_PAIRS) throw new Error('Document structure call matching exceeds the size limit.');
        if (from === to) continue;
        const key = pair(from, to);
        if (declared.has(key)) {
          if (!calls.has(key)) calls.set(key, site);
        } else if (!i && !j && !undescribed.has(key)) {
          undescribed.set(key, { from, to, site });
        }
      }
    }
  }

  const httpSites = (unified.flows ?? []).filter(flow => flow.kind === 'http' && !flow.id?.startsWith('deleted:'))
    .flatMap(flow => flow.evidence ?? []).filter(site => site.revisionSide !== 'base' && site.side !== 'to' &&
      hasLine(site) && site.handler && hasLine(site.handler));
  const matchedHttp = new Map();
  const stepCounts = Object.fromEntries(Object.values(STEP_STATUS).map(status => [status, 0]));
  const attachedModules = new Map([...bestEntry].filter(([, entry]) => entry.id && moduleDirectory(entry.id) === entry.directory)
    .map(([id, entry]) => [entry.id, id]));
  const hasCode = id => [...(modules.get(id) ?? [])].some(dir => analysedCounts.has(dir));
  for (const step of structure.steps) {
    const key = pair(step.from, step.to);
    let evidence;
    let status = STEP_STATUS.unrecorded;
    if (!hasCode(step.from) || !hasCode(step.to)) status = STEP_STATUS.missing;
    else {
      const from = moduleDirectory(step.from);
      const to = moduleDirectory(step.to);
      if (!matchedHttp.has(key)) {
        matchedHttp.set(key, from && to && matchHttpStep(from, to, httpSites, analysis, callsByMethod));
      }
      evidence = matchedHttp.get(key);
      if (evidence) status = STEP_STATUS.http;
      else if (calls.has(key)) {
        status = STEP_STATUS.call;
        evidence = { site: calls.get(key) };
      } else if (isFrontend(step.from, from) && !isFrontend(step.to, to) && isBackend(to)) status = STEP_STATUS.unmatchedHttp;
    }
    stepCounts[status]++;
    for (const id of new Set([attachedModules.get(step.from), attachedModules.get(step.to)])) {
      if (id) (box(id).steps ??= []).push({ ...step, status, ...evidence });
    }
  }
  const undescribedCalls = [...undescribed.values()].map(call => ({
    ...call, fromDoc: moduleDocs.get(call.from), toDoc: moduleDocs.get(call.to)
  }));
  for (const call of undescribedCalls) {
    for (const id of new Set([attachedModules.get(call.from), attachedModules.get(call.to)])) {
      if (id) (box(id).undescribedCalls ??= []).push(call);
    }
  }
  return { byBox: Object.fromEntries(byBox), matchedCount: bestEntry.size, withoutCode, stepCounts, undescribedCalls };
}

module.exports = { createDocStructureLoader, attachDocStructure, commonFolder, localInventory, gitInventory,
  docKind, TEST_FOLDER, readmeParagraph, readmeNames, markdownLines, OVERVIEW_READMES };
