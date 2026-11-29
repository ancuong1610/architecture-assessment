'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ts = require('typescript');
const { localFile, localPath, readJson } = require('./snapshot.cjs');
const { assessmentTemporary } = require('./repository-hygiene.cjs');
const { urlTarget, configDirectory, inConfigDirectory, testFile } = require('./system-facts.cjs');

const MODEL_PATH = '.architecture-assessment/model.json';
const configGroupTitle = 'Config & docs';
const runtimePrefix = 'box:@runtime/';
const beneath = (file, directory) => directory === '.' || file === directory || file.startsWith(directory + '/');
const display = { neo4j: 'Neo4j', ollama: 'Ollama', openai: 'OpenAI', mongodb: 'MongoDB', postgres: 'PostgreSQL',
  redis: 'Redis', s3: 'S3 storage' };
const providerRoles = new Map([
  ['neo4j', 'Graph database'],
  ['postgres', 'Relational database'],
  ['pg', 'Relational database'],
  ['redis', 'Cache / key-value store'],
  ['mongodb', 'Document database'],
  ['ollama', 'Local LLM runtime'],
  ['openai', 'OpenAI API'],
  ['anthropic', 'Anthropic API'],
  ['s3', 'Object storage']
]);
const providerKind = fact => fact.kind === 'driver' || fact.kind === 'queue' && fact.target === 'redis' ? 'store' :
  ['llm', 'storage'].includes(fact.kind) ? 'external' : undefined;
const titleFor = name => Object.hasOwn(display, name) ? display[name] :
  (name.replace(/[-_.]+/g, ' ').trim() || 'Project').replace(/^./, letter => letter.toUpperCase());
const joinedTitle = (merged, id) => [...merged, id]
  .map(folder => titleFor(path.posix.basename(folder.slice('box:'.length)))).join(' / ');
const configOrDoc = name =>
  /^(?:\.|readme|tsconfig|dockerfile(?:[.-]|$))/i.test(name) ||
  /^(?:package\.json|npm-shrinkwrap\.json|pyproject\.toml|pipfile|(?:docker-)?compose(?:[.-].*)?\.ya?ml)$/i.test(name) ||
  /^(?:test[-_.]setup|vitest[-_.]setup|setup[-_.]vitest|setupTests)(?:[.-]|$)/i.test(name) ||
  /\.config\.|\.(?:md|mdx|rst|adoc|lockb?)$|(?:^|[-.])lock\.[^.]+$/i.test(name);
const sourceFile = /\.(?:[cm]?[jt]sx?|py[iw]?|rb|go|rs|java|kts?|scala|swift|php|cs|c|cpp|cc|h|hpp|vue|svelte|astro|sh|lua|exs?|erl|hrl|clj[cs]?|html?|css|scss|sass|less|sql)$/i;

function annotateRuntimeLeaf(node) {
  if (node?.children?.length !== 0 || typeof node.id !== 'string' || !node.id.startsWith(runtimePrefix)) return node;
  if (node.kind === 'actor') return { ...node, role: 'People using the apps', tech: [] };
  if (node.kind !== 'store' && node.kind !== 'external') return node;
  // Runtime provider IDs start with the detected target and may end in a kind suffix.
  const target = node.id.slice(runtimePrefix.length).split('/', 1)[0];
  return { ...node, role: providerRoles.get(target.toLowerCase()) ?? 'External system', tech: [target] };
}

function boilerplate(file, excerpts) {
  const name = path.posix.basename(file);
  if (name === 'conftest.py') return true;
  if (!['__init__.py', 'index.ts', 'index.js'].includes(name)) return false;
  const text = excerpts?.get(file);
  // Fact collection caps excerpts at 1,200 characters. Keep the card if later code may be missing.
  if (text === undefined || text.length >= 1200) return false;
  if (name === '__init__.py') return text.split(/\r?\n/).filter(line => line.trim()).length < 20;
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
  return !source.parseDiagnostics.length && source.statements.some(statement => ts.isExportDeclaration(statement)) &&
    source.statements.every(statement => ts.isEmptyStatement(statement) ||
      ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier));
}

function tree(files, packages) {
  const nodes = new Map();
  function add(file, kind) {
    if (nodes.has(file)) return nodes.get(file);
    const name = path.posix.basename(file);
    const item = { path: file, kind, title: kind === 'file' ? name : titleFor(name),
      files: [], children: [] };
    nodes.set(file, item);
    if (file !== '.') {
      const directory = path.posix.dirname(file);
      add(directory, packages.has(directory) ? 'package' : 'folder').children.push(item);
    }
    return item;
  }
  for (const file of files) {
    add(file, 'file').files.push(file);
    let directory = path.posix.dirname(file);
    while (directory !== '.') {
      nodes.get(directory).files.push(file);
      directory = path.posix.dirname(directory);
    }
    nodes.get('.').files.push(file);
  }
  return nodes;
}

function group(children, parent, limit = 9) {
  if (children.length <= limit) return children;
  const order = [...children].sort((a, b) => b.files.length - a.files.length || a.path.localeCompare(b.path));
  const rest = order.slice(limit - 1);
  const supporting = parent + '/@supporting';
  return [...order.slice(0, limit - 1), {
    path: supporting, id: 'box:' + supporting, kind: 'folder', title: 'Supporting',
    files: [...new Set(rest.flatMap(item => item.files))].sort(), children: group(rest, supporting), grouped: true
  }];
}

function compactFolder(item, configFiles, hasCode) {
  if (!['folder', 'package'].includes(item.kind)) return item;
  let deepest = item;
  const merged = [];
  const config = [];
  while (true) {
    const children = deepest.children.filter(child => !configFiles.has(child.path));
    const [child] = children;
    if (children.length !== 1 || !['folder', 'package'].includes(child.kind) || !hasCode(child)) break;
    config.push(...deepest.children.filter(child => configFiles.has(child.path)));
    merged.push('box:' + deepest.path);
    deepest = child;
  }
  if (!merged.length) return item;
  return { ...deepest, title: joinedTitle(merged, 'box:' + deepest.path), files: item.files, scopePath: item.path,
    children: [...deepest.children, ...config], merged };
}

function structuralChildren(item, configFiles, boilerplateFiles, hasCode) {
  const config = item.children.filter(child => configFiles.has(child.path));
  const hidden = child => child.kind !== 'file' && configDirectory(path.posix.basename(child.path));
  const hiddenFolders = new Set(item.children.filter(hidden));
  const grouped = hiddenFolders.size || config.length && (hasCode(item) || config.some(child => boilerplateFiles.has(child.path)));
  const children = (grouped ? item.children.filter(child => !configFiles.has(child.path)) : item.children)
    .filter(child => !hiddenFolders.has(child))
    .map(child => compactFolder(child, configFiles, hasCode));
  if (!grouped) return group(children, item.path);
  const leaves = child => child.kind === 'file' ? [child] : child.children.flatMap(leaves);
  config.push(...[...hiddenFolders].flatMap(leaves));
  const directory = item.path + '/@config';
  return [...group(children, item.path, 8), {
    path: directory, kind: 'folder', title: configGroupTitle, files: config.flatMap(child => child.files).sort(),
    children: group(config, directory), grouped: true
  }];
}

function matchingRoutes(client, routes) {
  const method = typeof client.detail === 'string' ? client.detail : undefined;
  const segments = value => value.split(/[?#]/, 1)[0].split('/').filter(Boolean);
  const source = segments(urlTarget(client.target)?.path ?? client.target);
  const variable = /^\{[^{}]+\}$|^:[\w-]+$/;
  let best = -1;
  const matches = new Set();
  for (const route of routes) {
    if (method && route.detail && !['ALL', 'ROUTE', 'API_ROUTE', method].includes(route.detail)) continue;
    const pattern = segments(route.target);
    const wildcard = pattern.at(-1) === '*';
    if (wildcard) pattern.pop();
    if ((!pattern.length && source.length && !wildcard) || pattern.length > source.length ||
        !pattern.every((part, index) => part === source[index] || variable.test(part))) continue;
    const rank = pattern.length * (source.length + 1) + pattern.filter(part => !variable.test(part)).length;
    if (rank < best) continue;
    if (rank > best) matches.clear();
    matches.add(route.unit);
    best = rank;
  }
  return [...matches];
}

function partitionMonolith(split, structure, graph, hasCode) {
  const root = split && structure.get(split.directory);
  if (!root) return;
  const children = new Map(root.children.map(child => [child.path, child]));
  const runtime = new Map([...split.apps.keys(), ...split.services].map(directory => {
    const item = children.get(directory);
    return [directory, { ...item, files: [...item.files], children: [...item.children] }];
  }));
  const fileFolders = new Map(root.children.flatMap(child => child.files.map(file => [file, child.path])));
  const nodeFiles = new Map((graph.nodes ?? []).map(node => [node.id, node.file]));
  const imports = new Map();
  for (const edge of graph.edges ?? []) {
    if (edge.kind !== 'import' || !edge.file || inConfigDirectory(edge.file)) continue;
    const from = fileFolders.get(edge.file);
    const to = fileFolders.get(nodeFiles.get(edge.target));
    if (!runtime.has(from) || !to || runtime.has(to)) continue;
    if (!imports.has(to)) imports.set(to, new Map());
    const counts = imports.get(to);
    counts.set(from, (counts.get(from) ?? 0) + 1);
  }
  const shared = [];
  const sharedOwners = new Map();
  const services = [...split.services].sort();
  for (const child of root.children) {
    if (runtime.has(child.path)) continue;
    const counts = imports.get(child.path) ?? new Map();
    if (child.kind !== 'file' && !configDirectory(path.posix.basename(child.path)) && hasCode(child) &&
        [...counts.keys()].some(directory => split.apps.has(directory)) &&
        [...counts.keys()].some(directory => split.services.has(directory))) {
      shared.push(child);
      const [owner] = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) ||
        Number(split.services.has(b)) - Number(split.services.has(a)) || a.localeCompare(b));
      for (const file of child.files) sharedOwners.set(file, owner);
    } else {
      const owner = services.reduce((best, directory) =>
        (counts.get(directory) ?? 0) > (counts.get(best) ?? 0) ? directory : best);
      const service = runtime.get(owner);
      service.children.push(child);
      service.files.push(...child.files);
    }
  }
  const owners = new Map([...runtime].flatMap(([directory, item]) => item.files.map(file => [file, directory])));
  return { runtime, owners, shared, sharedOwners };
}

function runtimeTopology(facts, structural, partition) {
  const records = [];
  const links = [];
  const units = new Map(facts.units.map(unit => [unit.path, unit]));
  const byKind = new Map();
  const used = new Set();
  function add(kind, key, title, unit, evidence) {
    const index = kind + ':' + key;
    const existing = byKind.get(index);
    const establishingSites = [...new Map([...(existing?.establishingSites ?? []),
      ...evidence.filter(site => localPath(site.file) && Number.isSafeInteger(site.line) && site.line > 0)
        .map(({ file, line }) => ({ file, line }))].map(site => [site.file + '\0' + site.line, site])).values()];
    const runtimeEvidence = [...new Set(establishingSites.map(site => site.file))];
    const files = [...new Set([...(existing?.files ?? []), ...(structural.get(unit)?.files ?? []), ...runtimeEvidence])].sort();
    if (existing) {
      Object.assign(existing, { files, runtimeEvidence, establishingSites });
      return existing;
    }
    let id = runtimePrefix + key;
    while (used.has(id)) id += '/' + kind;
    used.add(id);
    const record = { id, path: unit ?? key, kind, title, files, runtimeEvidence, establishingSites,
      children: structural.get(unit)?.children ?? [] };
    byKind.set(index, record);
    records.push(record);
    return record;
  }
  const split = partition && facts.split;
  const sites = facts.runtime.filter(fact => fact.file && Number.isInteger(fact.line) && fact.line > 0).flatMap(fact => {
    if (!split) return [fact];
    if (fact.detail?.type === 'build' && beneath(fact.target, split.directory)) {
      const directory = [...partition.runtime.keys()].find(directory => beneath(fact.target, directory));
      if (directory) return [{ ...fact, target: directory }];
      return split.services.size === 1 ? [{ ...fact, target: [...split.services][0] }] : [];
    }
    if (fact.unit.startsWith('@compose/') || !beneath(fact.file, split.directory)) return [fact];
    const owner = partition.owners.get(fact.file) ?? (providerKind(fact) && partition.sharedOwners.get(fact.file));
    return owner ? [{ ...fact, unit: owner }] : [];
  });
  const ui = split ? [...split.apps].map(([directory, evidence]) => ({
    path: directory, name: path.posix.basename(directory) === 'app' && typeof split.name === 'string' ? split.name :
      path.posix.basename(directory), evidence
  })) : facts.units.filter(unit => unit.entry && (facts.apps ? facts.apps.has(unit.path) :
    structural.get(unit.path)?.files.some(file => /\.[jt]sx$/i.test(file))));
  const compose = sites.filter(fact => fact.kind === 'compose');
  const builds = new Map(compose.filter(fact => fact.detail?.type === 'build').map(fact => [fact.unit, fact]));
  const routes = sites.filter(fact => fact.kind === 'route' && fact.detail !== 'UI');
  const serverPaths = [...new Set([...(split?.services ?? []), ...routes.map(route => route.unit),
    ...[...builds.values()].map(build => build.target)])].filter(directory => !split?.apps.has(directory)).sort();
  const services = new Map();
  const apps = new Map();
  for (const unit of ui) {
    const fallback = structural.get(unit.path)?.files.find(file => /\.[jt]sx$/i.test(file));
    const evidence = unit.evidence ?? facts.entries?.get(unit.path) ?? (fallback && { file: fallback, line: 1 });
    const actor = add('actor', 'user', 'User', undefined, evidence ? [evidence] : []);
    const name = split || unit.path === '.' ? unit.name.split('/').at(-1) : path.posix.basename(unit.path);
    const title = titleFor(name);
    const app = add('app', unit.path, / app$/i.test(title) ? title : title + ' app', unit.path, evidence ? [evidence] : []);
    apps.set(unit.path, app);
    if (evidence) links.push({ from: actor.id, to: app.id, kind: 'runs', label: 'uses', evidence: [evidence] });
  }
  for (const directory of serverPaths) {
    const evidence = [...routes.filter(route => route.unit === directory), ...[...builds.values()].filter(build => build.target === directory)];
    const name = path.posix.basename(directory) || units.get(directory)?.name || 'Project';
    services.set(directory, add('service', directory, titleFor(name) + ' service', directory, evidence));
  }
  if (partition?.shared.length) {
    const children = partition.shared;
    records.push({ id: runtimePrefix + '@shared', path: '@shared', kind: 'folder', title: 'Shared code',
      files: children.flatMap(child => child.files).sort(), children });
  }

  const runtimeOwner = unit => services.get(unit) ?? apps.get(unit);
  const aliases = new Map([...builds].map(([unit, fact]) => [unit.slice('@compose/'.length), runtimeOwner(fact.target)]));
  function sourceOwner(fact, allowStructural = false) {
    if (fact.unit.startsWith('@compose/')) return aliases.get(fact.unit.slice('@compose/'.length));
    const owner = runtimeOwner(fact.unit) ??
      [...apps.values(), ...services.values()].filter(box => beneath(fact.file, box.path))
        .sort((a, b) => b.path.length - a.path.length)[0];
    if (owner || !allowStructural) return owner;
    const item = structural.get(fact.unit);
    if (item?.files.includes(fact.file)) return add(item.kind, item.path, item.title, item.path, []);
  }
  const providers = new Map();
  for (const fact of sites) {
    let kind = providerKind(fact);
    if (kind && !sourceOwner(fact, true)) continue;
    let name = fact.target;
    const image = fact.detail?.type === 'image';
    if (image) {
      name = fact.target.split('/').at(-1).split(/[:@]/, 1)[0];
      if (['neo4j', 'postgres', 'redis', 'mongo', 'mongodb', 'mysql', 'mariadb'].includes(name)) {
        kind = 'store';
        if (name === 'mongo') name = 'mongodb';
      } else if (['ollama', 'localai'].includes(name)) kind = 'external';
      else continue;
    }
    if (!kind) continue;
    const provider = add(kind, name, titleFor(name), undefined, [fact]);
    providers.set(fact, provider);
    if (image) aliases.set(fact.unit.slice('@compose/'.length), provider);
  }

  const clients = sites.filter(fact => fact.kind === 'client');
  const settings = [...compose.filter(fact => fact.detail?.type === 'environment'), ...clients.filter(fact => fact.detail?.type === 'base-url')];
  const loopback = host => ['localhost', '127.0.0.1', '[::1]'].includes(host);
  for (const client of clients.filter(fact => fact.detail?.type !== 'base-url')) {
    const app = apps.get(client.unit);
    const address = urlTarget(client.target);
    if (address && address.host.includes('.') && !loopback(address.host) && !aliases.has(address.host) && !services.has(address.host)) {
      const owner = sourceOwner(client, true);
      if (owner) {
        const provider = add('external', address.host, address.host, undefined, [client]);
        links.push({ from: owner.id, to: provider.id, kind: 'http', label: 'HTTP ' + address.path,
          evidence: [{ file: client.file, line: client.line }] });
      }
    }
    if (!app) continue;
    const targets = new Set();
    const endpoints = address ? [address] : settings.filter(fact =>
      (fact.unit === client.unit || builds.get(fact.unit)?.target === client.unit) &&
      ['http:', 'https:'].includes(fact.detail.protocol)).map(fact => fact.detail);
    for (const endpoint of endpoints) {
      const service = aliases.get(endpoint.host);
      if (service?.kind === 'service') targets.add(service);
      for (const [serviceUnit, node] of services) {
        if (endpoint.host === serviceUnit) targets.add(node);
        if (loopback(endpoint.host) && endpoint.port &&
            compose.some(fact => fact.detail?.type === 'port' && builds.get(fact.unit)?.target === serviceUnit &&
              (fact.target === endpoint.port || fact.target.split(':').at(-2) === endpoint.port))) {
          targets.add(node);
        }
      }
    }
    if (targets.size !== 1 && (!address || loopback(address.host))) {
      const handlerOwners = client.handler && [...services.values()].filter(service => service.files.includes(client.handler.file));
      const matched = handlerOwners?.length === 1 ? handlerOwners : matchingRoutes(client, routes).map(unit => services.get(unit)).filter(Boolean);
      const candidates = targets.size ? matched.filter(service => targets.has(service)) : matched;
      targets.clear();
      for (const service of candidates) targets.add(service);
    }
    if (targets.size === 1) {
      const [service] = targets;
      const handler = client.handler;
      links.push({ from: app.id, to: service.id, kind: 'http', label: 'HTTP ' + (address?.path ?? client.target),
        evidence: [{ file: client.file, line: client.line,
          ...(handler && service.files.includes(handler.file) && { handler }) }] });
    }
  }

  for (const fact of sites) {
    let provider = providers.get(fact);
    if (fact.detail?.type === 'depends_on' || fact.detail?.type === 'environment') provider = aliases.get(fact.target);
    if (!['store', 'external'].includes(provider?.kind)) continue;
    const owner = sourceOwner(fact, Boolean(providerKind(fact)));
    if (!owner || owner === provider || ['store', 'external'].includes(owner.kind)) continue;
    const kind = ['queue', 'storage'].includes(fact.kind) ? fact.kind : provider.kind === 'store' ? 'db' : 'llm';
    const label = { db: 'database', llm: 'LLM', queue: 'queue', storage: 'object storage' }[kind];
    links.push({ from: owner.id, to: provider.id, kind, label,
      evidence: [{ file: fact.file, line: fact.line, ...(fact.detail?.type === 'operation' && { kind: 'operation' }) }] });
  }
  const connected = new Set(links.map(link => link.to));
  return { records: records.filter(record => !['store', 'external'].includes(record.kind) || connected.has(record.id)), links };
}

function projectRuntimeEdges(level, links) {
  if (!links.length) return [];
  const members = box => box.grouped ? box.children.flatMap(members) : [box.id];
  const owner = new Map(level.flatMap(box => members(box).map(id => [id, box.id])));
  const edges = links.flatMap(edge => {
    const from = owner.get(edge.from);
    const to = owner.get(edge.to);
    return from && to && from !== to ? [{ ...edge, from, to }] : [];
  });
  return [...edges, ...level.filter(box => box.grouped).flatMap(box => projectRuntimeEdges(box.children, links))];
}

function structuralEdges(facts, graph, cohorts) {
  const fileByNode = new Map((graph.nodes ?? []).map(node => [node.id, node.file]));
  const imports = new Map();
  for (const edge of graph.edges ?? []) {
    if (edge.kind !== 'import' || !edge.file || !Number.isInteger(edge.line) || edge.line < 1) continue;
    if (!imports.has(edge.file)) imports.set(edge.file, []);
    imports.get(edge.file).push(edge);
  }
  const result = [];
  for (const siblings of cohorts) {
    if (siblings.length < 2) continue;
    const owner = new Map(siblings.flatMap(box => box.files.map(file => [file, box.id])));
    const edges = new Map();
    function add(from, to, evidence, count = evidence.length) {
      if (!from || !to || from === to || !evidence.length) return;
      const key = JSON.stringify([from, to]);
      if (!edges.has(key)) edges.set(key, { from, to, kind: 'imports', count: 0, evidence: [] });
      const link = edges.get(key);
      link.count += count;
      link.evidence.push(...evidence);
    }
    const dedup = new Set();
    for (const [file, from] of owner) {
      for (const { line, target } of imports.get(file) ?? []) {
        const to = owner.get(fileByNode.get(target));
        const key = JSON.stringify([from, to, file, line]);
        if (!to || from === to || dedup.has(key)) continue;
        dedup.add(key);
        add(from, to, [{ file, line }]);
      }
    }
    const graphPairs = new Set(edges.keys());
    for (const link of facts.imports) {
      const from = owner.get(link.examples[0]?.file) ?? siblings.find(box => box.path === link.from ||
        box.merged?.includes('box:' + link.from))?.id;
      const to = siblings.find(box => beneath(link.to, box.scopePath ?? box.path))?.id;
      if (!graphPairs.has(JSON.stringify([from, to]))) add(from, to, link.examples, link.count);
    }
    for (const { count, ...edge } of edges.values()) result.push({ ...edge, label: 'imports (' + count + ')' });
  }
  return result;
}

function boundedFlowEvidence(sites) {
  const priority = site => site.kind === 'adapter' ? 3 : site.kind === 'operation' || site.kind === 'endpoint' || site.handler ? 2 :
    testFile.test(site.file) ? 0 : 1;
  // Inferred adapter and endpoint rows get a fourth slot so they never evict the driver or handler rows.
  const limit = sites.some(site => site.kind === 'adapter' || site.kind === 'endpoint') ? 4 : 3;
  const evidence = [];
  for (const site of sites) {
    const index = evidence.findIndex(other => other.file === site.file && other.line === site.line &&
      (!other.handler || !site.handler || other.handler.file === site.handler.file && other.handler.line === site.handler.line));
    if (index >= 0) {
      if (priority(site) > priority(evidence[index])) evidence[index] = site;
      continue;
    }
    if (evidence.length === limit) {
      const lowest = Math.min(...evidence.map(priority));
      if (priority(site) <= lowest) continue;
      evidence.splice(evidence.findLastIndex(other => priority(other) === lowest), 1);
    }
    evidence.push(site);
  }
  return evidence;
}

function normalizeEdges(edges) {
  const merged = new Map();
  for (const edge of edges) {
    const key = JSON.stringify([edge.from, edge.to, edge.kind]);
    if (!merged.has(key)) merged.set(key, { ...edge, evidence: [] });
    const target = merged.get(key);
    if (edge.kind === 'http' && edge.label !== target.label) target.label = 'HTTP';
    target.evidence = boundedFlowEvidence([...target.evidence, ...edge.evidence]);
  }
  return [...merged.values()];
}

function buildSkeleton(facts, graph) {
  const hashes = facts.fileHashes ?? new Map((graph.nodes ?? []).filter(node => node.kind === 'file')
    .map(node => [node.file, graph.sourceHashes?.[node.file] ?? node.hash ?? node.contentHash]));
  const files = [...new Set([...hashes.keys(), ...Object.keys(graph.sourceHashes ?? {})])].filter(localPath).sort();
  const boilerplateFiles = new Set(files.filter(file => boilerplate(file, facts.excerpts)));
  const configFiles = new Set(files.filter(file => boilerplateFiles.has(file) || configOrDoc(path.posix.basename(file))));
  const hasCode = item => item.files.some(file => sourceFile.test(file) && !configFiles.has(file) && !inConfigDirectory(file));
  const packages = new Set(facts.units.filter(unit => unit.kind === 'package').map(unit => unit.path));
  const structure = tree(files, packages);
  const partition = partitionMonolith(facts.split, structure, graph, hasCode);
  const runtimeStructure = partition ? new Map([...structure, ...partition.runtime]) : structure;
  const { records, links } = runtimeTopology(facts, runtimeStructure, partition);
  const runtimeDetected = records.length > 0;
  if (!runtimeDetected) {
    const paths = facts.units.filter(unit => unit.kind !== 'service' && structure.has(unit.path)).map(unit => unit.path);
    for (const directory of paths.filter(directory => !paths.some(other => other !== directory && beneath(directory, other)))) {
      records.push({ ...structure.get(directory), id: runtimePrefix + directory });
    }
  }

  const root = group(records, '@runtime');
  // Keep the evidenced endpoints when the overview groups a runtime box under Supporting.
  const runtimeEdges = [...projectRuntimeEdges(root, links), ...links];
  const identify = item => ({ ...item, id: item.id ?? 'box:' + item.path });
  const cohorts = runtimeDetected ? [] : [root.map(identify)];
  const nodes = new Map();
  const pending = root.map(item => ({ item: identify(item), level: 0 }));
  for (let index = 0; index < pending.length; index++) {
    const { item, level } = pending[index];
    if (nodes.has(item.id)) continue;
    const children = (item.grouped ? item.children : structuralChildren(item, configFiles, boilerplateFiles, hasCode)).map(identify);
    cohorts.push(children.filter(child => !child.id.startsWith(runtimePrefix)));
    pending.push(...children.map(child => ({ item: child, level: level + 1 })));
    const docs = item.kind === 'file' ? [] : [...new Set([...item.files.filter(file => /\.(?:md|mdx|rst|adoc)$/i.test(file)),
      ...Object.entries(facts.docs).filter(([directory]) => beneath(directory, item.scopePath ?? item.path)).flatMap(([, docs]) => docs)])].sort();
    const hash = createHash('sha256').update(item.files.map(file =>
      file + ':' + (hashes.get(file) ?? graph.sourceHashes?.[file] ?? '')).join('\n')).digest('hex');
    nodes.set(item.id, annotateRuntimeLeaf({ id: item.id, level, kind: item.kind, title: item.title, role: '', responsibilities: [],
      tech: [], code: item.files, docs, behaviours: [], children: children.map(child => child.id), hash,
      ...(item.runtimeEvidence?.length ? { runtimeEvidence: item.runtimeEvidence } : {}),
      ...(item.establishingSites?.length ? { establishingSites: item.establishingSites } : {}),
      ...(item.merged ? { merged: item.merged } : {}) }));
  }
  return { nodes: [...nodes.values()], edges: normalizeEdges([...runtimeEdges, ...structuralEdges(facts, graph, cohorts)]),
    meta: { runtimeDetected, flowEvidenceVersion: 1, builtAt: new Date().toISOString(),
      ...(runtimeDetected ? {} : { note: 'runtime flows not detected; showing structure' }) } };
}

async function loadModel(root) {
  root = await fs.realpath(root);
  const file = await localFile(root, MODEL_PATH);
  if (!file) return null;
  const model = await readJson(file).catch(() => null);
  if (!Array.isArray(model?.nodes) || !Array.isArray(model?.edges) || !model.meta) return null;
  return { ...model, nodes: model.nodes.map(node =>
    typeof node?.role === 'string' && node.role.trim() ? node : annotateRuntimeLeaf(node)) };
}

async function saveModel(root, model, { createOnly = false } = {}) {
  root = await fs.realpath(root);
  const cache = path.dirname(path.join(root, MODEL_PATH));
  await fs.mkdir(cache).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const identity = await fs.lstat(cache, { bigint: true });
  const directory = await fs.realpath(cache);
  if (!identity.isDirectory() || directory !== cache) {
    throw new Error('The model cache directory must be a regular directory inside the repository.');
  }
  async function sameDirectory() {
    try {
      const current = await fs.lstat(directory, { bigint: true });
      return current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }
  const target = path.join(directory, path.basename(MODEL_PATH));
  const temporary = assessmentTemporary(directory, 'model');
  const nodes = model.nodes.map(node => {
    if (node.kind === 'folder' && node.id.endsWith('/@config')) return { ...node, title: configGroupTitle };
    if (node.merged?.length) return { ...node, title: joinedTitle(node.merged, node.id) };
    return node;
  });
  function changedDirectory() {
    return new Error('The model cache directory changed while saving model.json.');
  }
  if (!await sameDirectory()) throw changedDirectory();
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ ...model, nodes }) + '\n');
    } finally {
      await handle.close();
    }
    if (!await sameDirectory()) throw changedDirectory();
    if (createOnly) {
      // Publish the complete model atomically only if the target is still absent.
      await fs.link(temporary, target).catch(error => { if (error.code !== 'EEXIST') throw error; });
    } else {
      await fs.rename(temporary, target);
    }
  } finally {
    if (await sameDirectory()) await fs.rm(temporary, { force: true });
  }
}

function changedNodes(oldModel, newModel) {
  const old = new Map((oldModel?.nodes ?? []).map(node => [node.id, node]));
  const parents = new Map();
  for (const node of newModel.nodes) {
    for (const child of node.children) {
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child).push(node.id);
    }
  }
  const changed = new Set(newModel.nodes.filter(node => {
    const previous = old.get(node.id);
    return previous?.hash !== node.hash || JSON.stringify(previous?.children) !== JSON.stringify(node.children) ||
      JSON.stringify(previous?.merged) !== JSON.stringify(node.merged);
  }).map(node => node.id));
  for (const id of changed) for (const parent of parents.get(id) ?? []) changed.add(parent);
  return newModel.nodes.filter(node => changed.has(node.id)).map(node => node.id);
}

module.exports = { buildSkeleton, loadModel, saveModel, changedNodes, boundedFlowEvidence, MODEL_PATH };
