'use strict';

// Data journeys: how data comes in, how the logic hands it on, what goes out.
// Deterministic. Every step comes from recorded evidence: the HTTP client -> handler pairs, the CodeBoarding method
// call edges that already back the map's arrows, and store operations in adapter files. A missing link ends the
// journey with a note. Nothing is guessed.

const path = require('node:path');
const { createBoxResolver } = require('./unified-boxes.cjs');
const { storeAdapterOperations, testFile } = require('./system-facts.cjs');
const { evidenceOnlyFile } = require('./unified-model.cjs');
const { readSource } = require('./polyglot.cjs');

const LIMIT = { endpoints: 400, steps: 8, types: 60, fields: 12, clients: 20, depth: 4, ops: 6, text: 160 };
const NO_CALL = 'no recorded call beyond this point';
const runtimePrefix = 'box:@runtime/';
const FRAMEWORK_TYPES = new Set(['Request', 'Response', 'BackgroundTasks', 'WebSocket', 'HTTPConnection', 'SecurityScopes']);
const MODEL_BASES = new Set(['BaseModel', 'TypedDict', 'NamedTuple', 'SQLModel']);
const sessionCall = /(?<![\w.])((?:self\.)?_?(?:session|tx|transaction|driver))\.(execute_write|execute_read|run|execute|execute_query)\s*\(/g;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clip = (text, limit = LIMIT.text) => (text == null ? null : String(text).length > limit ? String(text).slice(0, limit - 1) + '…' : String(text));
const lastSegment = name => String(name).split('.').at(-1);
const baseName = name => lastSegment(String(name).replace(/\[.*$/s, ''));

function defaultReader(root) {
  const cache = new Map();
  return async file => {
    if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.split('/').includes('..')) return undefined;
    if (!cache.has(file)) {
      const bytes = await readSource(path.join(root, file)).catch(() => undefined);
      cache.set(file, bytes && !bytes.includes(0) ? bytes.toString('utf8') : undefined);
    }
    return cache.get(file);
  };
}

function nodeIndex(unified) {
  const nodes = new Map((unified?.nodes ?? []).map(node => [node.id, node]));
  const depth = new Map();
  const depthOf = id => {
    if (!depth.has(id)) {
      const parent = nodes.get(id)?.parent;
      depth.set(id, parent && nodes.has(parent) ? depthOf(parent) + 1 : 0);
    }
    return depth.get(id);
  };
  const ancestors = id => {
    const chain = [];
    for (let at = id; at && nodes.has(at) && !chain.includes(at); at = nodes.get(at).parent) chain.push(at);
    return chain;
  };
  // The deepest box that lists the file.
  const byFile = new Map();
  for (const node of nodes.values()) {
    for (const file of node.files ?? []) {
      const current = byFile.get(file);
      if (!current || depthOf(node.id) > depthOf(current) || (depthOf(node.id) === depthOf(current) && byText(node.id, current) < 0)) {
        byFile.set(file, node.id);
      }
    }
  }
  const classify = createBoxResolver({ nodes: [...nodes.values()] });
  const boxOfFile = file => {
    if (!file || evidenceOnlyFile(file) || testFile.test(file)) return undefined;
    if (byFile.has(file)) return byFile.get(file);
    const found = classify(file);
    return found.kind === 'box' && nodes.has(found.id) ? found.id : undefined;
  };
  return { nodes, ancestors, boxOfFile };
}

function typeResolver(api) {
  const models = new Map();
  for (const model of api.models) {
    if (!models.has(model.label)) models.set(model.label, []);
    models.get(model.label).push(model);
  }
  const valid = new Set();
  const isModel = model => model.decorators?.includes('dataclass') ||
    model.bases?.some(base => MODEL_BASES.has(baseName(base)) || (models.has(baseName(base)) && [...models.get(baseName(base))].some(item => valid.has(item))));
  for (let round = 0; round < 6; round++) {
    let changed = false;
    for (const model of api.models) {
      if (!valid.has(model) && isModel(model)) {
        valid.add(model);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const pick = (name, prefer) => {
    const candidates = (models.get(name) ?? []).filter(model => valid.has(model));
    if (!candidates.length) return undefined;
    return candidates.find(model => model.file === prefer) ?? (candidates.length === 1 ? candidates[0] : undefined);
  };
  // Own fields after the fields of base models that are known models.
  function fieldsOf(model, depth = 0, seen = new Set()) {
    if (depth > 4 || seen.has(model)) return { fields: model.fields ?? [], more: model.more ?? 0 };
    seen.add(model);
    const merged = new Map();
    let more = 0;
    for (const base of model.bases ?? []) {
      const parent = pick(baseName(base), model.file);
      if (!parent) continue;
      const inherited = fieldsOf(parent, depth + 1, seen);
      more += inherited.more;
      for (const field of inherited.fields) merged.set(field.name, field);
    }
    for (const field of model.fields ?? []) merged.set(field.name, field);
    return { fields: [...merged.values()], more: more + (model.more ?? 0) };
  }
  // Known model names written in a type text, in order of appearance: list[OrderResponse] -> OrderResponse.
  const names = (text, prefer) => {
    const found = [];
    for (const match of String(text ?? '').matchAll(/[A-Za-z_][\w.]*/g)) {
      const name = lastSegment(match[0]);
      const model = pick(name, prefer);
      if (model && !found.includes(name)) found.push(name);
    }
    return found;
  };
  return { pick, fieldsOf, names };
}

function aliasResolver(api) {
  const aliases = new Map();
  for (const alias of api.aliases) {
    if (!aliases.has(alias.name)) aliases.set(alias.name, []);
    aliases.get(alias.name).push(alias);
  }
  return (param, file) => {
    const candidates = /^[A-Za-z_]\w*$/.test(param.type ?? '') ? aliases.get(param.type) ?? [] : [];
    const alias = candidates.find(item => item.file === file) ?? (candidates.length === 1 ? candidates[0] : undefined);
    return alias ? { ...param, type: alias.type ?? param.type, injected: param.injected || alias.injected,
      kind: param.kind ?? alias.kind } : param;
  };
}

function symbolIndex(api) {
  const byFile = new Map();
  for (const symbol of api.symbols) {
    if (!byFile.has(symbol.file)) byFile.set(symbol.file, []);
    byFile.get(symbol.file).push(symbol);
  }
  return method => {
    const rows = byFile.get(method.file) ?? [];
    return rows.find(symbol => symbol.line === method.start) ?? rows.find(symbol => symbol.startLine === method.start);
  };
}

function callGraph(analysis) {
  const out = new Map();
  for (const edge of analysis.edges) {
    if (analysis.methods.get(edge.to.id)?.type === 'CLASS') continue;
    if (!out.has(edge.from.id)) out.set(edge.from.id, []);
    out.get(edge.from.id).push({ to: edge.to.id, line: edge.sites[0]?.line ?? edge.from.line ?? 0 });
  }
  for (const list of out.values()) list.sort((a, b) => a.line - b.line || byText(a.to, b.to));
  return out;
}

function pathNames(route) {
  return [...route.matchAll(/\{([^}:]+)(?::[^}]*)?\}/g)].map(match => match[1]);
}

function readWrite(name, text) {
  if (name === 'execute_read') return 'read';
  if (name === 'execute_write') return 'write';
  // run, execute and execute_query run whatever statement they are given: read the statement keywords.
  if (/\b(?:CREATE|MERGE|SET|DELETE|DETACH|REMOVE|INSERT|UPDATE|UPSERT|DROP|ALTER)\b/.test(text)) return 'write';
  if (/\b(?:MATCH|RETURN|SELECT)\b/.test(text)) return 'read';
  return undefined;
}

function storeBox(nodes, store) {
  const names = [store, store === 'postgres' ? 'postgresql' : undefined, store === 'mongodb' ? 'mongo' : undefined].filter(Boolean);
  return names.map(name => runtimePrefix + name).find(id => nodes.has(id));
}

// INFERRED link from a call on a Protocol-typed parameter to the single store implementation of that method.
// Every condition must hold: one store-backed class defines the method, it satisfies the Protocol, and non-test code
// constructs it. Otherwise there is no bridge and the journey keeps its note.
function createBridge({ api, resolveParam, symbolOf, methodsOf, adapterStore }) {
  const classes = new Map();
  for (const row of api.classes ?? []) {
    if (!classes.has(row.label)) classes.set(row.label, []);
    classes.get(row.label).push(row);
  }
  const callsOf = new Map();
  for (const call of api.calls ?? []) {
    const key = call.file + '\0' + call.owner;
    if (!callsOf.has(key)) callsOf.set(key, []);
    callsOf.get(key).push(call);
  }
  // Prefer the running application's composition root (serve.py, main.py, app.py, ...) over seed or one-off scripts.
  const entryName = /(?:^|\/)(?:serve|server|main|app|asgi|wsgi|__main__|bootstrap|container)\.py$/i;
  const oneOff = /(?:^|\/)(?:seed|seeds|fixtures?|migrations?)(?:\/|_)/i;
  const rank = file => entryName.test(file) ? 0 : oneOff.test(file) ? 2 : 1;
  const wiring = label => (api.instantiations ?? []).filter(site => site.label === label && !testFile.test(site.file))
    .sort((a, b) => rank(a.file) - rank(b.file) || byText(a.file, b.file) || a.line - b.line)[0];
  return async function bridge(method) {
    const symbol = symbolOf(method);
    const found = [];
    if (!symbol) return found;
    for (const call of callsOf.get(method.file + '\0' + symbol.key) ?? []) {
      const [name, called] = call.callee.split('.');
      const param = (symbol.paramList ?? []).find(item => item.name === name);
      if (!param) continue;
      const portName = baseName(resolveParam(param, method.file).type?.replace(/\s*\|\s*None$|^Optional\[(.*)\]$/g, '$1') ?? '');
      const ports = (classes.get(portName) ?? []).filter(row => row.bases.some(base => baseName(base) === 'Protocol'));
      if (ports.length !== 1 || !ports[0].methods.includes(called)) continue;
      const [port] = ports;
      const holders = [];
      for (const rows of classes.values()) {
        for (const row of rows) {
          if (row === port || testFile.test(row.file) || !row.methods.includes(called)) continue;
          // Only classes in store adapter files compete: a wrapper elsewhere is not a store.
          const info = await adapterStore(row.file);
          if (info) holders.push({ row, info });
        }
      }
      if (holders.length !== 1) continue;
      const { row, info } = holders[0];
      const satisfies = row.bases.some(base => baseName(base) === port.label) || port.methods.every(item => row.methods.includes(item));
      const site = wiring(row.label);
      if (!satisfies || !site) continue;
      const implementation = api.symbols.find(item => item.file === row.file && item.key === row.key + '.' + called);
      const target = implementation && methodsOf(row.file).find(item => item.start === implementation.line || item.start === implementation.startLine);
      if (!target) continue;
      found.push({ method: target, ...info, inferred: { rule: 'port \u2192 implementation (Protocol method name, ' +
        `single implementation, wired in ${site.file}:${site.line})` } });
    }
    return found;
  };
}

async function buildDataJourneys({ root, unified, analysis, sourceGraph, read, signal } = {}) {
  signal?.throwIfAborted();
  const graph = typeof sourceGraph === 'function' ? await sourceGraph(root, {}, { signal }) : sourceGraph;
  signal?.throwIfAborted();
  const empty = reason => ({ endpoints: [], types: {}, byBox: {},
    coverage: { endpoints: 0, withClients: 0, withStore: 0, truncated: false, reason } });
  const api = graph?.pythonApi;
  if (!api?.endpoints?.length) {
    return empty(api ? 'No FastAPI routes were found in the Python source.' :
      'Data journeys need a Python FastAPI backend. No Python source was analysed.');
  }
  const reader = read ?? defaultReader(root);
  const { nodes, ancestors, boxOfFile } = nodeIndex(unified);
  const types = typeResolver(api);
  const resolveParam = aliasResolver(api);
  const symbolOf = symbolIndex(api);
  const calls = callGraph(analysis);
  const methodsOf = file => (analysis.files.get(file)?.methods ?? []).map(id => analysis.methods.get(id)).filter(method => method && method.type !== 'CLASS');
  const handlerMethod = (file, line) => methodsOf(file).filter(method => method.start <= line && line <= method.end)
    .sort((a, b) => b.start - a.start)[0];
  // The box for a method: the leaf component that owns it, otherwise the box that lists its file.
  const methodBox = method => {
    let component = analysis.ownerOfMethod(method.id);
    while (component) {
      if (nodes.has('cb:' + component)) return 'cb:' + component;
      component = analysis.components.get(component)?.parent;
    }
    return boxOfFile(method.file);
  };

  const clientsOf = new Map();
  for (const edge of graph.edges ?? []) {
    if (edge.kind !== 'http' || !edge.file || testFile.test(edge.file) || evidenceOnlyFile(edge.file)) continue;
    const key = JSON.stringify([edge.method, edge.route, edge.targetFile, edge.targetLine]);
    if (!clientsOf.has(key)) clientsOf.set(key, []);
    clientsOf.get(key).push(edge);
  }

  const adapterFiles = new Map();
  const adapterStore = async file => {
    if (!adapterFiles.has(file)) {
      const text = await reader(file);
      const rows = text === undefined ? [] : storeAdapterOperations(file, text);
      adapterFiles.set(file, rows.length ? { store: rows[0].store, text } : null);
    }
    return adapterFiles.get(file);
  };
  const operationsIn = (text, method, store) => {
    const lines = text.split('\n').slice(method.start - 1, method.end);
    const body = lines.join('\n');
    const found = [];
    lines.forEach((content, index) => {
      if (/^\s*(?:#|\/\/)/.test(content)) return;
      sessionCall.lastIndex = 0;
      const match = sessionCall.exec(content);
      const op = match && readWrite(match[2], body);
      if (op) found.push({ op, name: match[2], file: method.file, line: method.start + index, store });
    });
    return found;
  };

  const bridge = createBridge({ api, resolveParam, symbolOf, methodsOf, adapterStore });
  const typeTable = {};
  const typeNote = { truncated: false };
  const addType = (name, prefer) => {
    const model = types.pick(name, prefer);
    if (!model || typeTable[name]) return;
    if (Object.keys(typeTable).length >= LIMIT.types) {
      typeNote.truncated = true;
      return;
    }
    const { fields, more } = types.fieldsOf(model);
    typeTable[name] = { file: model.file, line: model.line, box: boxOfFile(model.file) ?? null,
      fields: fields.slice(0, LIMIT.fields).map(field => ({ name: field.name, type: clip(field.type, 100) })),
      more: Math.max(0, fields.length - LIMIT.fields) + more };
  };

  const journeys = [];
  const seen = new Set();
  let truncated = false;
  for (const endpoint of api.endpoints) {
    signal?.throwIfAborted();
    const id = endpoint.method + ' ' + endpoint.route;
    if (seen.has(id)) continue;
    if (journeys.length >= LIMIT.endpoints) {
      truncated = true;
      break;
    }
    seen.add(id);

    const named = pathNames(endpoint.route);
    const params = endpoint.params.map(param => resolveParam(param, endpoint.file));
    const injected = params.filter(param => param.injected).map(param => param.name);
    const rest = params.filter(param => !param.injected && !FRAMEWORK_TYPES.has(baseName(param.type ?? '')));
    const pathInput = named.map(name => ({ name, type: clip(rest.find(param => param.name === name)?.type ?? null, 100) }));
    const bare = text => String(text ?? '').replace(/^Optional\[(.*)\]$/, '$1').replace(/\s*\|\s*None$/, '').replace(/^None\s*\|\s*/, '');
    const candidates = rest.filter(param => !named.includes(param.name) && param.kind == null &&
      types.pick(bare(param.type), endpoint.file));
    const explicitBody = rest.filter(param => param.kind === 'body');
    const bodies = explicitBody.length ? explicitBody : candidates;
    const bodyParam = bodies.length === 1 ? bodies[0] : undefined;
    const query = rest.filter(param => !named.includes(param.name) && param !== bodyParam &&
      (param.kind == null || param.kind === 'query')).map(param => ({ name: param.name, type: clip(param.type, 100) }));
    const input = { path: pathInput, query, body: bodyParam ? { type: clip(bodyParam.type, 100) } : null, injected };
    const returnsNothing = !endpoint.returns || endpoint.returns === 'None';
    const outType = clip(endpoint.responseModel ?? (returnsNothing ? null : endpoint.returns), 100);
    const output = { type: outType, status: endpoint.statusCode ?? 200, errors: endpoint.responseKeys };
    const inText = clip([...pathInput.map(item => item.name + (item.type ? ': ' + item.type : '')),
      ...query.map(item => item.name + (item.type ? ': ' + item.type : '')),
      ...(bodyParam ? [bodyParam.name + (bodyParam.type ? ': ' + bodyParam.type : '')] : [])].join(', ')) || null;

    const method = handlerMethod(endpoint.file, endpoint.line);
    const handlerBox = (method && methodBox(method)) ?? boxOfFile(endpoint.file);
    if (!handlerBox) continue;
    const handlerStep = { role: 'handler', box: handlerBox, function: endpoint.function, file: endpoint.file,
      line: endpoint.line, in: inText, out: outType };

    // Resolved client -> handler pairs, one entry per call site.
    const clients = [];
    for (const edge of clientsOf.get(JSON.stringify([endpoint.method, endpoint.route, endpoint.file, endpoint.line])) ?? []) {
      const box = boxOfFile(edge.file);
      if (!box || clients.some(item => item.file === edge.file && item.line === edge.line)) continue;
      const label = typeof edge.source === 'string' && edge.source.startsWith('symbol:') && edge.source.includes('#') ?
        decodeURIComponent(edge.source.slice(edge.source.indexOf('#') + 1).split('#').at(-1)) : null;
      clients.push({ file: edge.file, line: edge.line, box, function: label });
    }
    clients.sort((a, b) => byText(a.file, b.file) || a.line - b.line);
    if (clients.length > LIMIT.clients) {
      clients.length = LIMIT.clients;
      truncated = true;
    }

    // Breadth first over the recorded method calls from the handler, ordered by call-site line.
    const reached = [];
    if (method) {
      const visited = new Set([method.id]);
      let layer = [method.id];
      for (let depth = 1; depth <= LIMIT.depth && layer.length; depth++) {
        const next = [];
        for (const from of layer) {
          for (const edge of calls.get(from) ?? []) {
            if (visited.has(edge.to)) continue;
            visited.add(edge.to);
            const target = analysis.methods.get(edge.to);
            if (!target?.file || evidenceOnlyFile(target.file) || testFile.test(target.file)) continue;
            reached.push({ method: target, depth, callLine: edge.line });
            next.push(edge.to);
          }
        }
        layer = next;
      }
    }
    let adapter;
    let adapterAt = -1;
    for (const [index, item] of reached.entries()) {
      const info = await adapterStore(item.method.file);
      if (info) {
        adapter = { ...item, ...info };
        adapterAt = index;
        break;
      }
    }
    let operations = [];
    let inferred;
    let logicEnd = adapter ? adapterAt : reached.length;
    if (adapter) {
      for (const item of reached.filter(item => item.method.file === adapter.method.file)) {
        operations.push(...operationsIn(adapter.text, item.method, adapter.store));
      }
    } else if (method) {
      // No recorded call reaches an adapter: try the port bridge from the handler, then each reached method.
      const bridged = new Map();
      for (const [index, source] of [{ method }, ...reached].entries()) {
        for (const found of await bridge(source.method)) {
          const list = operationsIn(found.text, found.method, found.store);
          if (!list.length || bridged.has(found.method.id)) continue;
          bridged.set(found.method.id, { ...found, list });
          logicEnd = index;
        }
      }
      if (bridged.size) {
        const all = [...bridged.values()];
        adapter = { ...all[0], depth: 0, callLine: 0 };
        operations = all.flatMap(item => item.list);
        inferred = all[0].inferred;
        adapter.names = [...new Set(all.map(item => item.method.qualifiedName.split('.').slice(-2).join('.')))];
      }
    }
    const storeNode = adapter && operations.length ? storeBox(nodes, adapter.store) : undefined;
    const store = storeNode ? operations.slice(0, LIMIT.ops).map(item => ({ op: item.op, store: storeNode, file: item.file,
      line: item.line, box: boxOfFile(item.file) ?? methodBox(adapter.method) ?? storeNode })) : [];

    const describe = (target, role, line) => {
      const symbol = symbolOf(target);
      return { role, box: methodBox(target) ?? boxOfFile(target.file), function: target.qualifiedName.split('.').slice(-2).join('.'),
        file: target.file, line: line ?? symbol?.line ?? target.start, in: clip(symbol?.parameters || null), out: clip(symbol?.returns ?? null) };
    };
    const adapterStep = adapter && { ...describe(adapter.method, 'adapter', store[0]?.line), ...(inferred && { inferred }) };
    if (adapterStep && adapter.names?.length > 1) adapterStep.function = adapter.names.slice(0, 3).join(', ') + (adapter.names.length > 3 ? ` +${adapter.names.length - 3}` : '');
    // The journey starts from the box with the most call sites (ties: the first file).
    const perBox = new Map();
    for (const client of clients) perBox.set(client.box, (perBox.get(client.box) ?? 0) + 1);
    const primary = [...clients].sort((a, b) => perBox.get(b.box) - perBox.get(a.box))[0];
    const clientStep = primary && { role: 'client', box: primary.box, function: primary.function,
      file: primary.file, line: primary.line, in: null, out: null };
    const storeStep = store.length && { role: 'store', box: storeNode, function: operations[0].name, file: store[0].file,
      line: store[0].line, in: null, out: null, ...(inferred && { inferred }) };
    const room = LIMIT.steps - [clientStep, 1, adapterStep, storeStep].filter(Boolean).length;
    const used = new Set([handlerBox, adapterStep?.box].filter(Boolean));
    const logic = [];
    const sameBox = new Map();
    for (const [index, item] of reached.entries()) {
      if (index >= logicEnd) break;
      const step = describe(item.method, 'logic');
      if (!step.box || step.box === handlerBox || step.box === adapterStep?.box) continue;
      if (used.has(step.box)) {
        // More functions of a box already on the journey: name them on its step.
        sameBox.get(step.box)?.names.push(step.function);
        continue;
      }
      used.add(step.box);
      sameBox.set(step.box, { step, names: [step.function] });
      logic.push(step);
    }
    for (const { step, names } of sameBox.values()) {
      const unique = [...new Set(names)];
      if (unique.length > 1) step.function = unique.slice(0, 3).join(', ') + (unique.length > 3 ? ` +${unique.length - 3}` : '');
    }
    if (logic.length > room) logic.length = Math.max(0, room);
    const steps = [clientStep, handlerStep, ...logic, adapterStep, storeStep].filter(Boolean);
    if (!storeStep) steps.at(-1).note = NO_CALL;

    for (const name of [...types.names(outType, endpoint.file), ...types.names(input.body?.type, endpoint.file),
      ...query.flatMap(item => types.names(item.type, endpoint.file))]) addType(name, endpoint.file);
    journeys.push({ id, method: endpoint.method, path: endpoint.route, operationId: endpoint.operationId ?? null,
      handler: { file: endpoint.file, line: endpoint.line, function: endpoint.function, box: handlerBox },
      input, output, clients, steps, store, _in: types.names(input.body?.type, endpoint.file),
      _out: types.names(outType, endpoint.file) });
  }

  // One level of nested types: the model types that the fields of a listed type use.
  for (const name of Object.keys(typeTable)) {
    const { file, fields } = typeTable[name];
    for (const field of fields) for (const nested of types.names(field.type, file)) addType(nested, file);
  }

  // Per-box summary, aggregated up to every ancestor box.
  const byBox = {};
  const slot = box => (byBox[box] ??= { handles: new Set(), calls: new Set(), reads: 0, writes: 0, inTypes: new Set(), outTypes: new Set() });
  for (const journey of journeys) {
    for (const box of ancestors(journey.handler.box)) {
      slot(box).handles.add(journey.id);
      for (const name of journey._in) slot(box).inTypes.add(name);
      for (const name of journey._out) slot(box).outTypes.add(name);
    }
    for (const client of journey.clients) for (const box of ancestors(client.box)) slot(box).calls.add(journey.id);
    for (const entry of journey.store) {
      for (const box of ancestors(entry.box)) slot(box)[entry.op === 'read' ? 'reads' : 'writes']++;
    }
  }
  const sorted = set => [...set].sort(byText);
  const summary = Object.fromEntries(Object.entries(byBox).sort(([a], [b]) => byText(a, b)).map(([box, value]) => [box,
    { handles: sorted(value.handles), calls: sorted(value.calls), reads: value.reads, writes: value.writes,
      inTypes: sorted(value.inTypes), outTypes: sorted(value.outTypes) }]));
  for (const journey of journeys) {
    delete journey._in;
    delete journey._out;
  }
  return { endpoints: journeys, types: typeTable, byBox: summary,
    coverage: { endpoints: journeys.length, withClients: journeys.filter(item => item.clients.length).length,
      withStore: journeys.filter(item => item.store.length).length, truncated: truncated || typeNote.truncated } };
}

module.exports = { buildDataJourneys };
