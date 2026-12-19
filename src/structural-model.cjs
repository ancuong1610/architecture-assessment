'use strict';

// Pure structural model builder, folder-collapse edge aggregator, docstring extractor,
// and trace-from-anywhere call-graph builder. Runs in both Node and the webview.

(function () {
  const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
  const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const baseName = file => file.split('/').at(-1) || file;
  const dirName = file => {
    const idx = file.lastIndexOf('/');
    return idx > 0 ? file.slice(0, idx) : '';
  };

  // Same ignore list and order as the Project tab (src/project-tree.cjs): the assessment folder is hidden,
  // folders come before files, test folders last, then plain code-unit A-Z.
  const ASSESSMENT = '.architecture-assessment';
  const TEST_FOLDERS = new Set(['test', 'tests', '__tests__', 'spec']);
  const isIgnoredPath = file => file === ASSESSMENT || file.startsWith(ASSESSMENT + '/');
  const byName = (a, b) => a < b ? -1 : Number(a > b);

  function getFromMapOrObject(container, key) {
    if (!container) return undefined;
    if (typeof container.get === 'function') return container.get(key);
    return Object.hasOwn(container, key) ? container[key] : undefined;
  }

  // Real analyses keep bases as { Class: [base, ...] }; older shapes keep one flat list.
  const plainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const baseList = entry => Array.isArray(entry?.bases) ? entry.bases.map(String) :
    plainRecord(entry?.bases) ? Object.values(entry.bases).flat().map(String) : [];
  const classBaseMap = entry => plainRecord(entry?.bases) ?
    Object.fromEntries(Object.entries(entry.bases).map(([name, list]) => [name, Array.isArray(list) ? list.map(String) : []])) : {};
  const importLists = entry => ({
    internal: Array.isArray(entry?.imports?.internal) ? entry.imports.internal.map(normalizePath) : [],
    external: Array.isArray(entry?.imports?.external) ? entry.imports.external.map(String) : []
  });
  const fileExtras = entry => ({ bases: baseList(entry), classBases: classBaseMap(entry), imports: importLists(entry) });

  function normalizeAnalysis(analysis) {
    const files = new Map();
    const methods = new Map();
    const edges = [];
    if (!analysis || typeof analysis !== 'object') return { files, methods, edges };

    if (analysis.files instanceof Map) {
      for (const [rawPath, entry] of analysis.files) {
        const file = normalizePath(rawPath);
        if (!file) continue;
        files.set(file, { file, methods: Array.isArray(entry?.methods) ? [...entry.methods] : [], ...fileExtras(entry) });
      }
      if (analysis.methods instanceof Map) {
        for (const [id, m] of analysis.methods) {
          methods.set(id, { ...m, file: normalizePath(m.file) });
        }
      }
      for (const edge of analysis.edges ?? []) {
        const fromId = edge?.from?.id ?? edge?.[0];
        const toId = edge?.to?.id ?? edge?.[1];
        if (fromId && toId) edges.push([fromId, toId]);
      }
    } else if (analysis.files && typeof analysis.files === 'object') {
      for (const [rawPath, entry] of Object.entries(analysis.files)) {
        const file = normalizePath(rawPath);
        if (!file) continue;
        const memberIds = [];
        for (const [qualifiedName, row] of Object.entries(entry?.methods ?? {})) {
          if (!Array.isArray(row) || row.length < 5) continue;
          const [start, end, type, hash, id] = row;
          methods.set(id, { id, qualifiedName, file, start, end, type, hash });
          memberIds.push(id);
        }
        files.set(file, { file, methods: memberIds, ...fileExtras(entry) });
      }
      for (const row of analysis.edges ?? []) {
        if (Array.isArray(row) && row.length >= 2) edges.push([row[0], row[1]]);
      }
    }
    return { files, methods, edges };
  }

  // The host reads bases and imports from the raw analysis file (the parsed analysis drops them): merge them in.
  function mergeExtras(norm, extras) {
    for (const [rawPath, extra] of Object.entries(extras ?? {})) {
      const entry = norm.files.get(normalizePath(rawPath));
      if (!entry || !plainRecord(extra)) continue;
      const add = fileExtras(extra);
      if (!entry.bases.length) entry.bases = add.bases;
      if (!Object.keys(entry.classBases).length) entry.classBases = add.classBases;
      if (!entry.imports.internal.length && !entry.imports.external.length) entry.imports = add.imports;
    }
  }

  const baseIsError = base => /(Error|Exception)$/.test(String(base).split('.').at(-1));
  // Exception classes of one file: a class whose bases (directly, or through another class of the file) are exceptions.
  function errorClassNames(entry, classNames) {
    const found = new Set();
    const bases = entry?.classBases ?? {};
    for (let changed = true; changed;) {
      changed = false;
      for (const name of classNames) {
        if (found.has(name)) continue;
        const list = bases[name];
        if (list ? list.some(base => baseIsError(base) || found.has(base)) : baseIsError(name)) { found.add(name); changed = true; }
      }
    }
    return found;
  }

  // The callees that cross a file pair, as they read in code: `connect`, `HubInfo`. Constructing exception classes reads as `raises`.
  function crossingNames(targets, methods, isErrorClass) {
    if (!targets?.size) return [];
    const byName = new Map();
    let raised = 0;
    let total = 0;
    for (const [id, count] of targets) {
      total += count;
      const method = methods.get(id);
      if (method?.type === 'CLASS' && isErrorClass(method)) { raised += count; continue; }
      const short = String(method?.qualifiedName ?? id).split('.').at(-1);
      byName.set(short, (byName.get(short) ?? 0) + count);
    }
    if (raised * 2 >= total) return [['raises', raised]];
    if (raised) byName.set('raises', raised);
    return [...byName].sort((a, b) => b[1] - a[1] || byId(a[0], b[0])).slice(0, 2);
  }

  const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\//;
  const TEST_NAME = /^(test_|conftest)|_test\.|\.(test|spec)\./;
  const DATA_NAME = /(info|types?|models?|schema|dto|state|config|diagnostics?|records?|entities)$/;
  const TRANSPORT_NAME = /(transport|adapter|client|driver|gateway|socket|bridge|network|storage|database|http)$/;
  const ENTRY_NAME = /^(__init__\.py|(main|index|app|cli|server)\.[^.]+)$/;

  // Deterministic role of a file: what part it plays, for colour and the one-word badge.
  //   errors    mostly exception classes (bases read from the analysis, or the name)
  //   entry     __init__/main-style names, what an __init__ re-exports with the widest reach, or the widest reach of its folder
  //   transport named like an adapter/transport, or built on a third-party library
  //   data      named like info/types/diagnostics, or only enums, dataclasses and small records
  //   device    depends on an entry file of its folder and is not one of the above
  // ctx: { topFanOut, reExported (Set of paths an __init__ imports), reach (max fan-out among them), entries (Set of entry paths) }
  function fileRole(node, info, ctx) {
    const stem = node.name.replace(/\.[^.]+$/, '');
    if (TEST_FILE.test(node.path) || TEST_NAME.test(node.name)) return 'test';
    const symbols = node.symbols ?? [];
    const classes = symbols.filter(symbol => symbol.kind === 'CLASS');
    const errorNames = errorClassNames(info, classes.map(klass => klass.name));
    const inError = symbol => errorNames.has(symbol.name) || [...errorNames].some(name => symbol.name.startsWith(name + '.'));
    const flatBases = info?.bases ?? [];
    if ((classes.length && symbols.length && symbols.filter(inError).length / symbols.length >= 0.8) ||
      (!Object.keys(info?.classBases ?? {}).length && flatBases.length && flatBases.filter(baseIsError).length > flatBases.length / 2) ||
      /errors?|exceptions?/i.test(stem)) return 'errors';
    if (ctx.entries.has(node.path)) return 'entry';
    if (TRANSPORT_NAME.test(stem) || (info?.imports?.external?.length ?? 0) > 0) return 'transport';
    const plainClasses = classes.length > 0 && symbols.every(symbol => symbol.kind === 'CLASS' ||
      classes.some(klass => symbol.kind === 'METHOD' && symbol.name.startsWith(klass.name + '.') && !symbol.name.slice(klass.name.length + 1).includes('.'))) &&
      classes.every(klass => symbols.filter(symbol => symbol.kind === 'METHOD' && symbol.name.startsWith(klass.name + '.')).length <= 2);
    const enumsOnly = classes.length > 0 && classes.every(klass => (info?.classBases?.[klass.name] ?? []).some(base => /^(Enum|IntEnum|Flag|IntFlag|StrEnum)$/.test(base.split('.').at(-1))));
    if (DATA_NAME.test(stem) || plainClasses || enumsOnly) return 'data';
    if ([...ctx.entries].some(entry => entry !== node.path && !ENTRY_NAME.test(baseName(entry)) &&
      ((info?.imports?.internal ?? []).includes(entry) || (ctx.reaches.get(node.path)?.has(entry))))) return 'device';
    return 'module';
  }

  function buildStructuralModel(analysis, flowsOrCalls = [], options = {}) {
    const norm = normalizeAnalysis(analysis);
    mergeExtras(norm, options.extras);
    const extraCalls = Array.isArray(flowsOrCalls) ? flowsOrCalls :
      Array.isArray(flowsOrCalls?.calls) ? flowsOrCalls.calls : [];

    const fileList = (options.files ?
      [...new Set([...options.files, ...norm.files.keys()].map(normalizePath).filter(Boolean))] :
      [...norm.files.keys()]).filter(file => !isIgnoredPath(file) && (!file.startsWith('.') || !file.includes('/'))).sort(byName);
    const fileSet = new Set(fileList);

    // Build folder hierarchy exactly as on disk.
    const folders = new Map();
    function ensureFolder(folderPath) {
      if (!folderPath) return null;
      const id = 'dir:' + folderPath;
      if (folders.has(id)) return id;
      const parentPath = dirName(folderPath);
      const parent = ensureFolder(parentPath);
      const depth = folderPath.split('/').length;
      folders.set(id, {
        id, kind: 'folder', parent, name: baseName(folderPath), path: folderPath,
        depth, fanIn: 0, fanOut: 0, fileCount: 0, children: [],
        ...(getFromMapOrObject(options.descriptions, folderPath) && { description: String(getFromMapOrObject(options.descriptions, folderPath)) })
      });
      return id;
    }

    const fileNodes = new Map();
    for (const file of fileList) {
      const parentPath = dirName(file);
      const parent = ensureFolder(parentPath);
      const id = 'file:' + file;
      const methodIds = norm.files.get(file)?.methods ?? [];
      const symbols = methodIds
        .map(mid => norm.methods.get(mid))
        .filter(m => m && m.type !== 'MODULE')
        .sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || byId(a.qualifiedName ?? '', b.qualifiedName ?? ''))
        .map(m => ({ id: m.id, name: m.qualifiedName, kind: m.type, line: m.start, endLine: m.end }));
      const docstring = getFromMapOrObject(options.docstrings, file) ?? '';
      const testFiles = getFromMapOrObject(options.testFiles, file) ?? [];
      fileNodes.set(id, {
        id, kind: 'file', parent, name: baseName(file), path: file,
        depth: file.split('/').length, fanIn: 0, fanOut: 0,
        symbols, ...(docstring && { docstring }), ...(testFiles.length && { testFiles: [...testFiles] })
      });
      for (let p = parent; p; p = folders.get(p)?.parent) {
        folders.get(p).fileCount++;
      }
    }

    // Wire direct children on folders (folders first, test folders last, then files; A-Z).
    const folderRank = f => (TEST_FOLDERS.has(f.name) ? 1 : 0);
    const folderOrder = (a, b) => folderRank(a) - folderRank(b) || byName(a.name, b.name);
    for (const folder of [...folders.values()].sort(folderOrder)) {
      if (folder.parent && folders.has(folder.parent)) folders.get(folder.parent).children.push(folder.id);
    }
    for (const fileNode of [...fileNodes.values()].sort((a, b) => byName(a.name, b.name))) {
      if (fileNode.parent && folders.has(fileNode.parent)) folders.get(fileNode.parent).children.push(fileNode.id);
    }

    // Collect cross-file edges from analysis.edges, flows.calls, and explicit imports.
    const seenSymbolPairs = new Set();
    const pairCounts = new Map(); // "fromFile\ntoFile" -> count
    const pairTargets = new Map(); // "fromFile\ntoFile" -> Map(target symbol id -> calls)
    const addCallPair = (fromId, toId) => {
      const fromMethod = norm.methods.get(fromId);
      const toMethod = norm.methods.get(toId);
      if (!fromMethod || !toMethod) return;
      const fromFile = fromMethod.file;
      const toFile = toMethod.file;
      if (!fromFile || !toFile || fromFile === toFile || !fileSet.has(fromFile) || !fileSet.has(toFile)) return;
      const symKey = fromId + '\n' + toId;
      if (seenSymbolPairs.has(symKey)) return;
      seenSymbolPairs.add(symKey);
      const key = fromFile + '\n' + toFile;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      if (!pairTargets.has(key)) pairTargets.set(key, new Map());
      pairTargets.get(key).set(toId, (pairTargets.get(key).get(toId) ?? 0) + 1);
    };
    for (const [fromId, toId] of norm.edges) addCallPair(fromId, toId);
    for (const row of extraCalls) {
      if (Array.isArray(row) && row.length >= 2) addCallPair(row[0], row[1]);
    }
    for (const imp of options.imports ?? []) {
      const fromFile = normalizePath(Array.isArray(imp) ? imp[0] : imp?.fromFile ?? imp?.from);
      const toFile = normalizePath(Array.isArray(imp) ? imp[1] : imp?.toFile ?? imp?.to);
      if (!fromFile || !toFile || fromFile === toFile || !fileSet.has(fromFile) || !fileSet.has(toFile)) continue;
      const key = fromFile + '\n' + toFile;
      if (!pairCounts.has(key)) pairCounts.set(key, 1);
    }

    const isErrorClass = method => {
      const entry = norm.files.get(method.file);
      const names = [...norm.methods.values()].filter(m => m.file === method.file && m.type === 'CLASS').map(m => m.qualifiedName);
      return errorClassNames(entry, names).has(method.qualifiedName);
    };
    const errorCache = new Map();
    const cachedIsErrorClass = method => {
      const key = method.file + '\n' + method.qualifiedName;
      if (!errorCache.has(key)) errorCache.set(key, isErrorClass(method));
      return errorCache.get(key);
    };
    const edges = [...pairCounts.entries()]
      .map(([key, count]) => {
        const [fromFile, toFile] = key.split('\n');
        const names = crossingNames(pairTargets.get(key), norm.methods, cachedIsErrorClass);
        const top = names.map(([name]) => name).join(' · ') || 'imports';
        return { from: 'file:' + fromFile, to: 'file:' + toFile, count, top, names,
          label: names.length ? `${top} ×${count}` : 'imports' };
      })
      .sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to));

    // Fan-in / fan-out on files (distinct dependency files) and folders (distinct external file pairs).
    const folderIn = new Map();
    const folderOut = new Map();
    const ancestorsOf = id => {
      const list = [];
      let cur = fileNodes.get(id)?.parent ?? folders.get(id)?.parent;
      while (cur) { list.push(cur); cur = folders.get(cur)?.parent; }
      return list;
    };
    for (const edge of edges) {
      const fromNode = fileNodes.get(edge.from);
      const toNode = fileNodes.get(edge.to);
      if (fromNode) fromNode.fanOut++;
      if (toNode) toNode.fanIn++;
      const fromAnc = new Set(ancestorsOf(edge.from));
      const toAnc = new Set(ancestorsOf(edge.to));
      for (const anc of fromAnc) {
        if (!toAnc.has(anc)) {
          if (!folderOut.has(anc)) folderOut.set(anc, new Set());
          folderOut.get(anc).add(edge.to);
        }
      }
      for (const anc of toAnc) {
        if (!fromAnc.has(anc)) {
          if (!folderIn.has(anc)) folderIn.set(anc, new Set());
          folderIn.get(anc).add(edge.from);
        }
      }
    }
    for (const [id, folder] of folders) {
      folder.fanIn = folderIn.get(id)?.size ?? 0;
      folder.fanOut = folderOut.get(id)?.size ?? 0;
    }

    const topFanOut = new Map();
    for (const node of fileNodes.values()) topFanOut.set(node.parent, Math.max(topFanOut.get(node.parent) ?? 0, node.fanOut));
    // Entries: main/__init__-style names; the file with the widest reach in its folder; what an __init__ re-exports with the widest reach.
    const reExported = new Set();
    for (const node of fileNodes.values()) {
      if (node.name === '__init__.py') for (const target of norm.files.get(node.path)?.imports?.internal ?? []) reExported.add(target);
    }
    const reExportReach = new Map();
    for (const node of fileNodes.values()) {
      if (reExported.has(node.path)) reExportReach.set(node.parent, Math.max(reExportReach.get(node.parent) ?? 0, node.fanOut));
    }
    const entries = new Set();
    for (const node of fileNodes.values()) {
      if (ENTRY_NAME.test(node.name) || (node.fanOut >= 3 && node.fanOut === topFanOut.get(node.parent)) ||
        (reExported.has(node.path) && node.fanOut >= 2 && node.fanOut === reExportReach.get(node.parent))) entries.add(node.path);
    }
    const reaches = new Map();
    for (const edge of edges) {
      const from = edge.from.slice(5);
      if (!reaches.has(from)) reaches.set(from, new Set());
      reaches.get(from).add(edge.to.slice(5));
    }
    for (const node of fileNodes.values()) node.role = fileRole(node, norm.files.get(node.path), { entries, reaches });
    for (const folder of folders.values()) folder.role = 'folder';

    // Quiet cards: folders and files with no analysed code stay visible but muted.
    const quietName = name => {
      const n = name.toLowerCase();
      if (TEST_FOLDERS.has(n)) return 'tests';
      if (/^(docs?|documentation|specs?)$/.test(n)) return 'docs';
      if (/^examples?$/.test(n)) return 'examples';
      return '';
    };
    for (const node of fileNodes.values()) node.analysed = norm.files.has(node.path);
    for (const file of fileNodes.values()) {
      if (!file.analysed) continue;
      for (let p = file.parent; p; p = folders.get(p)?.parent) folders.get(p).analysed = true;
    }
    for (const folder of folders.values()) {
      folder.analysed = !!folder.analysed;
      if (!folder.analysed) {
        const kind = quietName(folder.path.split('/').find(part => quietName(part)) ?? folder.name);
        folder.quietLabel = 'not analysed' + (kind ? ': ' + kind : '');
      }
    }

    // Depth-first in tree order: every parent comes before its children, siblings in Project-tab order.
    const all = new Map([...folders, ...fileNodes]);
    const roots = [
      ...[...folders.values()].filter(f => !f.parent).sort(folderOrder),
      ...[...fileNodes.values()].filter(f => !f.parent).sort((a, b) => byName(a.name, b.name))
    ];
    const nodes = [];
    const walk = node => { nodes.push(node); for (const id of node.children ?? []) walk(all.get(id)); };
    roots.forEach(walk);
    return { nodes, edges };
  }

  function visibleStructuralGraph(structural, { expanded = new Set() } = {}) {
    if (!structural || !Array.isArray(structural.nodes)) return { nodes: [], edges: [] };
    const byIdMap = new Map(structural.nodes.map(n => [n.id, n]));
    const isExpanded = id => typeof expanded?.has === 'function' ? expanded.has(id) : Array.isArray(expanded) && expanded.includes(id);

    const visibleNodes = [];
    const visibleIds = new Set();
    for (const node of structural.nodes) {
      let ok = true;
      for (let p = node.parent; p; p = byIdMap.get(p)?.parent) {
        if (!isExpanded(p)) { ok = false; break; }
      }
      if (!ok) continue;
      visibleIds.add(node.id);
      const isFolder = node.kind === 'folder';
      visibleNodes.push({
        ...node,
        canExpand: isFolder && (node.children?.length ?? 0) > 0,
        expanded: isFolder && isExpanded(node.id)
      });
    }

    // Map any file node to its highest visible ancestor (itself or a collapsed folder).
    const visibleAncestor = id => {
      let cur = id;
      while (cur && !visibleIds.has(cur)) cur = byIdMap.get(cur)?.parent;
      return cur;
    };

    const agg = new Map();
    for (const edge of structural.edges ?? []) {
      const from = visibleAncestor(edge.from);
      const to = visibleAncestor(edge.to);
      if (!from || !to || from === to) continue;
      const key = from + '->' + to;
      if (!agg.has(key)) agg.set(key, { id: key, from, to, count: 0, filePairs: 0, names: new Map() });
      const entry = agg.get(key);
      entry.count += edge.count ?? 1;
      entry.filePairs += 1;
      for (const [name, count] of edge.names ?? []) entry.names.set(name, (entry.names.get(name) ?? 0) + count);
    }
    const topNames = (names, limit) => [...names].sort((a, b) => b[1] - a[1] || byId(a[0], b[0])).slice(0, limit);

    // One edge per pair of boxes: arrows both ways merge into one bidirectional edge labelled `forward ⇄ back`, each its top name.
    const directional = [...agg.values()].sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to));
    const edges = [];
    const merged = new Set();
    const finish = ({ names, ...rest }) => {
      const top2 = topNames(names, 2);
      const top = top2.map(([name]) => name).join(' · ') || 'imports';
      return { ...rest, names: top2, top, topName: top2[0]?.[0] ?? 'imports' };
    };
    for (const raw of directional) {
      if (merged.has(raw.id)) continue;
      const edge = finish(raw);
      const backRaw = agg.get(raw.to + '->' + raw.from);
      if (backRaw) {
        merged.add(backRaw.id);
        const back = finish(backRaw);
        edges.push({ ...edge, count: edge.count + back.count, filePairs: edge.filePairs + back.filePairs, bidirectional: true,
          label: `${edge.topName} ⇄ ${back.topName}`, reverse: { count: back.count, top: back.top } });
      } else {
        edges.push({ ...edge, label: edge.names.length ? `${edge.top} ×${edge.count}` : 'imports' });
      }
    }
    return { nodes: visibleNodes, edges };
  }

  function firstParagraph(raw) {
    const lines = String(raw ?? '').split(/\r\n?|\n/).map(l => l.trim());
    let start = 0;
    while (start < lines.length && !lines[start]) start++;
    const para = [];
    for (let i = start; i < lines.length; i++) {
      if (!lines[i]) break;
      para.push(lines[i]);
    }
    return para.join(' ').replace(/\s+/g, ' ').trim();
  }

  function extractDocstring(file, text) {
    if (typeof text !== 'string' || !text) return '';
    const ext = (file.includes('.') ? '.' + file.split('.').at(-1) : '').toLowerCase();
    const lines = text.split(/\r\n?|\n/);
    if (ext === '.py') {
      let i = 0;
      while (i < lines.length && (/^[ \t]*$/.test(lines[i]) || /^[ \t]*#/.test(lines[i]))) i++;
      if (i >= lines.length) return '';
      const match = /^[ \t]*[rRuUbBfF]{0,2}("""|''')([\s\S]*)$/.exec(lines[i]);
      if (!match) return '';
      const quote = match[1];
      const rest = match[2];
      const sameLineEnd = rest.indexOf(quote);
      if (sameLineEnd >= 0) return firstParagraph(rest.slice(0, sameLineEnd));
      const collected = [rest];
      for (let j = i + 1; j < lines.length; j++) {
        const endIdx = lines[j].indexOf(quote);
        if (endIdx >= 0) {
          collected.push(lines[j].slice(0, endIdx));
          break;
        }
        collected.push(lines[j]);
      }
      return firstParagraph(collected.join('\n'));
    }
    // JS/TS/Java/C/Go/Rust: leading /** ... */ or /* ... */ or contiguous // comments (skipping shebang and 'use strict').
    let i = 0;
    while (i < lines.length && (/^[ \t]*$/.test(lines[i]) || /^#!/.test(lines[i]) || /^[ \t]*['"]use strict['"];?[ \t]*$/.test(lines[i]))) i++;
    if (i >= lines.length) return '';
    const blockStart = /^[ \t]*\/\*+\s?(.*)$/.exec(lines[i]);
    if (blockStart) {
      const collected = [];
      let line = blockStart[1];
      for (let j = i; j < lines.length; j++) {
        const current = j === i ? line : lines[j];
        const endIdx = current.indexOf('*/');
        const chunk = (endIdx >= 0 ? current.slice(0, endIdx) : current).replace(/^[ \t]*\*+[ \t]?/, '');
        collected.push(chunk);
        if (endIdx >= 0) break;
      }
      return firstParagraph(collected.join('\n'));
    }
    if (/^[ \t]*\/\/\/?/.test(lines[i])) {
      const collected = [];
      for (let j = i; j < lines.length; j++) {
        const m = /^[ \t]*\/\/\/?[ \t]?(.*)$/.exec(lines[j]);
        if (!m) break;
        collected.push(m[1]);
      }
      return firstParagraph(collected.join('\n'));
    }
    return '';
  }

  function traceCandidates(callGraph, flows) {
    if (!callGraph || !Array.isArray(callGraph.methods)) return [];
    const outCounts = new Map();
    for (const [from] of callGraph.edges ?? []) {
      outCounts.set(from, (outCounts.get(from) ?? 0) + 1);
    }

    // Match detected entries from flows.json to method ids.
    const entryOrder = new Map();
    const methodsByFile = new Map();
    for (const row of callGraph.methods) {
      const [id, qualifiedName, file, start, end, type] = row;
      if (!methodsByFile.has(file)) methodsByFile.set(file, []);
      methodsByFile.get(file).push({ id, qualifiedName, file, start, end, type });
    }
    const pathsByEntry = new Map((flows?.paths ?? []).map(p => [p.entry, p]));
    (flows?.entries ?? []).forEach((entry, idx) => {
      const firstSym = pathsByEntry.get(entry.id)?.steps?.[0]?.symbol;
      if (firstSym && !entryOrder.has(firstSym)) {
        entryOrder.set(firstSym, idx);
        return;
      }
      const candidates = (methodsByFile.get(entry.file) ?? []).filter(m => m.type !== 'MODULE');
      const exact = candidates.find(m => m.qualifiedName === entry.name) ??
        candidates.find(m => m.start <= entry.line && entry.line <= m.end);
      if (exact && !entryOrder.has(exact.id)) entryOrder.set(exact.id, idx);
    });

    const list = [];
    for (const [id, qualifiedName, file, start, , type] of callGraph.methods) {
      if (type === 'MODULE') continue;
      const isEntry = entryOrder.has(id);
      list.push({
        id,
        name: qualifiedName,
        qualifiedName,
        file,
        line: start,
        kind: type,
        isEntry,
        entryRank: isEntry ? entryOrder.get(id) : Infinity,
        outCalls: outCounts.get(id) ?? 0
      });
    }
    list.sort((a, b) =>
      (a.isEntry !== b.isEntry ? (a.isEntry ? -1 : 1) : 0) ||
      a.entryRank - b.entryRank ||
      b.outCalls - a.outCalls ||
      byId(a.qualifiedName, b.qualifiedName) ||
      byId(a.file, b.file)
    );
    return list.map(({ entryRank, ...rest }) => rest);
  }

  function traceFromSymbol(callGraph, startSymbolId, { maxDepth = 8, maxFiles = 16, maxEdges = 40 } = {}) {
    const empty = { nodes: [], edges: [], unreached: [], more: 0, overflow: [], startedFrom: 'trace', root: null };
    if (!callGraph || !Array.isArray(callGraph.methods)) return empty;
    const methods = new Map();
    for (const [id, qualifiedName, file, start, end, type] of callGraph.methods) {
      methods.set(id, { id, qualifiedName, file, start, end, type });
    }
    const startSym = methods.get(startSymbolId);
    if (!startSym) return empty;

    const adj = new Map();
    for (const [from, to, line] of callGraph.edges ?? []) {
      if (!methods.has(from) || !methods.has(to)) continue;
      if (!adj.has(from)) adj.set(from, []);
      adj.get(from).push({ to, line: line || 0 });
    }
    for (const list of adj.values()) {
      list.sort((a, b) => a.line - b.line || byId(methods.get(a.to).qualifiedName, methods.get(b.to).qualifiedName));
    }

    // If a CLASS is picked and has no direct outgoing calls, seed from its methods in line order.
    const seeds = [startSym.id];
    if (startSym.type === 'CLASS' && !(adj.get(startSym.id)?.length)) {
      const prefix = startSym.qualifiedName + '.';
      const members = [...methods.values()]
        .filter(m => m.file === startSym.file && m.id !== startSym.id && m.qualifiedName.startsWith(prefix))
        .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
      for (const m of members) seeds.push(m.id);
    }

    const visitedSym = new Set(seeds);
    const queue = seeds.map(id => ({ id, depth: 0 }));
    const fileOrder = new Map(); // file -> { id, title, kind, file, line, step, depth }
    const ensureFile = (file, line, depth) => {
      if (fileOrder.has(file)) return fileOrder.get(file);
      if (fileOrder.size >= maxFiles) return null;
      const node = {
        id: 'file:' + file,
        title: baseName(file),
        kind: 'file',
        file,
        line: line || 1,
        step: fileOrder.size + 1,
        depth
      };
      fileOrder.set(file, node);
      return node;
    };
    ensureFile(startSym.file, startSym.start, 0);

    const edges = [];
    const seenEdge = new Set();
    while (queue.length && edges.length < maxEdges) {
      const { id, depth } = queue.shift();
      if (depth >= maxDepth) continue;
      const caller = methods.get(id);
      const fromNode = fileOrder.get(caller.file);
      if (!fromNode) continue;
      for (const { to, line } of adj.get(id) ?? []) {
        const callee = methods.get(to);
        if (!callee || callee.type === 'MODULE') continue;
        const toNode = ensureFile(callee.file, callee.start, depth + 1);
        if (!toNode) continue;
        const label = callee.qualifiedName;
        const edgeKey = `${fromNode.id}->${toNode.id}:${label}`;
        if (!seenEdge.has(edgeKey)) {
          seenEdge.add(edgeKey);
          const back = toNode.step < fromNode.step;
          edges.push({ from: fromNode.id, to: toNode.id, label, line, ...(back && { back: true }) });
          if (edges.length >= maxEdges) break;
        }
        if (!visitedSym.has(to) && depth + 1 < maxDepth) {
          visitedSym.add(to);
          queue.push({ id: to, depth: depth + 1 });
        }
      }
    }

    return {
      nodes: [...fileOrder.values()],
      edges,
      unreached: [],
      more: 0,
      overflow: [],
      startedFrom: 'trace',
      root: { id: startSym.id, name: startSym.qualifiedName, file: startSym.file, line: startSym.start }
    };
  }

  const api = { isIgnoredPath, buildStructuralModel, visibleStructuralGraph, extractDocstring, traceCandidates, traceFromSymbol };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.StructuralModel = api;
})();
