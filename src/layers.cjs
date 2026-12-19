'use strict';

// Deterministic file-layer detection. Runs in Node and in the webview.
(function () {
  const LABELS = { frontend: 'Frontend', backend: 'Backend', data: 'Data', infra: 'Infra' };
  const ORDER = ['frontend', 'backend', 'data', 'infra'];
  const MODULES = {
    frontend: /^(?:react(?:-dom)?|vue|svelte|next)(?:\/|$)|^@angular\//i,
    backend: /^(?:express|fastify|koa|flask|fastapi|django|spring)(?:[/.]|$)|^org\.springframework(?:[/.]|$)|^http\.createServer$/i,
    data: /^(?:sqlalchemy|prisma|mongoose|neo4j|pg|mysql|sqlite3|redis|typeorm)(?:[/.]|$)|^@prisma\//i
  };
  const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const byPath = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');

  function entries(container) {
    if (container instanceof Map) return [...container.entries()];
    return container && typeof container === 'object' ? Object.entries(container) : [];
  }

  function sourceFor(sources, file) {
    if (sources instanceof Map) return sources.get(file) ?? '';
    return sources && typeof sources === 'object' ? sources[file] ?? '' : '';
  }

  function importText(value) {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    return [value.module, value.name, value.path, value.from, value.import].filter(item => typeof item === 'string').join(' ');
  }

  function sourceImports(text) {
    const found = [];
    const collect = (pattern, group = 1) => {
      for (const match of text.matchAll(pattern)) found.push(match[group]);
    };
    collect(/(?:\bfrom\s*|\bimport\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"]+)['"]/g);
    collect(/^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/gm);
    collect(/^\s*import\s+([A-Za-z_][\w.]*)/gm);
    return found;
  }

  function infraFile(file) {
    const name = file.split('/').at(-1);
    return /^(?:dockerfile(?:\.[^/]+)?|docker-compose\.ya?ml|jenkinsfile|\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml)$/i.test(name) ||
      /\.dockerfile$/i.test(name) || /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(file) ||
      /^\.(?:circleci|buildkite)\//i.test(file) || /(?:^|\/)(?:k8s|kubernetes)(?:\/|$)/i.test(file) && /\.ya?ml$/i.test(file);
  }

  function classify(file, imports, source) {
    if (infraFile(file)) return 'infra';
    if (/\b(?:document|window)\./.test(source) || /\bhttp\.createServer\s*\(/.test(source)) {
      if (/\bhttp\.createServer\s*\(/.test(source)) return 'backend';
      return 'frontend';
    }
    for (const id of ORDER) {
      if (id === 'infra') continue;
      if (imports.some(value => MODULES[id].test(value))) return id;
    }
    return undefined;
  }

  function detectLayers({ analysis, sources } = {}) {
    const files = new Map(entries(analysis?.files).map(([raw, entry]) => [normalizePath(raw), entry]));
    // Native analyses keep non-source infrastructure in coverage rather than in files.
    for (const row of analysis?.coverage?.not_analyzed_files ?? analysis?.metadata?.file_coverage_summary?.not_analyzed_files ?? []) {
      const file = normalizePath(row?.file ?? row?.path ?? row);
      if (file && infraFile(file)) files.set(file, undefined);
    }
    if (!files.size) return null;

    const assigned = new Map();
    for (const [file, entry] of files) {
      const source = String(sourceFor(sources, file) ?? '');
      const raw = entry?.imports;
      const declared = Array.isArray(raw) ? raw.map(importText).filter(Boolean) :
        raw && typeof raw === 'object' && (Array.isArray(raw.external) || Array.isArray(raw.external_stdlib)) ?
          [...(raw.external ?? []), ...(raw.external_stdlib ?? [])].map(importText).filter(Boolean) : undefined;
      const imports = declared ?? sourceImports(source);
      const layer = classify(file, imports, source);
      if (layer) {
        if (!assigned.has(layer)) assigned.set(layer, []);
        assigned.get(layer).push(file);
      }
    }

    // Files with no framework import join their top folder's layer when one layer holds at least 60% of that folder's classified files.
    const topOf = file => file.includes('/') ? file.split('/')[0] : '';
    const layerOf = new Map([...assigned].flatMap(([layer, list]) => list.map(file => [file, layer])));
    const tally = new Map();
    for (const [file, layer] of layerOf) {
      const counts = tally.get(topOf(file)) ?? new Map();
      counts.set(layer, (counts.get(layer) ?? 0) + 1);
      tally.set(topOf(file), counts);
    }
    for (const file of files.keys()) {
      if (layerOf.has(file) || !topOf(file)) continue;
      const counts = tally.get(topOf(file));
      if (!counts) continue;
      const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
      const [layer, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
      if (n / total < 0.6 || layer === 'infra') continue;
      assigned.get(layer).push(file);
    }

    const bands = ORDER.filter(id => (assigned.get(id)?.length ?? 0) / files.size >= 0.15).map(id => ({
      id, label: LABELS[id], files: assigned.get(id).sort(byPath)
    }));
    if (bands.length < 2) return null;
    const byFile = {};
    for (const band of bands) for (const file of band.files) byFile[file] = band.id;
    return { bands, byFile };
  }

  const api = { detectLayers };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.Layers = api;
})();
