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
      callees: counts(calleeCounts)
    };
  }

  const api = { buildFileAnatomy };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.FileAnatomy = api;
})();
