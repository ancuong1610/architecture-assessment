'use strict';

// Pure inside-a-file model. Runs in both Node and the webview.
(function () {
  const byName = (a, b) => a < b ? -1 : Number(a > b);
  const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const sortedStrings = values => [...new Set((Array.isArray(values) ? values : [])
    .filter(value => typeof value === 'string'))].sort(byName);

  function buildFileAnatomy(analysis, flowsOrCalls, filePath) {
    const file = normalizePath(filePath);
    const fileEntries = new Map();
    const symbols = new Map();
    for (const [rawPath, entry] of Object.entries(analysis?.files && typeof analysis.files === 'object' ? analysis.files : {})) {
      const path = normalizePath(rawPath);
      if (!path || !entry || typeof entry !== 'object') continue;
      fileEntries.set(path, entry);
      for (const [name, row] of Object.entries(entry.methods && typeof entry.methods === 'object' ? entry.methods : {})) {
        if (!Array.isArray(row) || row.length < 5 || typeof row[4] !== 'string') continue;
        symbols.set(row[4], { id: row[4], name, file: path, line: row[0], end: row[1], type: row[2] });
      }
    }

    const entry = fileEntries.get(file);
    const ownSymbols = [...symbols.values()].filter(symbol => symbol.file === file)
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || byName(a.name, b.name));
    const classSymbols = ownSymbols.filter(symbol => symbol.type === 'CLASS');
    const ownerOf = symbol => classSymbols
      .filter(owner => symbol.name.startsWith(owner.name + '.'))
      .sort((a, b) => b.name.length - a.name.length || byName(a.name, b.name))[0];
    const classes = classSymbols.map(owner => ({
      name: owner.name,
      bases: Array.isArray(entry?.bases?.[owner.name]) ? [...entry.bases[owner.name]] : [],
      line: owner.line,
      methods: ownSymbols.filter(symbol => symbol.type === 'METHOD' && ownerOf(symbol)?.id === owner.id)
        .map(({ id, name, line, end }) => ({ id, name, line, end }))
    }));
    const functions = ownSymbols.filter(symbol => symbol.type === 'FUNCTION' && !ownSymbols.some(parent =>
      parent.id !== symbol.id && parent.type !== 'MODULE' && symbol.name.startsWith(parent.name + '.')))
      .map(({ id, name, line, end }) => ({ id, name, line, end }));

    const pairs = new Map();
    const addCall = (from, to, line) => {
      if (typeof from !== 'string' || typeof to !== 'string' || !symbols.has(from) || !symbols.has(to)) return;
      const key = from + '\n' + to;
      const validLine = Number.isInteger(line) && line > 0 ? line : 0;
      const previous = pairs.get(key);
      if (!previous) pairs.set(key, { from, to, line: validLine });
      else if (validLine && (!previous.line || validLine < previous.line)) previous.line = validLine;
    };
    for (const row of Array.isArray(analysis?.edges) ? analysis.edges : []) {
      if (!Array.isArray(row)) continue;
      let line = 0;
      for (const site of Array.isArray(row[2]) ? row[2] : []) {
        if (Array.isArray(site) && Number.isInteger(site[0]) && site[0] > 0 && (!line || site[0] < line)) line = site[0];
      }
      addCall(row[0], row[1], line);
    }
    const extraCalls = Array.isArray(flowsOrCalls) ? flowsOrCalls :
      Array.isArray(flowsOrCalls?.calls) ? flowsOrCalls.calls : [];
    for (const row of extraCalls) if (Array.isArray(row)) addCall(row[0], row[1], row[2]);

    const innerCalls = [];
    const callerCounts = new Map();
    const calleeCounts = new Map();
    const increment = (counts, path) => counts.set(path, (counts.get(path) ?? 0) + 1);
    for (const call of pairs.values()) {
      const fromFile = symbols.get(call.from).file;
      const toFile = symbols.get(call.to).file;
      if (fromFile === file && toFile === file) innerCalls.push(call);
      else if (toFile === file) increment(callerCounts, fromFile);
      else if (fromFile === file) increment(calleeCounts, toFile);
    }
    innerCalls.sort((a, b) => (a.line || Number.MAX_SAFE_INTEGER) - (b.line || Number.MAX_SAFE_INTEGER) ||
      byName(a.from, b.from) || byName(a.to, b.to));
    // The method (or module function) a symbol belongs to, so a call from a nested function counts for its owner.
    const ownRoot = symbol => {
      let root = symbol;
      for (;;) {
        const parent = ownSymbols.filter(item => item.id !== root.id && item.type !== 'MODULE' && item.type !== 'CLASS' &&
          root.name.startsWith(item.name + '.')).sort((a, b) => b.name.length - a.name.length)[0];
        if (!parent) return root;
        root = parent;
      }
    };
    // Per method and other file: the callee called most across the file, and how many calls go to that file.
    const popularity = new Map();
    for (const call of pairs.values()) popularity.set(call.to, (popularity.get(call.to) ?? 0) + 1);
    const reachBy = new Map();
    const helperPairs = new Map();
    for (const call of pairs.values()) {
      const from = symbols.get(call.from), to = symbols.get(call.to);
      if (from.file !== file) continue;
      const root = ownRoot(from);
      if (to.file === file) {
        if (to.id !== root.id) helperPairs.set(root.id + '\n' + to.id, { from: root.id, to: to.id });
        continue;
      }
      const key = root.id + '\n' + to.file;
      const entry = reachBy.get(key) ?? { from: root.id, file: to.file, name: '', count: 0, best: -1, line: root.line };
      entry.count++;
      const rank = popularity.get(to.id) ?? 0;
      const short = to.name.split('.').at(-1);
      if (rank > entry.best || rank === entry.best && byName(short, entry.name) < 0) { entry.best = rank; entry.name = short; }
      reachBy.set(key, entry);
    }
    const reach = [...reachBy.values()].sort((a, b) => a.line - b.line || byName(a.from, b.from) || byName(a.file, b.file))
      .map(({ from, file: target, name, count }) => ({ from, file: target, name, count }));
    const helperCalls = [...helperPairs.values()].sort((a, b) => byName(a.from, b.from) || byName(a.to, b.to));
    const counts = map => [...map].map(([path, count]) => ({ file: path, count })).sort((a, b) => byName(a.file, b.file));

    return {
      file,
      uses: {
        internal: sortedStrings(entry?.imports?.internal),
        external: sortedStrings(entry?.imports?.external),
        stdlib: sortedStrings(entry?.imports?.external_stdlib)
      },
      classes,
      functions,
      innerCalls,
      callers: counts(callerCounts),
      callees: counts(calleeCounts),
      reach,
      helperCalls
    };
  }

  const api = { buildFileAnatomy };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.FileAnatomy = api;
})();
