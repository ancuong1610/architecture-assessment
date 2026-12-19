'use strict';

// Deterministic documentation/test gaps. Runs in Node and in the webview.
(function () {
  const byText = (a, b) => a.localeCompare(b, 'en', { numeric: true }) || a.localeCompare(b, 'en');
  const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const uniqueFiles = values => [...new Set(values.map(normalizePath).filter(Boolean))].sort(byText);

  function entries(container) {
    if (container instanceof Map) return [...container.entries()];
    if (Array.isArray(container)) return container.map((value, index) => [String(index), value]);
    return container && typeof container === 'object' ? Object.entries(container) : [];
  }

  function documents(docs) {
    return entries(docs).map(([key, value]) => {
      if (typeof value === 'string') return { file: Array.isArray(docs) ? '<document>' : key, text: value };
      return { file: value?.file ?? value?.doc ?? value?.path ?? key, text: String(value?.text ?? value?.content ?? '') };
    }).filter(doc => doc.file && doc.text);
  }

  function details(raw, index) {
    const symbol = String(raw?.symbol ?? raw?.qualifiedName ?? raw?.symbolId ?? '');
    const title = String(raw?.title ?? raw?.name ?? symbol);
    return {
      key: String(raw?.key ?? raw?.id ?? raw?.symbolId ?? symbol), title, symbol,
      files: uniqueFiles(Array.isArray(raw?.files) ? raw.files : [raw?.file]),
      rank: Number.isFinite(raw?.rank) ? raw.rank : 0, index,
      tested: (raw?.usedInTests?.length ?? raw?.evidence?.tests?.length ?? 0) > 0
    };
  }

  function mentioned(text, value) {
    if (!value) return false;
    return new RegExp('(^|[^\\w$])' + escape(value) + '(?![\\w$])', 'i').test(text);
  }

  function documented(feature, docs) {
    const simple = feature.symbol.split('.').at(-1);
    return docs.some(doc => mentioned(doc.text, feature.title) || mentioned(doc.text, feature.symbol) ||
      feature.symbol.includes('.') && mentioned(doc.text, simple));
  }

  function testCalled(feature, tests) {
    if (feature.tested) return true;
    const simple = feature.symbol.split('.').at(-1);
    if (!simple) return false;
    const call = new RegExp('(?<![\\w$])' + escape(simple) + '\\s*\\(');
    return entries(tests).some(([, value]) => call.test(typeof value === 'string' ? value : value?.text ?? value?.content ?? ''));
  }

  function knownCode(features, analysis) {
    const files = new Set(features.flatMap(feature => feature.files));
    const symbols = new Set(features.flatMap(feature => [feature.symbol, feature.symbol.split('.').at(-1)]).filter(Boolean));
    for (const [file, entry] of entries(analysis?.files)) {
      files.add(normalizePath(file));
      for (const name of Object.keys(entry?.methods ?? {})) symbols.add(name);
    }
    for (const [key, value] of entries(analysis?.methods)) symbols.add(value?.qualifiedName ?? key);
    const packages = new Set();
    for (const [, entry] of entries(analysis?.files)) {
      const imports = entry?.imports;
      for (const list of Array.isArray(imports) ? [imports] : [imports?.external, imports?.external_stdlib]) {
        for (const name of Array.isArray(list) ? list : []) {
          const first = String(name?.name ?? name?.specifier ?? name).replace(/^[@.]+/, '').split(/[./]/)[0];
          if (first) packages.add(first);
        }
      }
    }
    return { files, symbols, packages };
  }

  const withoutImportLines = text => text.replace(/```[^\n]*\n([\s\S]*?)```/g,
    (_, body) => body.split('\n').filter(line => !/^\s*(?:import\s|from\s+\S+\s+import\s|(?:const|let|var)\s.*require\(|export\s.*from\s)/.test(line)).join('\n'));

  function missingReferences(doc, known) {
    const references = [];
    const text = withoutImportLines(doc.text);
    for (const match of text.matchAll(/`([^`\n]+)`/g)) {
      const value = match[1].trim();
      // "There is no `x`" or "do not add `x`" says the name should not exist.
      if (/\b(?:no|not|never|without|avoid|instead of)\b[^.`\n]{0,40}$/i.test(text.slice(Math.max(0, match.index - 60), match.index))) continue;
      if (/\.(?:txt|md|json|ya?ml|toml|cfg|ini|lock|csv|env|xml|html?)$/i.test(value)) continue;
      if (/^(?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*(?:\(\))?$/.test(value) ||
          /^[A-Za-z_$][\w$]*\(\)$/.test(value) || /^[A-Z][a-z0-9]+[A-Z][A-Za-z0-9_$]*$/.test(value) ||
          /^[a-z][a-z0-9$]*_[a-z0-9_$]+$/.test(value)) references.push(value);
    }
    for (const match of text.matchAll(/(?<![\w/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|java|kt))(?![\w/-])/g)) {
      references.push(match[1]);
    }
    return [...new Set(references)].filter(reference => {
      if (/\.(?:tsx?|jsx?|mjs|cjs|py|go|java|kt)$/i.test(reference)) {
        const file = normalizePath(reference);
        return ![...known.files].some(knownFile => knownFile === file || knownFile.endsWith('/' + file));
      }
      const symbol = reference.replace(/\(\)$/, '');
      if (symbol.includes('.') && known.packages.has(symbol.split('.')[0])) return false;
      return ![...known.symbols].some(knownSymbol => knownSymbol === symbol || knownSymbol.endsWith('.' + symbol) ||
        knownSymbol.split('.').at(-1) === symbol);
    }).sort(byText);
  }

  function inScope(feature, scope) {
    if (!scope) return true;
    if (typeof scope === 'object') {
      const keys = [scope.key, scope.file, scope.path, scope.id].filter(Boolean);
      return keys.some(key => inScope(feature, key)) || (Array.isArray(scope.files) && feature.files.some(file => scope.files.includes(file)));
    }
    const prefix = normalizePath(scope).replace(/\/$/, '') + '/';
    return [feature.key, feature.title, feature.symbol, ...feature.files].some(value => value === scope) ||
      feature.files.some(file => file.startsWith(prefix));
  }

  function buildInsights({ features = [], docs = [], tests = [], analysis, scope, sourceTexts, fileExists } = {}) {
    const LITERALS = new Set(['NaN', 'None', 'True', 'False', 'null', 'undefined', 'true', 'false', 'Infinity', 'nil', 'self', 'this']);
    const reported = new Set();
    // A name the code still uses (a parameter, attribute or constant) is not an over-promise, even when it is no symbol.
    const codeText = [...(sourceTexts instanceof Map ? sourceTexts : new Map(Object.entries(sourceTexts ?? {})))].map(([, text]) => String(text)).join('\n');
    const inCode = reference => {
      const last = String(reference).split(/[.:/#]/).filter(Boolean).at(-1);
      return !!last && !!codeText && new RegExp('(^|[^A-Za-z0-9_$])' + last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^A-Za-z0-9_$])').test(codeText);
    };
    const allFeatures = features.map(details).filter(feature => feature.key && feature.title);
    const allDocs = documents(docs);
    const known = knownCode(allFeatures, analysis);
    const result = [];

    for (const feature of allFeatures) {
      if (!inScope(feature, scope)) continue;
      const hasDocs = documented(feature, allDocs);
      const hasTests = testCalled(feature, tests);
      if (hasDocs && hasTests) continue;
      let kind, title, next, agentPrompt;
      const paths = feature.files.join(', ');
      if (hasDocs) {
        kind = 'documented-untested';
        title = 'Documented, not tested: ' + feature.title;
        next = 'Ask your agent to add a test for ' + feature.title + '.';
        agentPrompt = `Add a test for ${feature.title} (${feature.symbol}). It is documented, but no test file calls it. Relevant files: ${paths}.`;
      } else if (hasTests) {
        kind = 'tested-undocumented';
        title = 'Tested, not documented: ' + feature.title;
        next = 'Document ' + feature.title + '.';
        agentPrompt = `Document ${feature.title} (${feature.symbol}). A test file calls it, but no project document mentions it. Relevant files: ${paths}.`;
      } else {
        kind = 'neither';
        title = 'Neither documented nor tested: ' + feature.title;
        next = 'Document ' + feature.title + ' and ask your agent to add a test.';
        agentPrompt = `Document ${feature.title} (${feature.symbol}) and add a test. This public feature has no documentation or test call. Relevant files: ${paths}.`;
      }
      result.push({ kind, title, files: feature.files, next, agentPrompt, rank: feature.rank, index: feature.index });
    }

    for (const doc of allDocs) {
      for (const reference of missingReferences(doc, known)) {
        if (LITERALS.has(reference) || inCode(reference) || reported.has(reference)) continue;
        if (/[/\\]|\.[A-Za-z0-9]{1,5}$/.test(reference) && typeof fileExists === 'function' && fileExists(reference)) continue;
        reported.add(reference);
        if (scope && !inScope({ key: reference, title: reference, symbol: reference, files: [doc.file, reference] }, scope)) continue;
        result.push({ kind: 'docs-overpromise', title: 'Docs over-promise: ' + reference, files: [doc.file],
          next: `Update ${doc.file} or restore ${reference}.`,
          agentPrompt: `Update ${doc.file}. It names ${reference}, which no longer exists in the analysed code. Relevant files: ${doc.file}.`,
          rank: 0, index: result.length });
      }
    }

    const priority = { 'docs-overpromise': 4, 'documented-untested': 3, 'tested-undocumented': 2, neither: 1 };
    return result.sort((a, b) => priority[b.kind] - priority[a.kind] || b.rank - a.rank || a.index - b.index || byText(a.title, b.title))
      .slice(0, 20).map(({ kind, title, files, next, agentPrompt }) => ({ kind, title, files, next, agentPrompt }));
  }

  const api = { buildInsights };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.Insights = api;
})();
