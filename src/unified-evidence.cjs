'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { posix: path, join } = require('node:path');
const ts = require('typescript');
const { localPath, localFile, sourceGraph } = require('./snapshot.cjs');
const { localGit } = require('./architecture-history.cjs');
const { readSource } = require('./polyglot.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { commonFolder, gitInventory, localInventory, markdownLines, readmeParagraph, OVERVIEW_READMES } = require('./doc-structure.cjs');
const { httpHandler, neo4jOperations, storeAdapterOperations, providerEndpoints, testFile } = require('./system-facts.cjs');
const { boundedFlowEvidence } = require('./system-model.cjs');
const { isNamedTest, testDirectory, evidenceOnlyFile } = require('./unified-model.cjs');

const FILE_BYTES = 2 * 1024 * 1024;
const TOTAL_BYTES = 48 * 1024 * 1024;
const runtimePrefix = 'box:@runtime/';
const reportPath = /(?:^|\/)(?:junit[^/]*\.xml|coverage\.xml|coverage\/coverage-summary\.json)$/i;
const supportDirectory = /(?:^|\/)(?:__(?:fixtures|helpers|mocks)__|fixtures?|helpers?|support)\//i;
const supportName = /^(?:conftest\.py$|test[-_.]?utils|test[-_.]?(?:util|fixtures?|helpers?|support)(?:[-_.]|$)|(?:fixtures?|helpers?)(?:[-_.]|$)|.+[-_.](?:fixtures?|helpers?)\.)/i;
const scriptPath = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const sourcePath = /\.(?:py|[cm]?[jt]s|[jt]sx)$/i;
const location = ({ file, line }) => JSON.stringify([file, line]);
const supportFile = file => supportDirectory.test(file) || supportName.test(path.basename(file));
const normalizedSource = text => text.replace(/\r\n?|[\v\f\x1c-\x1e\x85\u2028\u2029]/g, '\n');
const sourceHash = text => createHash('sha256').update(normalizedSource(text).replace(/\n$/, '')).digest('hex').slice(0, 16);

function definesTests(file, text) {
  if (!text) return false;
  if (/\.py$/i.test(file)) return /^[ \t]*(?:async[ \t]+)?def[ \t]+test_\w+[ \t]*\(/m.test(withoutPythonStrings(text));
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  function hasTest(node) {
    return (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
      /^(test|it|describe)$/.test(node.expression.text)) || ts.forEachChild(node, hasTest);
  }
  return hasTest(source);
}

function withoutPythonStrings(text) {
  return text.replace(/("""|''')[\s\S]*?\1/g, value => value.replace(/[^\n]/g, ' '));
}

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
    const expected = analysis.files.get(file).contentHash;
    if ((verifyHashes || /^[a-f0-9]{16}$/.test(expected ?? '')) && sourceHash(source) !== expected) continue;
    const classify = callSiteClassifier(file, normalizedSource(source));
    for (const edge of edges) for (const site of edge.sites) {
      kinds.set(site, classify(site, edge.to.qualifiedName));
    }
  }
  return kinds;
}

function callSiteClassifier(file, text) {
  // CodeBoarding's v1 export uses one-based columns. The importer also accepts zero at line start.
  const offset = column => Number.isSafeInteger(column) && column >= 0 ? Math.max(0, column - 1) : -1;
  if (/\.pyi?$/i.test(file)) {
    const lines = text.replace(/("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g,
      value => value.replace(/[^\n]/g, ' ')).split('\n');
    return ({ line, column }, qualifiedName) => {
      const row = lines[line - 1];
      const start = offset(column);
      if (!row || start < 0 || /[\p{ID_Continue}]/u.test(row[start - 1] ?? '')) return 'unknown';
      const name = /^[\p{ID_Start}_][\p{ID_Continue}]*/u.exec(row.slice(start))?.[0];
      if (!name) return 'unknown';
      return name === qualifiedName?.split('.').at(-1) && /^\s*\(/.test(row.slice(start + name.length)) &&
        !/\b(?:def|class)\s*$/.test(row.slice(0, start)) ? 'call' : 'reference';
    };
  }
  if (!scriptPath.test(file)) return () => 'unknown';
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lineStarts = source.getLineStarts();
  return ({ line, column }, qualifiedName) => {
    const start = offset(column);
    const lineStart = lineStarts[line - 1];
    const position = lineStart + start;
    if (start < 0 || lineStart === undefined || position >= (lineStarts[line] ?? text.length)) return 'unknown';
    const token = ts.getTokenAtPosition(source, position);
    if (!ts.isIdentifier(token) || token.getStart(source) !== position) return 'unknown';
    if (token.text !== qualifiedName?.split('.').at(-1)) return 'reference';
    let tag = token;
    while (ts.isPropertyAccessExpression(tag.parent)) tag = tag.parent;
    const jsx = tag.parent;
    if ((ts.isJsxOpeningElement(jsx) || ts.isJsxSelfClosingElement(jsx)) && jsx.tagName === tag) return 'render';
    let expression = token;
    if (ts.isPropertyAccessExpression(expression.parent) && expression.parent.name === expression) expression = expression.parent;
    while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
    const invocation = expression.parent;
    return (ts.isCallExpression(invocation) || ts.isNewExpression(invocation)) && invocation.expression === expression ?
      'call' : 'reference';
  };
}

const composeName = /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i;
const providerKinds = new Set(['db', 'llm', 'queue', 'storage']);

// Host names that mean this provider: its box name and title plus compose services running its image.
async function providerHosts(node, read) {
  const name = node.id.slice(runtimePrefix.length).toLowerCase();
  const hosts = new Set([name, String(node.title ?? '').toLowerCase(), ...(node.tech ?? []).map(tech => String(tech).toLowerCase())]);
  hosts.delete('');
  for (const file of node.runtimeEvidence ?? []) {
    const text = composeName.test(file) && await read(file);
    if (!text) continue;
    for (const block of text.split(/^(?=  [\w.-]+:[ \t]*$)/m)) {
      const service = /^  ([\w.-]+):[ \t]*$/m.exec(block)?.[1];
      if (service && new RegExp('^\\s+image:\\s*\\S*\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'm').test(block)) {
        hosts.add(service.toLowerCase());
      }
    }
  }
  return hosts;
}

async function refreshRuntimeEvidence(root, model, read, pythonOptions, signal) {
  if (model?.meta?.runtimeDetected !== true) return model;
  const nodes = new Map(model.nodes.map(node => [node.id, node]));
  const has = (edge, kind) => edge.evidence?.some(site => site.kind === kind);
  const neo4j = model.edges.filter(edge => edge.kind === 'db' && edge.to === runtimePrefix + 'neo4j' && !has(edge, 'operation'));
  const adapters = model.edges.filter(edge => edge.kind === 'db' && nodes.get(edge.to)?.kind === 'store' && !has(edge, 'adapter'));
  const endpoints = model.edges.filter(edge => providerKinds.has(edge.kind) && ['store', 'external'].includes(nodes.get(edge.to)?.kind) &&
    !has(edge, 'endpoint'));
  const http = model.edges.filter(edge => edge.kind === 'http' && nodes.get(edge.to)?.kind === 'service' &&
    edge.evidence?.some(site => !site.handler && site.side !== 'to' && localPath(site.file)));
  if (!neo4j.length && !adapters.length && !endpoints.length && !http.length) return model;
  const replacements = new Map();
  const extend = (edge, sites) => {
    if (sites.length) replacements.set(edge, boundedFlowEvidence([...(replacements.get(edge) ?? edge.evidence ?? []), ...sites]));
  };
  for (const edge of neo4j) {
    const operationSites = [];
    for (const file of nodes.get(edge.from)?.code ?? []) {
      if (!/\.py$/i.test(file) || testFile.test(file)) continue;
      const text = await read(file);
      if (text === undefined) continue;
      for (const line of neo4jOperations(text)) operationSites.push({ file, line, kind: 'operation' });
    }
    extend(edge, operationSites);
  }
  for (const edge of adapters) {
    const store = (nodes.get(edge.to).id.slice(runtimePrefix.length).toLowerCase().replace(/^postgresql$/, 'postgres')
      .replace(/^mongo$/, 'mongodb'));
    const sites = [];
    for (const file of nodes.get(edge.from)?.code ?? []) {
      if (!/\/(?:neo4j|postgres(?:ql)?|redis|mongo(?:db)?|mysql|mariadb)\//i.test('/' + file) || !sourcePath.test(file)) continue;
      const text = await read(file);
      if (text === undefined) continue;
      // The first operation per file is enough to locate the adapter; the rest would crowd out driver creation.
      const [first] = storeAdapterOperations(file, text).filter(row => row.store === store);
      if (first) sites.push({ file: first.file, line: first.line, kind: first.kind, rule: first.rule });
    }
    extend(edge, sites);
  }
  for (const edge of endpoints) {
    const hosts = await providerHosts(nodes.get(edge.to), read);
    const perFile = [];
    for (const file of nodes.get(edge.from)?.code ?? []) {
      if (!sourcePath.test(file) || testFile.test(file)) continue;
      const text = await read(file);
      if (text !== undefined) perFile.push(providerEndpoints(file, text, hosts));
    }
    // One location per file first, so the bounded evidence spans the code that holds endpoints.
    extend(edge, [...perFile.map(rows => rows.slice(0, 1)), ...perFile.map(rows => rows.slice(1))].flat());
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
    for (const file of OVERVIEW_READMES) {
      const text = await read(file);
      if (text !== undefined) description = readmeParagraph(file, markdownLines(text));
      if (description) break;
    }
  }
  let proof;
  try {
    const select = file => reportPath.test(file) || isNamedTest(file) || testDirectory.test(file);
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
    const code = withoutPythonStrings(text);
    for (const match of code.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|[^\n#]+)/gm)) {
      const [, name, names] = match;
      const line = text.slice(0, match.index).split('\n').length;
      for (const binding of names.replace(/#[^\n]*|[()]/g, '').split(',')) {
        const symbol = /^\s*(\w+|\*)/.exec(binding)?.[1];
        if (!symbol) continue;
        const children = modules(name + (name.endsWith('.') ? '' : '.') + symbol);
        const matches = children.length ? children : modules(name);
        if (matches.length === 1) results.push({ target: matches[0], line, symbol });
      }
    }
    for (const match of code.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
      const line = text.slice(0, match.index).split('\n').length;
      for (const binding of match[1].split(',')) {
        const symbol = /^\s*([\w.]+)/.exec(binding)?.[1];
        const matches = symbol && modules(symbol);
        if (matches?.length === 1) results.push({ target: matches[0], line, symbol });
      }
    }
    return results;
  }
  if (!sourcePath.test(file)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  return source.statements.flatMap(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier)) return [];
    const clause = node.importClause;
    if (clause?.isTypeOnly) return [];
    const specifier = node.moduleSpecifier.text;
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return [];
    const name = path.join(path.dirname(file), specifier);
    const stem = name.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, '');
    const target = [name, ...['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js']
      .map(ext => stem + ext)].find(candidate => files.has(candidate));
    if (!target) return [];
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const { name: defaultName, namedBindings } = clause ?? {};
    const symbols = defaultName ? ['default'] : [];
    if (namedBindings && ts.isNamedImports(namedBindings)) {
      for (const binding of namedBindings.elements) {
        if (!binding.isTypeOnly) symbols.push((binding.propertyName ?? binding.name).text);
      }
      if (!namedBindings.elements.length) symbols.push('*');
    } else if (!clause || namedBindings) {
      symbols.push('*');
    }
    return symbols.map(symbol => ({ target, line, symbol }));
  });
}

function colocatedSubject(file) {
  const name = path.basename(file);
  const subject = name.replace(/^test_(?=.*\.py$)|_test(?=\.(?:py|go)$)|\.(?:test|spec)(?=\.[^.]+$)/gi, '');
  return subject !== name ? path.join(path.dirname(file), subject) : undefined;
}

function nameMatches(file, node, target) {
  const words = text => text.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const names = new Set(words(path.basename(colocatedSubject(file) ?? file, path.extname(file)))
    .filter(word => !['test', 'tests', 'spec'].includes(word)));
  const targetName = path.basename(target, path.extname(target));
  const phrases = [node.title ?? '', path.basename(path.dirname(target)), targetName].map(words);
  return new Set(phrases.filter(phrase => phrase.every(word => names.has(word))).flat()).size;
}

function mirroredOwners(file, folders) {
  const parts = file.split('/');
  const testFolder = parts.findIndex(part => /^(?:tests|__tests__)$/i.test(part));
  if (testFolder < 0) return [];
  let mirror = parts.slice(testFolder + 1, -1);
  if (/^(?:unit|integration|e2e)$/i.test(mirror[0] ?? '')) mirror = mirror.slice(1);
  return mirror.length ? folders.get(mirror.join('/'))?.nodes ?? [] : [];
}

async function attachTestFiles(unified, proof) {
  if (!proof) return;
  const nodes = new Map(unified.nodes.filter(node => node.revisionSide !== 'base').map(node => [node.id, node]));
  const owners = new Map();
  const folders = new Map();
  const pythonModules = new Map();
  const runtimeInventory = new Map();
  const depth = node => nodes.has(node.parent) ? 1 + depth(nodes.get(node.parent)) : 0;
  const runtimeByOwner = new Map();
  function runtimeOwner(node) {
    if (!node) return;
    if (!runtimeByOwner.has(node.id)) {
      runtimeByOwner.set(node.id, node.source === 'runtime' ? node.id : runtimeOwner(nodes.get(node.parent)));
    }
    return runtimeByOwner.get(node.id);
  }
  function deepest(map, key, node, level) {
    const prior = map.get(key);
    if (!prior || level > prior.level) map.set(key, { level, nodes: [node] });
    else if (level === prior.level) prior.nodes.push(node);
  }
  for (const node of nodes.values()) {
    if (node.source === 'runtime') for (const file of node.files) {
      if (!proof.files.has(file)) continue;
      if (!runtimeInventory.has(file)) runtimeInventory.set(file, new Set());
      runtimeInventory.get(file).add(node.id);
    }
    const code = node.files.filter(file => localPath(file) && !testFile.test(file) && !isNamedTest(file) && !supportFile(file) &&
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
    if (!proof.files.has(file) || !owners.has(edge.to.file)) continue;
    const site = edge.sites.find(site => proof.siteKinds.get(site) === 'call');
    if (!site) continue;
    if (!callsByTest.has(file)) callsByTest.set(file, []);
    callsByTest.get(file).push({ target: edge.to.file, line: site.line, symbol: edge.to.qualifiedName.split('.').at(-1) });
  }
  const tests = [];
  const testSourceHashes = new Map();
  const runtimeTests = new Map();
  const importedByTests = new Map();
  for (const file of [...proof.files.keys()].sort()) {
    if (reportPath.test(file)) {
      testReports.push({ file, line: 1 });
      continue;
    }
    const named = isNamedTest(file);
    if ((!named && !sourcePath.test(file)) || supportFile(file) || /^(?:readme(?:\.|$)|__init__\.py$)/i.test(path.basename(file))) continue;
    const source = await proof.read(file);
    const text = source === undefined ? undefined : normalizedSource(source);
    if (!named && !(testDirectory.test(file) && definesTests(file, text))) continue;
    if (text !== undefined) testSourceHashes.set(file, sourceHash(text));
    const imports = text === undefined ? [] : testImports(file, text, owners, pythonModules);
    const subject = colocatedSubject(file);
    const targets = new Set(imports.map(({ target }) => target));
    const directOwners = [...targets, subject, ...(callsByTest.get(file) ?? []).map(call => call.target)]
      .flatMap(target => owners.get(target)?.nodes ?? []);
    const mirrors = mirroredOwners(file, folders);
    const runtimes = new Set([...(runtimeInventory.get(file) ?? []),
      ...(directOwners.length ? directOwners : mirrors).map(runtimeOwner).filter(Boolean)]);
    for (const runtime of runtimes) runtimeTests.set(runtime, (runtimeTests.get(runtime) ?? 0) + 1);
    for (const target of targets) importedByTests.set(target, (importedByTests.get(target) ?? 0) + 1);
    tests.push({ file, imports, subject, mirrors, unavailable: text === undefined });
  }

  let attachedCount = 0;
  const analysedFiles = unified.intentAnalysis?.files;
  for (const { file, imports, subject, mirrors, unavailable } of tests) {
    const matches = new Map();
    const subjectOwners = owners.get(subject)?.nodes ?? [];
    const regular = [], hubs = [];
    // Count each importing test once and compare within the target's runtime boundary.
    for (const { target, line, symbol } of imports) {
      for (const node of owners.get(target).nodes) {
        const runtime = runtimeOwner(node);
        const hub = runtime && (!analysedFiles || analysedFiles.has(target)) &&
          importedByTests.get(target) * 4 > runtimeTests.get(runtime);
        (hub ? hubs : regular).push({ target, line, symbol, node });
      }
    }
    const direct = (callsByTest.get(file) ?? []).flatMap(call =>
      owners.get(call.target).nodes.map(node => ({ ...call, node })));
    const imported = regular.length || subjectOwners.length ? regular : hubs;
    const citations = [...imported, ...direct];
    for (const { target, line, symbol, node } of citations) {
      const score = nameMatches(file, node, target);
      const prior = matches.get(node);
      const candidate = prior ?? { symbols: new Set(), score: -1 };
      candidate.symbols.add(JSON.stringify([target, symbol]));
      if (score > candidate.score || score === candidate.score && line < candidate.line) {
        Object.assign(candidate, { score, method: score ? 'name' : 'import', line, targetFile: target });
      }
      matches.set(node, candidate);
    }
    for (const node of subjectOwners) matches.set(node, { method: 'colocated', line: 1, targetFile: subject,
      score: 0, symbols: matches.get(node)?.symbols ?? new Set() });
    if (!matches.size) {
      for (const node of mirrors) {
        matches.set(node, { method: 'mirrored', line: 1, score: 0, symbols: new Set() });
      }
    }
    if (matches.size) {
      attachedCount++;
      const ranked = [...matches].sort(([a, x], [b, y]) => Number(y.method === 'colocated') - Number(x.method === 'colocated') ||
        y.score - x.score || y.symbols.size - x.symbols.size || a.id.localeCompare(b.id));
      for (const [index, [node, { line, method, targetFile }]] of ranked.entries()) {
        (node.testFiles ??= []).push({ file, line, method, ...(targetFile && { targetFile }), ...(index === 0 && { primary: true }) });
      }
    } else {
      const reason = unavailable ? 'Test source unavailable' : 'No imported, colocated, or mirrored code owner';
      unattached.push({ file, line: 1, reason });
      unattachedReasons[reason] = (unattachedReasons[reason] ?? 0) + 1;
    }
  }
  unified.testFiles = { attachedCount, unattachedCount: unattached.length, unattached: unattached.slice(0, 20), unattachedReasons,
    reportCount: testReports.length, reports: testReports.slice(0, 20), ...(proof.partial && { partial: true }) };
  return testSourceHashes;
}

function unifiedOverview(model, intent, docs) {
  const preview = (items, count = items?.length) => ({ count: count ?? 0, items: items?.slice(0, 20) ?? [] });
  return {
    unattachedClaims: preview(intent?.unlinked, intent?.unlinkedCount),
    unattachedTestFiles: preview(model.testFiles?.unattached, model.testFiles?.unattachedCount),
    modulesWithoutCode: preview(docs?.withoutCode)
  };
}

const listedSource = /\.(?:tsx?|jsx?|mjs|cjs|py|go|java|kt)$/i;
const SHOWN_LIMIT = 200;
const COVERAGE_EXPLANATION = 'Files without functions or classes (for example configuration, route tables, shared client objects), ' +
  'and files excluded by .codeboardingignore, are not analysed.';
const parentFolder = file => file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';

// A small gitignore subset: comments, negation, trailing slash, anchoring, *, ** and ?.
function ignoreMatcher(text) {
  const rules = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    if (negated) line = line.slice(1);
    const directory = line.endsWith('/');
    line = line.replace(/\/+$/, '');
    if (!line) continue;
    const anchored = line.includes('/');
    const body = line.replace(/^\//, '').replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\//g, '\u0000').replace(/\*\*/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
      .replace(/\u0000/g, '(?:.*/)?').replace(/\u0001/g, '.*');
    rules.push({ negated, directory, pattern: new RegExp('^' + (anchored ? '' : '(?:.*/)?') + body + '(/.*)?$') });
  }
  return file => {
    let ignored = false;
    for (const { negated, directory, pattern } of rules) {
      const match = pattern.exec(file);
      if (match && (!directory || match[1])) ignored = !negated;
    }
    return ignored;
  };
}

async function trackedFiles(root, commit) {
  if (commit) return [...(await gitInventory(root, commit, file => listedSource.test(file))).files.keys()];
  const listing = await localGit(root, ['ls-files', '-z', '--', '.'], { maxBuffer: 16 * 1024 * 1024 });
  return listing.split('\0').filter(file => file && listedSource.test(file));
}

// The engine indexes only files with functions or classes. Name the tracked source files it left out on the box they sit in.
async function attachUnanalysedFiles(unified, { root, commit, analysis } = {}) {
  if (!root || !analysis) return;
  const resolved = await fs.realpath(root).catch(() => undefined);
  if (!resolved) return;
  let tracked;
  try {
    tracked = await trackedFiles(resolved, commit);
  } catch {
    return;
  }
  let ignored = () => false;
  if (!commit) {
    const target = await localFile(resolved, '.codeboardingignore').catch(() => null);
    const text = target && await fs.readFile(target, 'utf8').then(value => value.slice(0, 256 * 1024), () => undefined);
    if (text) ignored = ignoreMatcher(text);
  }
  const nodes = unified.nodes.filter(node => node.revisionSide !== 'base');
  const byId = new Map(nodes.map(node => [node.id, node]));
  const depth = node => { let count = 0; for (let next = byId.get(node.parent); next; next = byId.get(next.parent)) count++; return count; };
  const byFolder = new Map();
  for (const node of nodes) {
    const here = new Map();
    for (const file of node.files ?? []) here.set(parentFolder(file), (here.get(parentFolder(file)) ?? 0) + 1);
    for (const [folder, count] of here) {
      if (!byFolder.has(folder)) byFolder.set(folder, []);
      byFolder.get(folder).push({ node, count, depth: depth(node) });
    }
  }
  const runtime = nodes.filter(node => node.source === 'runtime' && node.id.startsWith(runtimePrefix) &&
    !node.id.slice(runtimePrefix.length).startsWith('@')).map(node => ({ node, folder: node.id.slice(runtimePrefix.length) }))
    .sort((a, b) => b.folder.length - a.folder.length);
  const home = file => {
    const [best] = (byFolder.get(parentFolder(file)) ?? []).filter(({ node }) => node.id !== 'box:@cb-outside')
      .sort((a, b) => b.depth - a.depth || b.count - a.count || a.node.id.localeCompare(b.node.id));
    if (best) return best.node;
    return runtime.find(({ folder }) => folder === '.' || file.startsWith(folder + '/'))?.node;
  };
  const known = analysis.files;
  const by = { unanalysed: 0, ignored: 0, unplaced: 0 };
  const attached = new Map();
  for (const file of [...new Set(tracked)].sort()) {
    // Package markers carry no code to show.
    if (!localPath(file) || known.has(file) || evidenceOnlyFile(file) || file.split('/').at(-1) === '__init__.py') continue;
    if (ignored(file)) {
      by.ignored++;
      continue;
    }
    const node = home(file);
    if (!node) {
      by.unplaced++;
      continue;
    }
    by.unanalysed++;
    if (!attached.has(node)) attached.set(node, []);
    attached.get(node).push(file);
  }
  for (const [node, files] of attached) {
    node.unanalysedFiles = files.slice(0, SHOWN_LIMIT);
    if (files.length > SHOWN_LIMIT) node.unanalysedFilesMore = files.length - SHOWN_LIMIT;
  }
  const engine = analysis.coverage?.not_analyzed_by_reason ?? {};
  const engineLabels = { codeboardingignore: 'excluded by .codeboardingignore', other: 'other (no functions or classes, or not source code)' };
  const reasons = [
    { id: 'no-functions', label: 'tracked source {files} without functions or classes, shown on their boxes', count: by.unanalysed },
    ...(by.ignored ? [{ id: 'ignored', label: 'tracked source {files} excluded by .codeboardingignore', count: by.ignored }] : []),
    ...(by.unplaced ? [{ id: 'unplaced', label: 'tracked source {files} not placed in any box', count: by.unplaced }] : []),
    ...Object.entries(engine).filter(([, count]) => Number.isFinite(count) && count > 0).map(([reason, count]) =>
      ({ id: 'engine-' + reason, label: '{files} reported by the engine as ' + (engineLabels[reason] ?? reason), count }))
  ].map(({ label, count, ...rest }) => ({ ...rest, count, label: label.replace('{files}', count === 1 ? 'file' : 'files') }));
  unified.coverageNote = { explanation: COVERAGE_EXPLANATION, reasons,
    text: reasons.map(({ count, label }) => `${count} ${label}`).join('; ') + '. ' + COVERAGE_EXPLANATION };
}

const evidenceSourcePath = file => sourcePath.test(file) || isNamedTest(file) || reportPath.test(file);

module.exports = { refreshRuntimeEvidence, prepareUnifiedSide, attachTestFiles, attachUnanalysedFiles, ignoreMatcher, unifiedOverview, sourceHash, callSiteClassifier, evidenceSourcePath };
