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

  const baseList = entry => Array.isArray(entry?.bases) ? entry.bases.map(String) : [];

  function normalizeAnalysis(analysis) {
    const files = new Map();
    const methods = new Map();
    const edges = [];
    if (!analysis || typeof analysis !== 'object') return { files, methods, edges };

    if (analysis.files instanceof Map) {
      for (const [rawPath, entry] of analysis.files) {
        const file = normalizePath(rawPath);
        if (!file) continue;
        files.set(file, { file, methods: Array.isArray(entry?.methods) ? [...entry.methods] : [], bases: baseList(entry) });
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
        files.set(file, { file, methods: memberIds, bases: baseList(entry) });
      }
      for (const row of analysis.edges ?? []) {
        if (Array.isArray(row) && row.length >= 2) edges.push([row[0], row[1]]);
      }
    }
    return { files, methods, edges };
  }

  // The most-called target symbol of a file pair, as it reads in code: `connect()` for functions and methods, `Light` for classes.
  function topTarget(targets, methods) {
    if (!targets?.size) return 'imports';
    const [id] = [...targets].sort((a, b) => b[1] - a[1] || byId(methods.get(a[0])?.qualifiedName ?? '', methods.get(b[0])?.qualifiedName ?? ''))[0];
    const method = methods.get(id);
    const short = String(method?.qualifiedName ?? id).split('.').at(-1);
    return method?.type === 'CLASS' ? short : short + '()';
  }

  const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\//;
  const TEST_NAME = /^(test_|conftest)|_test\.|\.(test|spec)\./;
  const DATA_NAME = /(info|types?|models?|schema|dto|state|config|transport)\b/;
  const ENTRY_NAME = /^(__init__\.py|(main|index|app|cli|server)\.[^.]+)$/;
  const baseIsError = base => /(Error|Exception)$/.test(String(base).split('.').at(-1));

  // Deterministic role of a file: what part it plays, for colour and the one-word badge. Fan-out is needed for entries.
  function fileRole(node, analysisFile, topFanOut) {
    const stem = node.name.replace(/\.[^.]+$/, '');
    if (TEST_FILE.test(node.path) || TEST_NAME.test(node.name)) return 'test';
    const bases = analysisFile?.bases ?? [];
    if ((bases.length && bases.filter(baseIsError).length > bases.length / 2) || /errors?|exceptions?/i.test(stem)) return 'errors';
    if (ENTRY_NAME.test(node.name) || (node.fanOut >= 3 && node.fanOut === topFanOut)) return 'entry';
    const symbols = node.symbols ?? [];
    const classes = symbols.filter(symbol => symbol.kind === 'CLASS');
    const plainClasses = classes.length > 0 && symbols.every(symbol => symbol.kind === 'CLASS' ||
      classes.some(klass => symbol.kind === 'METHOD' && symbol.name.startsWith(klass.name + '.') && !symbol.name.slice(klass.name.length + 1).includes('.'))) &&
      classes.every(klass => symbols.filter(symbol => symbol.kind === 'METHOD' && symbol.name.startsWith(klass.name + '.')).length <= 2);
    if (DATA_NAME.test(stem) || plainClasses) return 'data';
    return 'module';
  }

  function buildStructuralModel(analysis, flowsOrCalls = [], options = {}) {
    const norm = normalizeAnalysis(analysis);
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

    const edges = [...pairCounts.entries()]
      .map(([key, count]) => {
        const [fromFile, toFile] = key.split('\n');
        const top = topTarget(pairTargets.get(key), norm.methods);
        return { from: 'file:' + fromFile, to: 'file:' + toFile, count, top, label: `${top} ×${count}` };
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
    for (const node of fileNodes.values()) node.role = fileRole(node, norm.files.get(node.path), topFanOut.get(node.parent));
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
      if (!agg.has(key)) agg.set(key, { id: key, from, to, count: 0, filePairs: 0, top: edge.top, topCount: -1 });
      const entry = agg.get(key);
      entry.count += edge.count ?? 1;
      entry.filePairs += 1;
      if ((edge.count ?? 1) > entry.topCount) { entry.top = edge.top; entry.topCount = edge.count ?? 1; }
    }

    // One edge per pair of boxes: arrows both ways merge into a bidirectional edge labelled `top ⇄ top`.
    const directional = [...agg.values()].sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to));
    const edges = [];
    const merged = new Set();
    for (const edge of directional) {
      if (merged.has(edge.id)) continue;
      const { topCount, ...rest } = edge;
      const back = agg.get(edge.to + '->' + edge.from);
      if (back) {
        merged.add(back.id);
        edges.push({ ...rest, count: edge.count + back.count, filePairs: edge.filePairs + back.filePairs, bidirectional: true,
          label: `${edge.top ?? 'imports'} ⇄ ${back.top ?? 'imports'}`, reverse: { count: back.count, top: back.top } });
      } else {
        edges.push({ ...rest, label: `${edge.top ?? 'imports'} ×${edge.count}` });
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
