'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { posix: path, join } = require('node:path');
const ts = require('typescript');
const { localPath, sourceGraph } = require('./snapshot.cjs');
const { readSource } = require('./polyglot.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { commonFolder, gitInventory, localInventory, markdownLines, readmeParagraph } = require('./doc-structure.cjs');
const { httpHandler, neo4jOperations, testFile } = require('./system-facts.cjs');
const { boundedFlowEvidence } = require('./system-model.cjs');
const { classifyCallSite } = require('./unified-model.cjs');

const FILE_BYTES = 2 * 1024 * 1024;
const TOTAL_BYTES = 48 * 1024 * 1024;
const runtimePrefix = 'box:@runtime/';
const reportPath = /(?:^|\/)(?:junit[^/]*\.xml|coverage\.xml|coverage\/coverage-summary\.json)$/i;
const proofPath = /(?:^|\/)(?:tests|__tests__)\/|(?:^|\/)test_[^/]+\.py$|_test\.py$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const sourcePath = /\.(?:py|[cm]?[jt]sx?)$/i;
const location = ({ file, line }) => JSON.stringify([file, line]);

function sourceReader(root, commit) {
  const cache = new Map();
  let remaining = TOTAL_BYTES;
  return async file => {
    if (!localPath(file)) return;
    if (cache.has(file)) return cache.get(file);
    let text;
    if (remaining > 0) {
      try {
        if (commit) text = await readBaselineText(root, commit, file, { exactLocal: true });
        else {
          const bytes = await readSource(join(root, file), Math.min(remaining, FILE_BYTES));
          if (bytes && !bytes.includes(0)) text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        }
      } catch { /* Unreadable source has no line evidence. */ }
    }
    if (typeof text === 'string') {
      remaining -= Buffer.byteLength(text);
      if (remaining < 0) text = undefined;
    }
    cache.set(file, text ?? undefined);
    return cache.get(file);
  };
}

async function classifySites(analysis, read, verifyHashes) {
  const byFile = new Map();
  for (const edge of analysis.edges) {
    if (!edge.sites.length || !analysis.files.has(edge.from.file)) continue;
    if (!byFile.has(edge.from.file)) byFile.set(edge.from.file, []);
    byFile.get(edge.from.file).push(edge);
  }
  const kinds = new WeakMap();
  for (const [file, edges] of byFile) {
    const source = await read(file);
    if (source === undefined) continue;
    const normalized = source.replace(/\r\n?|[\v\f\x1c-\x1e\x85\u2028\u2029]/g, '\n');
    if (verifyHashes && createHash('sha256').update(normalized.replace(/\n$/, '')).digest('hex').slice(0, 16) !==
        analysis.files.get(file).contentHash) continue;
    const lines = normalized.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const edge of edges) for (const site of edge.sites) {
      kinds.set(site, classifyCallSite(lines[site.line - 1], edge.to.qualifiedName, file));
    }
  }
  return kinds;
}

async function refreshRuntimeEvidence(root, model, read, pythonOptions, signal) {
  if (model?.meta?.runtimeDetected !== true || model.meta.flowEvidenceVersion === 1) return model;
  const nodes = new Map(model.nodes.map(node => [node.id, node]));
  const neo4j = model.edges.filter(edge => edge.kind === 'db' && edge.to === runtimePrefix + 'neo4j' &&
    !edge.evidence?.some(site => site.kind === 'operation'));
  const http = model.edges.filter(edge => edge.kind === 'http' && nodes.get(edge.to)?.kind === 'service' &&
    edge.evidence?.some(site => !site.handler && site.side !== 'to' && localPath(site.file)));
  if (!neo4j.length && !http.length) return model;
  const replacements = new Map();
  for (const edge of neo4j) {
    const operationSites = [];
    for (const file of nodes.get(edge.from)?.code ?? []) {
      if (!/\.py$/i.test(file) || testFile.test(file)) continue;
      const text = await read(file);
      if (text === undefined) continue;
      for (const line of neo4jOperations(text)) operationSites.push({ file, line, kind: 'operation' });
    }
    if (operationSites.length) replacements.set(edge, boundedFlowEvidence([...(edge.evidence ?? []), ...operationSites]));
  }
  if (http.length) {
    const graph = await sourceGraph(root, pythonOptions, { signal }).catch(() => undefined);
    signal?.throwIfAborted();
    const matches = new Map();
    for (const edge of graph?.edges ?? []) {
      if (testFile.test(edge.file)) continue;
      const handler = httpHandler(edge);
      if (!handler) continue;
      const key = location(edge);
      if (!matches.has(key)) matches.set(key, new Map());
      matches.get(key).set(location(handler), handler);
    }
    for (const edge of http) {
      const scope = new Set(nodes.get(edge.to).code);
      replacements.set(edge, edge.evidence.map(site => {
        if (site.handler || site.side === 'to') return site;
        const handlers = matches.get(location(site));
        const handler = handlers?.size === 1 && handlers.values().next().value;
        return handler && scope.has(handler.file) ? { ...site, handler } : site;
      }));
    }
  }
  return replacements.size ? { ...model, edges: model.edges.map(edge => replacements.has(edge) ?
    { ...edge, evidence: replacements.get(edge) } : edge) } : model;
}

async function prepareUnifiedSide(side, { pythonOptions, signal, repositoryEvidence = true } = {}) {
  const { analysis, commit } = side;
  const root = side.root && await fs.realpath(side.root).catch(() => undefined);
  if (!root) return { ...side, siteKinds: new WeakMap() };
  const read = sourceReader(root, commit);
  const siteKinds = await classifySites(analysis, read, Boolean(side.importPath && !commit));
  if (!repositoryEvidence) return { ...side, siteKinds };
  const runtimeModel = commit ? side.model : await refreshRuntimeEvidence(root, side.model, read, pythonOptions, signal);
  let description;
  if (!analysis.description?.trim()) {
    for (const file of ['README.md', 'docs/README.md']) {
      const text = await read(file);
      if (text !== undefined) description = readmeParagraph(file, markdownLines(text));
      if (description) break;
    }
  }
  let proof;
  try {
    const select = file => proofPath.test(file) || reportPath.test(file);
    const inventory = await (commit ? gitInventory(root, commit, select) : localInventory(root, select));
    proof = { ...inventory, read, siteKinds };
  } catch { /* Evidence inventory is optional when the tree is unavailable. */ }
  signal?.throwIfAborted();
  return { ...side, root, siteKinds, runtimeModel, readmeDescription: description, proof };
}

function testImports(file, text, files, pythonModules) {
  if (/\.py$/i.test(file)) {
    const modules = name => {
      if (!name.startsWith('.')) return pythonModules.get(name) ?? [];
      const dots = /^\.+/.exec(name)[0].length;
      const directory = path.join(path.dirname(file), '../'.repeat(dots - 1));
      const stem = path.join(directory, name.slice(dots).replaceAll('.', '/'));
      return [stem + '.py', path.join(stem, '__init__.py')].filter(target => files.has(target));
    };
    const results = [];
    const code = text.replace(/("""|''')[\s\S]*?\1/g, value => value.replace(/[^\n]/g, ' '));
    for (const match of code.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|[^\n#]+)/gm)) {
      const [, name, names] = match;
      const children = names.replace(/[()]/g, '').split(',').flatMap(binding => {
        const child = /^\s*(\w+)/.exec(binding)?.[1];
        return child ? [modules(name + (name.endsWith('.') ? '' : '.') + child)] : [];
      }).filter(matches => matches.length === 1).flat();
      const matches = children.length ? children : modules(name);
      if (children.length || matches.length === 1) for (const target of matches) {
        results.push({ target, line: text.slice(0, match.index).split('\n').length });
      }
    }
    return results;
  }
  if (!sourcePath.test(file)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  return source.statements.flatMap(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier)) return [];
    const specifier = node.moduleSpecifier.text;
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return [];
    const name = path.join(path.dirname(file), specifier);
    const stem = name.replace(/\.(?:[cm]?js|jsx)$/i, '');
    const target = [name, ...['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '/index.ts', '/index.tsx', '/index.js']
      .map(ext => stem + ext)].find(candidate => files.has(candidate));
    return target ? [{ target, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 }] : [];
  });
}

async function attachTestFiles(unified, proof) {
  if (!proof) return;
  const nodes = new Map(unified.nodes.filter(node => node.revisionSide !== 'base').map(node => [node.id, node]));
  const owners = new Map();
  const folders = new Map();
  const pythonModules = new Map();
  const depth = node => nodes.has(node.parent) ? 1 + depth(nodes.get(node.parent)) : 0;
  function deepest(map, key, node, level) {
    const prior = map.get(key);
    if (!prior || level > prior.level) map.set(key, { level, nodes: [node] });
    else if (level === prior.level) prior.nodes.push(node);
  }
  for (const node of nodes.values()) {
    const code = node.files.filter(file => localPath(file) && !testFile.test(file) &&
      /\.(?:[cm]?[jt]sx?|pyi?|vue|svelte|astro|go|rs|java|kt|cs|rb|php|swift|c|cpp|h)$/i.test(file));
    if (!code.length) continue;
    const level = depth(node);
    for (const file of code) deepest(owners, file, node, level);
    const parts = commonFolder(code).split('/');
    for (let index = 0; index < parts.length; index++) deepest(folders, parts.slice(index).join('/'), node, level);
  }
  for (const file of owners.keys()) {
    if (!/\.py$/i.test(file)) continue;
    const parts = file.replace(/(?:\/__init__)?\.py$/, '').split('/');
    for (let index = 0; index < parts.length; index++) {
      const name = parts.slice(index).join('.');
      if (!pythonModules.has(name)) pythonModules.set(name, []);
      pythonModules.get(name).push(file);
    }
  }

  const unattached = [];
  const unattachedReasons = {};
  const testReports = [];
  const callsByTest = new Map();
  for (const edge of unified.intentAnalysis?.edges ?? []) {
    const { file } = edge.from;
    if (!proof.files.has(file) || !proofPath.test(file) || !owners.has(edge.to.file)) continue;
    const site = edge.sites.find(site => proof.siteKinds.get(site) === 'call');
    if (!site) continue;
    if (!callsByTest.has(file)) callsByTest.set(file, []);
    callsByTest.get(file).push({ target: edge.to.file, line: site.line });
  }
  let attachedCount = 0;
  const files = [...proof.files.keys()].sort();
  for (const file of files) {
    if (reportPath.test(file)) {
      testReports.push({ file, line: 1 });
      continue;
    }
    const text = sourcePath.test(file) ? await proof.read(file) : undefined;
    const matches = new Map();
    function add(candidates, method, line, targetFile) {
      for (const node of candidates ?? []) if (!matches.has(node)) {
        matches.set(node, { file, line, method, ...(targetFile && { targetFile }) });
      }
    }
    if (text !== undefined) for (const { target, line } of testImports(file, text, owners, pythonModules)) {
      add(owners.get(target)?.nodes, 'import', line, target);
    }
    for (const { target, line } of callsByTest.get(file) ?? []) add(owners.get(target)?.nodes, 'call', line, target);
    if (!matches.size) {
      const target = file.replace(/\.(?:test|spec)(?=\.[cm]?[jt]sx?$)/i, '');
      add(owners.get(target)?.nodes, 'colocated', 1, target);
    }
    if (!matches.size) {
      const parts = file.split('/');
      const tests = parts.findIndex(part => /^(?:tests|__tests__)$/i.test(part));
      let mirror = parts.slice(tests + 1, -1);
      if (/^(?:unit|integration|e2e)$/i.test(mirror[0] ?? '')) mirror = mirror.slice(1);
      if (tests >= 0 && mirror.length) add(folders.get(mirror.join('/'))?.nodes, 'mirrored', 1);
    }
    if (matches.size) {
      attachedCount++;
      for (const [node, record] of matches) (node.testFiles ??= []).push(record);
    } else {
      const reason = sourcePath.test(file) && text === undefined ? 'Test source unavailable' : 'No imported, colocated, or mirrored code owner';
      unattached.push({ file, line: 1, reason });
      unattachedReasons[reason] = (unattachedReasons[reason] ?? 0) + 1;
    }
  }
  unified.testFiles = { attachedCount, unattachedCount: unattached.length, unattached: unattached.slice(0, 20), unattachedReasons,
    reportCount: testReports.length, reports: testReports.slice(0, 20), ...(proof.partial && { partial: true }) };
}

function unifiedOverview(model, intent, docs) {
  const preview = (items, count = items?.length) => ({ count: count ?? 0, items: items?.slice(0, 20) ?? [] });
  return {
    unattachedClaims: preview(intent?.unlinked, intent?.unlinkedCount),
    unattachedTestFiles: preview(model.testFiles?.unattached, model.testFiles?.unattachedCount),
    modulesWithoutCode: preview(docs?.withoutCode)
  };
}

module.exports = { prepareUnifiedSide, attachTestFiles, unifiedOverview };
