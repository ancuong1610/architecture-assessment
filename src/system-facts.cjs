'use strict';

const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseDocument, LineCounter } = require('yaml');
const ts = require('typescript');
const { repositoryFiles: listRepositoryFiles } = require('./analyze.cjs');
const { localFile, localPath } = require('./snapshot.cjs');

const script = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const python = /\.py$/i;
const component = /\.(?:vue|svelte|astro)$/i;
const analysesSource = file => script.test(file) || python.test(file) || component.test(file);
const source = file => analysesSource(file) || /\.(?:go|rs|java|kt|cs|rb|php|swift|c|cpp|h)$/i.test(file);
const testFile = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+\.py$|_test\.py$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const document = /\.(?:md|mdx|rst|adoc)$/i;
const composeFile = /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i;
const envFile = /(?:^|\/)\.env(?:\.[\w-]+)*$/i;
const isUI = /^(?:react|react-dom|react-router|next|vue|nuxt|svelte|@sveltejs\/kit)$/;
const serverFramework = /^(?:koa|koa-router|@koa\/router|express|fastify|next\/server|fastapi|flask)$/;
const configDirectory = name => /^(?:\.|__mocks__$|patches$)/i.test(name);
const inConfigDirectory = file => file.split('/').slice(0, -1).some(configDirectory);
const types = {
  driver: { neo4j: 'neo4j', 'neo4j-driver': 'neo4j', pg: 'postgres', postgres: 'postgres', sequelize: 'postgres',
    knex: 'postgres', typeorm: 'postgres', psycopg: 'postgres', psycopg2: 'postgres', asyncpg: 'postgres',
    prisma: 'postgres', '@prisma/client': 'postgres',
    sqlalchemy: 'sqlalchemy', sqlite3: 'sqlite', 'better-sqlite3': 'sqlite', mysql: 'mysql', mysql2: 'mysql',
    redis: 'redis', ioredis: 'redis', mongo: 'mongodb', mongodb: 'mongodb', mongoose: 'mongodb', pymongo: 'mongodb' },
  llm: { openai: 'openai', anthropic: 'anthropic', '@anthropic-ai/sdk': 'anthropic',
    ollama: 'ollama', langchain: 'langchain', langchain_openai: 'openai',
    langchain_ollama: 'ollama', '@langchain/openai': 'openai', '@langchain/anthropic': 'anthropic', '@langchain/ollama': 'ollama' },
  queue: { pika: 'pika', amqplib: 'rabbitmq', bull: 'redis', bullmq: 'redis', kafka: 'kafka', kafkajs: 'kafka', celery: 'celery' }
};

const under = (file, directory) => directory === '.' || file === directory || file.startsWith(directory + '/');
const parent = file => path.posix.dirname(file);
const base = file => path.posix.basename(file);
const dependenciesOf = manifest => Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies, ...manifest?.peerDependencies });

function dependency(module) {
  const parts = module.split('/');
  return parts.slice(0, module.startsWith('@') ? 2 : 1).join('/');
}

function classify(module) {
  if (/^(?:aws-sdk\/clients\/s3|@aws-sdk\/(?:client-s3|s3-[\w-]+))$/.test(module)) {
    return { kind: 'storage', target: 's3' };
  }
  const name = dependency(module).split('.')[0];
  if (serverFramework.test(module) || serverFramework.test(name)) return { kind: 'framework', target: name };
  for (const [kind, targets] of Object.entries(types)) {
    if (Object.hasOwn(targets, name)) return { kind, target: targets[name] };
  }
}

const withoutPythonBlocks = text => text.replace(/("""|''')[\s\S]*?\1/g, literal => literal.replace(/[^\n]/g, ' '));

const storeFolders = { neo4j: 'neo4j', postgres: 'postgres', postgresql: 'postgres', redis: 'redis', mongo: 'mongodb',
  mongodb: 'mongodb', mysql: 'mysql', mariadb: 'mariadb' };
const sessionCall = /(?<![\w.])((?:self\.)?_?(?:session|tx|transaction|driver))\.(execute_write|execute_read|run|execute|execute_query)\s*\(/g;
const functionStart = /^[ \t]*(?:(?:async[ \t]+)?def[ \t]+\w+|(?:export[ \t]+)?(?:async[ \t]+)?function\b|(?:async[ \t]+)?\w+[ \t]*\([^)]*\)[ \t]*(?::[^{]+)?\{[ \t]*$)/;

// Inferred: a file under a store-named folder that runs session or transaction operations is that store's adapter.
function storeAdapterOperations(file, text) {
  if (testFile.test(file) || document.test(file) || !/\.(?:py|[cm]?[jt]s|[jt]sx)$/i.test(file)) return [];
  const store = file.split('/').slice(0, -1).map(segment => storeFolders[segment.toLowerCase()]).find(Boolean);
  if (!store) return [];
  const python = /\.py$/i.test(file);
  const code = (python ? withoutPythonBlocks(text) : text).replace(python ? /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g :
    /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*/g, literal => literal.replace(/[^\n]/g, ' '));
  const rows = [];
  let fn = 0;
  code.split('\n').forEach((line, index) => {
    if (functionStart.test(line)) fn = index + 1;
    sessionCall.lastIndex = 0;
    if (sessionCall.test(line) && !rows.some(row => row.fn === fn)) rows.push({ fn, line: index + 1 });
  });
  return rows.slice(0, 3).map(({ line }) => ({ file, line, kind: 'adapter', rule: 'store folder + session operation', store }));
}

// Inferred: an http(s) string literal naming a provider host is that provider's endpoint.
function providerEndpoints(file, text, hosts) {
  if (testFile.test(file) || document.test(file) || !hosts?.size || !/\.(?:py|[cm]?[jt]s|[jt]sx)$/i.test(file)) return [];
  const rows = [];
  withoutPythonBlocks(text).split('\n').forEach((line, index) => {
    if (/^\s*(?:#|\/\/)/.test(line)) return;
    for (const match of line.matchAll(/["'`]https?:\/\/([A-Za-z0-9._-]+)(?::\d+)?(?:\/[^"'`\s]*)?["'`]/g)) {
      const host = match[1].toLowerCase();
      if (hosts.has(host)) { rows.push({ file, line: index + 1, kind: 'endpoint', rule: 'URL to ' + host + ' in code' }); break; }
    }
  });
  return rows;
}

function neo4jOperations(text) {
  const code = withoutPythonBlocks(text).replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g,
    literal => literal.replace(/[^\n]/g, ' '));
  const bindings = new Map();
  const classes = /^(?:GraphDatabase|AsyncGraphDatabase)$/;
  for (const match of code.matchAll(/^[ \t]*(?:from[ \t]+neo4j[ \t]+import[ \t]*(\([^)]*\)|[^\n]+)|import[ \t]+([^\n]+))/gm)) {
    for (const item of (match[1] ?? match[2]).replace(/[()]/g, '').split(',')) {
      const declaration = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(item.trim());
      if (!declaration) continue;
      const [, name, alias = name] = declaration;
      const names = match[1] ? (classes.test(name) ? [alias] : []) :
        name === 'neo4j' ? [alias + '.GraphDatabase', alias + '.AsyncGraphDatabase'] : [];
      for (const binding of names) if (!bindings.has(binding)) bindings.set(binding, match.index);
    }
  }
  return [...code.matchAll(/(?<![\w.])([A-Za-z_]\w*(?:[ \t]*\.[ \t]*[A-Za-z_]\w*)?)[ \t]*\.[ \t]*driver[ \t]*\(/g)]
    .filter(match => bindings.has(match[1].replace(/\s/g, '')) && bindings.get(match[1].replace(/\s/g, '')) < match.index)
    .map(match => text.slice(0, match.index).split('\n').length);
}

function pythonFacts(text, record, names, operation) {
  const code = withoutPythonBlocks(text);
  const prefixes = new Map();
  for (const match of code.matchAll(/^[ \t]*(\w+)\s*=\s*(?:\w+\.)?(APIRouter|Blueprint)\s*\(([^)]*)\)/gm)) {
    const prefix = match[3].match(/\b(?:url_)?prefix\s*=\s*["']([^"']*)["']/)?.[1];
    if (prefix) prefixes.set(match[1], prefix);
  }
  for (const match of code.matchAll(/^[ \t]*@(\w+)\.(get|post|put|patch|delete|options|head|route|api_route)\s*\(\s*["']([^"']*)["']/gmi)) {
    const target = (prefixes.get(match[1]) ?? '') + match[3];
    if (target.startsWith('/')) record(match, { kind: 'route', target, detail: match[2].toUpperCase() });
  }
  for (const match of code.matchAll(/^[ \t]*\w+\.(?:include_router|register_blueprint)\s*\([^)]*?\b(?:url_)?prefix\s*=\s*["'](\/[^"']*)["']/gm)) {
    record(match, { kind: 'route', target: match[1], detail: 'ALL' });
  }
  for (const match of code.matchAll(/^[ \t]*(?:from\s+([\w.]+)\s+import\b|import\s+([^\n#]+))/gm)) {
    const modules = match[1] ? [match[1]] : match[2].split(',').map(item => item.trim().split(/\s+/)[0]);
    for (const module of modules) {
      const fact = classify(module);
      if (fact) record(match, fact);
    }
  }
  for (const line of neo4jOperations(text)) operation(line, { kind: 'driver', target: 'neo4j', detail: { type: 'operation' } });
  for (const match of code.matchAll(/^[ \t]*(?:async\s+)?def\s+(test_\w+)\s*\(/gm)) names.add(match[1]);
}

function httpHandler(edge) {
  if (edge.kind === 'http' && localPath(edge.targetFile) && Number.isSafeInteger(edge.decoratorLine) && edge.decoratorLine > 0 &&
      Number.isSafeInteger(edge.targetLine) && edge.targetLine >= edge.decoratorLine) {
    return { file: edge.targetFile, line: edge.decoratorLine, handlerLine: edge.targetLine };
  }
}

function scriptFacts(file, text, add, names) {
  const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const record = (node, fact) => add(typeof node === 'number' ? node :
    parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1, fact);
  const modules = new Map();
  const awsImports = new Map();
  const servers = new Set();
  const routers = new Set();
  const prefixes = new Map();
  let openapi = false;
  let reactRoutes = false;
  function addImport(module, node) {
    const fact = classify(module);
    if (fact) record(node, fact);
    if (fact?.kind === 'framework') servers.add(fact.target);
    openapi ||= dependency(module) === 'openapi-fetch' || /(?:^|\/)api-client$/.test(module);
    reactRoutes ||= module === '@react-router/dev/routes';
  }

  function scanImports(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const module = node.moduleSpecifier.text;
      const bindings = node.importClause?.namedBindings;
      const named = bindings && ts.isNamedImports(bindings) ? bindings.elements.filter(item => !item.isTypeOnly) : [];
      if (bindings && ts.isNamedImports(bindings) && bindings.elements.length && !named.length && !node.importClause.name) return;
      addImport(module, node);
      const binding = node.importClause?.name ?? (bindings && ts.isNamespaceImport(bindings) ? bindings.name : undefined);
      if (binding) modules.set(binding.text, dependency(module));
      if (serverFramework.test(dependency(module))) {
        for (const item of named) modules.set(item.name.text, dependency(module));
      }
      if (module === 'aws-sdk') {
        if (binding) awsImports.set(binding.text, node);
        if (named.some(item => (item.propertyName ?? item.name).text === 'S3')) record(node, { kind: 'storage', target: 's3' });
      }
    }
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      const module = node.arguments[0].text;
      addImport(module, node);
      if (ts.isVariableDeclaration(node.parent)) {
        const binding = node.parent.name;
        if (ts.isIdentifier(binding)) {
          modules.set(binding.text, dependency(module));
          if (module === 'aws-sdk') awsImports.set(binding.text, node);
        } else if (module === 'aws-sdk' && ts.isObjectBindingPattern(binding) &&
            binding.elements.some(item => (item.propertyName ?? item.name).getText(parsed) === 'S3')) {
          record(node, { kind: 'storage', target: 's3' });
        } else if (serverFramework.test(dependency(module)) && ts.isObjectBindingPattern(binding)) {
          for (const item of binding.elements) if (ts.isIdentifier(item.name)) modules.set(item.name.text, dependency(module));
        }
      }
    }
    ts.forEachChild(node, scanImports);
  }

  const methods = /^(?:get|post|put|patch|delete|options|head|all)$/i;
  const httpTarget = /^(?:\/(?!\/)|https?:\/\/)/i;
  const literalProperty = (node, name) => node && ts.isObjectLiteralExpression(node) ?
    node.properties.find(property => ts.isPropertyAssignment(property) && property.name.text === name &&
      ts.isStringLiteralLike(property.initializer))?.initializer.text : undefined;
  const declaresRoutes = receiver => routers.has(receiver) || servers.size && /^(?:app|server|router|fastify)\w*$/i.test(receiver);
  function scanRouters(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isNewExpression(node.initializer) || ts.isCallExpression(node.initializer))) {
      const factory = node.initializer.expression.getText(parsed);
      const module = modules.get(factory) ?? modules.get(factory.split('.')[0]);
      if (module && serverFramework.test(module)) {
        routers.add(node.name.text);
        const prefix = literalProperty(node.initializer.arguments?.[0], 'prefix');
        if (prefix?.startsWith('/')) prefixes.set(node.name.text, prefix);
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'prefix' && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const receiver = node.expression.expression.getText(parsed);
      if (declaresRoutes(receiver) && node.arguments[0].text.startsWith('/')) prefixes.set(receiver, node.arguments[0].text);
    }
    ts.forEachChild(node, scanRouters);
  }
  function recordRoute(node, receiver, target, detail) {
    const prefix = prefixes.get(receiver)?.replace(/\/$/, '') ?? '';
    if (/^\/(?!\/)/.test(target)) record(node, { kind: 'route', target: prefix + target, detail });
    else if (prefix && target && !target.includes('://')) record(node, { kind: 'route', target: prefix + '/' + target, detail });
  }
  function scanForm(node) {
    const attributes = node.attributes.properties.filter(ts.isJsxAttribute);
    const attribute = name => attributes.find(item => item.name.getText(parsed) === name)?.initializer;
    const as = attribute('as');
    const tag = as && ts.isJsxExpression(as) ? as.expression?.getText(parsed) : node.tagName.getText(parsed);
    const action = attribute('action');
    const method = attribute('method');
    if (/^(?:form|Form)$/.test(tag) && action && ts.isStringLiteral(action) && httpTarget.test(action.text) &&
        (!method || ts.isStringLiteral(method) && /^(?:GET|POST)$/i.test(method.text))) {
      record(action, { kind: 'client', target: action.text, detail: method?.text.toUpperCase() ?? 'GET' });
    }
  }
  function scanCalls(node) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'S3') {
      const imported = awsImports.get(node.expression.getText(parsed));
      if (imported) record(imported, { kind: 'storage', target: 's3' });
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) scanForm(node);
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      const call = node.expression;
      const factory = ts.isIdentifier(call) && modules.get(call.text) === 'openapi-fetch';
      const axios = ts.isPropertyAccessExpression(call) && call.name.text === 'create' &&
        modules.get(call.expression.getText(parsed)) === 'axios';
      if (factory || axios) {
        const base = node.arguments[0].properties.find(property => ts.isPropertyAssignment(property) &&
          /^(?:baseUrl|baseURL)$/.test(property.name.text));
        const address = base && ts.isStringLiteralLike(base.initializer) && urlTarget(base.initializer.text);
        if (address) record(node, { kind: 'client', target: address.host, detail: { type: 'base-url', ...address } });
      }
      if (servers.has('fastify') && ts.isPropertyAccessExpression(call) && call.name.text === 'route' &&
          declaresRoutes(call.expression.getText(parsed))) {
        const target = literalProperty(node.arguments[0], 'url');
        const method = literalProperty(node.arguments[0], 'method');
        if (target) recordRoute(node, call.expression.getText(parsed), target, method?.toUpperCase());
      }
    }
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const target = node.arguments[0].text;
      const call = node.expression;
      const name = ts.isIdentifier(call) ? call.text : '';
      if (reactRoutes && name === 'route' && !target.includes('://')) {
        record(node, { kind: 'route', target: '/' + target.replace(/^\//, ''), detail: 'UI' });
      }
      if (/^(?:it|test|describe)$/.test(name) || (ts.isPropertyAccessExpression(call) &&
          /^(?:it|test|describe)$/.test(call.expression.getText(parsed)) && /^(?:only|skip|todo)$/.test(call.name.text))) {
        names.add(target);
      }
      if (httpTarget.test(target)) {
        if (name === 'fetch' || modules.get(name) === 'axios') record(node, { kind: 'client', target, detail: name === 'fetch' ? undefined : 'GET' });
        if (modules.get(name) === 'koa-mount' && node.arguments.length > 1 && target.startsWith('/')) {
          record(node, { kind: 'route', target, detail: 'ALL' });
        }
      }
      if (ts.isPropertyAccessExpression(call)) {
        const method = call.name.text;
        const receiver = call.expression.getText(parsed);
        if (method === 'use' && target.startsWith('/') && node.arguments.length > 1 && declaresRoutes(receiver)) {
          recordRoute(node, receiver, target, 'ALL');
        } else if (methods.test(method) && httpTarget.test(target) && (modules.get(receiver) === 'axios' || receiver === 'axios' ||
            openapi && method === method.toUpperCase())) {
          record(node, { kind: 'client', target, detail: method.toUpperCase() });
        } else if (methods.test(method) && declaresRoutes(receiver)) {
          recordRoute(node, receiver, target, method.toUpperCase());
        }
      }
    }
    if (servers.has('fastify') && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'register') {
      const receiver = node.expression.expression.getText(parsed);
      const prefix = literalProperty(node.arguments[1], 'prefix');
      if (prefix?.startsWith('/') && declaresRoutes(receiver)) recordRoute(node, receiver, prefix, 'ALL');
    }
    ts.forEachChild(node, scanCalls);
  }
  scanImports(parsed);
  if (servers.size) scanRouters(parsed);
  scanCalls(parsed);
  const next = file.match(/(?:^|\/)(app\/(?:api\/[^/].*\/route|api\/route)|pages\/api\/.*)\.[cm]?[jt]sx?$/);
  if (next) {
    const target = '/' + next[1].replace(/^(?:app|pages)\//, '').replace(/\/(?:route|index)$/, '')
      .replace(/\[([^\]]+)\]/g, '{$1}');
    record(1, { kind: 'route', target });
  }
}

function urlTarget(value) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.hostname && /^(?:https?|bolt|neo4j|postgres(?:ql)?|redis|mongodb(?:\+srv)?):$/.test(url.protocol)) {
      return { host: url.hostname, port: url.port, path: url.pathname, protocol: url.protocol };
    }
  } catch {
    // Ignore expressions and credentials; only literal service addresses are useful here.
  }
}

function composeFacts(file, text, units, runtime) {
  const lines = new LineCounter();
  const yaml = parseDocument(text, { lineCounter: lines });
  if (yaml.errors.length) return;
  let services;
  try { services = yaml.toJS()?.services; } catch { return; }
  for (const [name, settings] of Object.entries(services ?? {})) {
    if (!settings || typeof settings !== 'object') continue;
    const unit = '@compose/' + name;
    units.set(unit, { path: unit, name, kind: 'service', language: 'yaml', entry: true });
    const record = (type, target, keys, data = {}) => {
      const node = yaml.getIn(['services', name, ...keys], true) ?? yaml.getIn(['services', name], true);
      runtime.push({ kind: 'compose', unit, target, detail: { type, ...data },
        file, line: lines.linePos(node?.range?.[0] ?? 0).line });
    };
    const context = typeof settings.build === 'string' ? settings.build : settings.build && (settings.build.context ?? '.');
    const directory = typeof context === 'string' && !path.posix.isAbsolute(context) && !context.includes('://') &&
      path.posix.normalize(path.posix.join(parent(file), context));
    if (directory === '.' || localPath(directory)) record('build', directory, ['build']);
    if (typeof settings.image === 'string') record('image', settings.image, ['image'], { profiled: Boolean(settings.profiles?.length) });
    const dependencies = settings.depends_on ?? {};
    for (const name of Array.isArray(dependencies) ? dependencies : Object.keys(dependencies)) {
      record('depends_on', name, ['depends_on', Array.isArray(dependencies) ? dependencies.indexOf(name) : name]);
    }
    for (const [index, port] of (Array.isArray(settings.ports) ? settings.ports : []).entries()) {
      if (port != null) record('port', String(port?.published ?? port), ['ports', index]);
    }
    const environment = settings.environment ?? {};
    const entries = Array.isArray(environment) ? environment.map((value, index) => [index, String(value).split(/=(.*)/s)[1]]) : Object.entries(environment);
    for (const [key, value] of entries) {
      const url = urlTarget(value);
      if (url) record('environment', url.host, ['environment', key], url);
    }
  }
}

async function collectSystemFacts(root, graph, { repositoryFiles = listRepositoryFiles } = {}) {
  root = await fs.realpath(root);
  const listed = typeof repositoryFiles === 'function' ? await repositoryFiles(root) : repositoryFiles;
  const inventory = [...new Set(listed)].filter(file => localPath(file) && !under(file, '.architecture-assessment')).sort();
  const units = new Map();
  const sources = inventory.filter(file => source(file) && !inConfigDirectory(file));
  const runtime = [];
  const hashes = new Map();
  const excerpts = new Map();
  const manifests = new Map();
  const packageRoots = new Set();
  const documents = new Map();
  const texts = new Map();
  for (const file of inventory) {
    const knownHash = graph.sourceHashes?.[file];
    const readable = source(file) || document.test(file) || composeFile.test(file) || envFile.test(file) ||
      /^(?:package\.json|pyproject\.toml)$/.test(base(file));
    if (knownHash && !readable) {
      hashes.set(file, knownHash);
      continue;
    }
    const absolute = await localFile(root, file);
    if (!absolute) continue;
    const handle = await fs.open(absolute, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(() => null);
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) continue;
      if (readable && stat.size <= 750_000) {
        const bytes = await handle.readFile();
        hashes.set(file, knownHash ?? createHash('sha256').update(bytes).digest('hex'));
        texts.set(file, bytes.toString('utf8'));
      } else if (knownHash) {
        hashes.set(file, knownHash);
      } else {
        const hash = createHash('sha256');
        for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
        hashes.set(file, hash.digest('hex'));
      }
    } finally {
      await handle.close();
    }
  }

  function addUnit(directory, kind, name = base(directory), language = '') {
    if (!units.has(directory) || kind === 'package') {
      units.set(directory, { path: directory, name, kind, language, entry: false });
    }
  }
  for (const file of sources) addUnit(file.includes('/') ? file.split('/')[0] : '.', 'folder');
  const workspace = new Map((graph.coverage?.workspacePackageRoots ?? []).map(unit => [unit.directory, unit.name]));
  for (const [file, text] of texts) {
    if (inConfigDirectory(file)) continue;
    const directory = parent(file);
    if (base(file) === 'package.json') {
      try {
        const manifest = JSON.parse(text);
        manifests.set(directory, manifest);
        packageRoots.add(directory);
        const rootApp = directory === '.' && !manifest?.workspaces && !workspace.size && dependenciesOf(manifest).some(dep => isUI.test(dep));
        const containsCode = sources.some(file => directory === '.' ? !file.includes('/') ||
          rootApp && /^(?:src|app|pages|routes)\//.test(file) : under(file, directory));
        const name = typeof manifest?.name === 'string' ? manifest.name : base(directory);
        if (workspace.has(directory) || containsCode) addUnit(directory, 'package', workspace.get(directory) ?? name);
      } catch {
        // Invalid manifests do not supply reliable package facts.
      }
    }
    if (base(file) === 'pyproject.toml') {
      packageRoots.add(directory);
      addUnit(directory, 'package', base(directory), 'python');
    }
  }
  for (const [directory, name] of workspace) {
    if (!units.has(directory)) addUnit(directory, 'package', name);
  }
  for (const file of sources.filter(file => base(file) === '__init__.py')) {
    const directory = parent(file);
    if (![...units.values()].some(unit => unit.kind === 'package' && unit.language === 'python' && under(directory, unit.path))) {
      addUnit(directory, 'package', base(directory), 'python');
    }
  }

  const paths = [...units.keys()].sort((a, b) => b.length - a.length);
  const packages = paths.filter(directory => units.get(directory).kind === 'package');
  const unitOf = file => packages.find(directory => under(file, directory)) ?? paths.find(directory => under(file, directory));
  const byUnit = new Map(paths.map(directory => [directory, []]));
  for (const file of sources) byUnit.get(unitOf(file))?.push(file);
  const apps = new Set();
  const entries = new Map();
  for (const [directory, files] of byUnit) {
    const unit = units.get(directory);
    const manifest = manifests.get(directory);
    const languageFiles = files.length ? files : sources.filter(file => under(file, directory));
    unit.language ||= languageFiles.some(file => /\.[cm]?tsx?$/.test(file)) ? 'typescript' :
      languageFiles.some(file => script.test(file)) ? 'javascript' : languageFiles.some(file => python.test(file)) ? 'python' : '';
    const deps = dependenciesOf(manifest);
    const code = files.filter(file => !testFile.test(file));
    const nextEntry = deps.includes('next') && code.find(file => /(?:^|\/)(?:pages|app)\//.test(file));
    const appEntry = code.find(file => /(?:^|\/)(?:main|app|root|entry-client)\.(?:[jt]sx?|vue|svelte)$/i.test(file)) ?? nextEntry;
    const entryFile = appEntry ?? code.find(file => /(?:^|\/)(?:index|main|app)\.(?:[jt]sx?|py)$/i.test(file));
    const appScript = Object.values(manifest?.scripts ?? {}).some(command =>
      typeof command === 'string' && /(?:^|\s)(?:next|vite|react-router|nuxt|svelte-kit)\s*(?:dev|start|preview|$)/.test(command));
    unit.entry = Boolean(entryFile || manifest?.main || manifest?.bin || appScript);
    if (unit.entry && (deps.some(dep => isUI.test(dep)) || code.some(file => /\.[jt]sx$/.test(file)))) {
      const evidence = appEntry ?? (appScript || !manifest?.exports ? entryFile : undefined) ??
        (appScript ? path.posix.join(directory, 'package.json') : undefined);
      if (evidence) {
        apps.add(directory);
        entries.set(directory, { file: evidence, line: 1 });
      }
    }
  }

  const testNames = new Map();
  const serverFiles = new Set();
  const runtimeKeys = new Map();
  function addRuntime(unit, file, line, fact) {
    if (fact.kind === 'framework') {
      serverFiles.add(file);
      return;
    }
    const key = JSON.stringify([unit, file, line, fact.kind, fact.target,
      fact.kind === 'client' && typeof fact.detail === 'string' ? fact.detail : null]);
    const prior = runtimeKeys.get(key);
    if (prior) {
      if (fact.handler) prior.handler = fact.handler;
      return;
    }
    const site = { kind: fact.kind, unit, target: fact.target,
      ...(fact.detail === undefined ? {} : { detail: fact.detail }), ...(fact.handler && { handler: fact.handler }), file, line };
    runtimeKeys.set(key, site);
    runtime.push(site);
  }

  for (const [file, text] of texts) {
    const unit = unitOf(file);
    const names = new Set();
    if (document.test(file)) {
      documents.set(file, text);
      excerpts.set(file, text.slice(0, 1200));
    } else if (inConfigDirectory(file)) {
      continue;
    } else if (composeFile.test(file)) {
      composeFacts(file, text, units, runtime);
    } else if (unit && envFile.test(file)) {
      for (const [index, line] of text.split('\n').entries()) {
        const url = urlTarget(line.match(/^\s*(?:export\s+)?[A-Z_][\w]*\s*=\s*['"]?([^'"#\s]+)/i)?.[1]);
        if (url) addRuntime(unit, file, index + 1, { kind: 'compose', target: url.host, detail: { type: 'environment', ...url } });
      }
    } else if (unit && analysesSource(file)) {
      const record = (line, fact) => {
        if (!testFile.test(file)) addRuntime(unit, file, line, fact);
      };
      if (python.test(file)) {
        excerpts.set(file, text.slice(0, 1200));
        pythonFacts(text, ({ index }, fact) => record(text.slice(0, index).split('\n').length, fact), names, record);
      } else if (script.test(file)) {
        excerpts.set(file, text.slice(0, 1200));
        scriptFacts(file, text, record, names);
      } else {
        for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gdi)) {
          const lineOffset = text.slice(0, match.indices[1][0]).split('\n').length - 1;
          scriptFacts(file + '.ts', match[1], (line, fact) => record(line + lineOffset, fact), names);
        }
      }
    }
    if (testFile.test(file) && names.size) testNames.set(file, names);
  }

  const nodeFiles = new Map((graph.nodes ?? []).filter(node => node.file).map(node => [node.id, node.file]));
  const imports = new Map();
  const testUnits = new Map([...testNames.keys()].map(file => [file, new Set()]));
  const manifestPath = file => /^(?:package\.json|pyproject\.toml)$/.test(base(file)) ? parent(file) : file;
  for (const edge of graph.edges ?? []) {
    if (!edge.file || !Number.isInteger(edge.line) || edge.line < 1) continue;
    if (inConfigDirectory(edge.file)) continue;
    if (edge.kind === 'http' && edge.route && !testFile.test(edge.file)) {
      const unit = unitOf(edge.file);
      if (unit) addRuntime(unit, edge.file, edge.line, { kind: 'client', target: edge.route, detail: edge.method,
        handler: httpHandler(edge) });
    }
    if (edge.kind !== 'import') continue;
    const target = nodeFiles.get(edge.target);
    const to = target && unitOf(manifestPath(target));
    const from = unitOf(edge.file);
    if (!from || !to) continue;
    testUnits.get(edge.file)?.add(to);
    if (from === to) continue;
    const key = JSON.stringify([from, to]);
    if (!imports.has(key)) imports.set(key, { from, to, count: 0, examples: [] });
    const link = imports.get(key);
    const site = { file: edge.file, line: edge.line };
    if (!link.examples.some(example => example.file === site.file && example.line === site.line)) {
      link.count++;
      link.examples.push(site);
    }
  }
  const links = [...imports.values()];
  const bySite = (a, b) => a.file.localeCompare(b.file) || a.line - b.line;
  for (const link of links) {
    link.examples.sort((a, b) => Number(testFile.test(a.file)) - Number(testFile.test(b.file)) ||
      bySite(a, b));
    link.examples = link.examples.slice(0, 3).sort(bySite);
  }
  const tests = [...testNames].map(([file, names]) => ({ file, names: [...names], units: [...testUnits.get(file)].sort() }));
  const docs = Object.fromEntries([...units].map(([directory, unit]) => {
    const terms = new Set([directory, unit.name, base(directory)]);
    const escaped = [...terms].filter(term => term !== '.' && term.length > 1).map(term =>
      term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const mention = escaped.length && new RegExp('(?:^|[^\\w/-])(?:' + escaped.join('|') + ')(?=$|[^\\w/-])', 'i');
    return [directory, [...documents].filter(([file, content]) =>
      (parent(file) === directory && /^readme\./i.test(base(file))) || mention && mention.test(content)).map(([file]) => file)];
  }));
  const facts = { units: [...units.values()], runtime, imports: links, tests, docs };
  let split;
  if (packageRoots.size === 1 && !workspace.size) {
    const [directory] = packageRoots;
    const manifest = manifests.get(directory);
    if (!manifest?.workspaces && dependenciesOf(manifest).some(dep => isUI.test(dep))) {
      const folderOf = file => {
        if (!under(file, directory)) return;
        const [folder, child] = path.posix.relative(directory, file).split('/');
        if (child && !/^(?:shared|plugins)$/i.test(folder)) return path.posix.join(directory, folder);
      };
      const routes = runtime.filter(fact => fact.kind === 'route' && fact.detail !== 'UI');
      const services = new Set([...serverFiles, ...routes.map(fact => fact.file)].map(folderOf).filter(Boolean));
      const ui = new Map();
      for (const file of sources) {
        if (!texts.has(file) || testFile.test(file) || !/\.(?:[jt]sx|vue|svelte)$/i.test(file)) continue;
        const folder = folderOf(file);
        if (!folder || services.has(folder)) continue;
        const entry = /^(?:main|app|root|index|entry-client)\./i.test(base(file)) && parent(file) === folder;
        if (!ui.has(folder) || entry) ui.set(folder, { file, line: 1 });
      }
      if (services.size && ui.size) split = { directory, name: manifest.name, services, apps: ui };
    }
  }
  // Keep local model inputs off the public facts payload.
  Object.defineProperties(facts, {
    fileHashes: { value: hashes }, apps: { value: apps }, entries: { value: entries }, excerpts: { value: excerpts },
    split: { value: split }
  });
  return facts;
}

module.exports = { storeAdapterOperations, providerEndpoints, collectSystemFacts, urlTarget, configDirectory, inConfigDirectory, testFile, analysesSource,
  neo4jOperations, httpHandler };
