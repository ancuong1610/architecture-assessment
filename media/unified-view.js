/* global cytoscape, ELK, UnifiedModel, StructuralModel, renderMarkdown */
'use strict';

(function () {
  // ELK placement and arrow routing are shared with the Git tab (media/map-layout.js).
  const { arrangeGraph, elkRoutes, routeStyle, routeEdges } = typeof require === 'function' ? require('./map-layout.js') : globalThis.mapLayout ?? {};
  const anatomyLib = () => globalThis.FileAnatomy ?? (typeof require === 'function' ? require('../src/file-anatomy.cjs') : undefined);
  const structuralLib = () => globalThis.StructuralModel ?? (typeof require === 'function' ? require('../src/structural-model.cjs') : undefined);
  const outside = 'box:@cb-outside';
  const kindOnly = new Set(['actor', 'external', 'store']);
  const stepStatusLabels = { 'module has no analysed code': 'module not in analysed code' };
  const stepStatusHelp = {
    'module call recorded': 'The analysis recorded a call between these two modules. It does not prove the named operation runs.',
    'module HTTP recorded': 'The analysis found an HTTP call from one module to a route handler in the other.',
    'module has no analysed code': 'One of the two modules has no analysed code, so this step cannot be checked.',
    'no call recorded': 'Both modules have code, but no call between them was recorded. It may still be wired through configuration or events.',
    'no HTTP call recorded': 'A frontend-to-backend step, but no matching HTTP call was found in the analysed code.'
  };
  const testMatchLabels = { import: 'matched by import', name: 'matched by file name', colocated: 'matched by folder',
    mirrored: 'matched by mirrored path' };
  const testMatchHelp = {
    import: 'The test file imports code from this box.',
    name: 'The test file name matches a source file name in this box, for example api.test.ts and api.ts.',
    colocated: 'The test file sits in the same folder as this box\'s source files.',
    mirrored: 'The test file path mirrors a source path in this box, for example test/api/user.test.js and src/api/user.js.'
  };
  const boxKinds = ['app', 'service', 'store', 'external', 'actor'];
  const flowKinds = { runs: 'uses', http: 'HTTP', db: 'DB', llm: 'LLM', queue: 'queue', storage: 'storage' };
  const titleFontSize = 13;
  const readableZoom = 11 / 14; // Keep the established viewport scale when a whole level cannot fit.
  const callSitePageSize = 50;
  const modes = [['same-level', 'Same level'], ['focused', 'Focused'], ['all', 'All']];
  const changeLabels = { added: 'Added', modified: 'Modified', deleted: 'Deleted', regrouped: 'Regrouped',
    unchanged: 'Unchanged', mixed: 'Mixed', 'runtime-unavailable': 'Runtime unavailable', 'content-unknown': 'Content unknown' };
  const runtimeLabels = { available: 'Runtime available', detected: 'Runtime available', unavailable: 'Runtime unavailable',
    'runtime-unavailable': 'Runtime unavailable', 'not-detected': 'Runtime not detected' };
  const rootCaption = 'Level 0 · Running system — boxes are apps, services, stores and external systems found in code and config; ' +
    'arrows are HTTP, database and LLM flows with code evidence.';
  const outsideCaption = 'Outside the running system · no recorded calls';
  const relationKinds = { call: 'calls', render: 'renders', reference: 'references' };
  const inferredRelation = edge => edge.siteCount || edge.sites?.length ?
    'Inferred relation' : 'Inferred relation (no call sites recorded)';
  const intentGroups = [['decision', 'Why'], ['requirement', 'Requires'], ['agent-rules', 'Rules'],
    ['plan/spec', 'Plans'], ['other', 'Described']];
  const statusIcons = { holds: '✓', 'Path exists': '↳', contradicted: '!', 'not built': '○', unchecked: '?', pending: '…' };
  const claimLabel = ({ status, reason, locationOnly }) =>
    status === 'holds' && (locationOnly || /\blocation[- ]only\b/i.test(reason ?? '')) ? 'Path exists' : status;

  function groupDocumentClaims(entries) {
    const groups = new Map(intentGroups.map(([kind, label]) => [kind, { label, entries: [] }]));
    for (const entry of entries) (groups.get(entry.docKind) ?? groups.get('other')).entries.push(entry);
    return [...groups.values()].filter(group => group.entries.length);
  }

  // The claims the code contradicts: the ones a "N contradicted" badge counts and its answer card lists.
  function contradictedEntries(entries) {
    return (entries ?? []).filter(entry =>
      !entry.unanchored && (entry.verdicts ?? [entry]).some(verdict => verdict.status === 'contradicted'));
  }

  function documentCounts(intent) {
    return Object.fromEntries(Object.entries(intent?.byBox ?? {}).map(([id, entries]) =>
      [id, { total: entries.length, contradicted: contradictedEntries(entries).length }]));
  }

  const contradictedLabel = (count, title) => `Show ${count} contradicted ${count === 1 ? 'claim' : 'claims'} of ${title}`;

  function documentBadges(counts) {
    if (!counts?.total) return [];
    const badges = [[`docs ${counts.total}`, 'unified-doc-count']];
    if (counts.contradicted) badges.push([`${counts.contradicted} contradicted`, 'unified-doc-count unified-doc-contradicted']);
    return badges;
  }

  const markShapes = { intent: 'I', code: 'C', proof: 'P' };
  const markWidth = 56;

  // Pre-attentive Intent / Code / Proof strip. Shape and fill carry the meaning, the label spells it out.
  function cardMarks(node) {
    const counts = node.documentCounts ?? {};
    const documented = Boolean(node.documented || node.moduleId || counts.total > 0);
    const intent = counts.contradicted > 0 ? 'contradicted' : documented ? 'documented' : 'none';
    const files = node.files?.length ?? 0;
    const code = node.outsideRunning ? 'outside' : files > 0 ? 'analysed' : 'none';
    const own = node.testFiles?.filter(test => test.primary).length ?? 0;
    const primary = Math.max(own, node.subtreeTests ?? 0);
    const proof = primary > 0 ? 'tested' : 'none';
    const label = [
      'Intent: ' + (intent === 'contradicted' ? `${counts.contradicted} document ${counts.contradicted === 1 ? 'claim' : 'claims'} contradicted` :
        intent === 'documented' ? 'documented' : 'no document'),
      'Code: ' + (code === 'outside' ? 'outside the running system' : code === 'analysed' ? `${files} ${files === 1 ? 'file' : 'files'}` :
        'no analysed files'),
      'Proof: ' + (primary ? `${primary} test ${primary === 1 ? 'file' : 'files'}${primary > own ? ' in its parts' : ''}` : 'no test file')
    ].join(' · ');
    return { marks: [['intent', intent], ['code', code], ['proof', proof]], label };
  }

  function markStrip(strip) {
    const element_ = element('span', 'unified-marks');
    element_.setAttribute('role', 'img');
    element_.setAttribute('aria-label', strip.label);
    element_.title = strip.label;
    for (const [kind, state] of strip.marks) {
      element_.append(element('span', `unified-mark unified-mark-${kind} is-${state}`));
    }
    return element_;
  }

  // Seven steps, two short sentences at most.
  const tour = [
    ['Levels', 'Level 0 is the running system: apps, services, stores and external systems. The caption above the map names what every level shows.'],
    ['Boxes are code', 'Only code is drawn as boxes. The marks read: circle Intent (documents), square Code, diamond Proof (tests).'],
    ['Arrows', 'Hover an arrow for its label. Select a box to number its arrows; References adds weaker links.'],
    ['Drill down', 'Click + or double-click a box to open it. Use ↗ to open it as root and the breadcrumb to go back.'],
    ['Inspector', 'The panel sums up a box as Intent, Code and Proof. Click an evidence line to open the source.'],
    ['Explain this', 'This asks Claude or Codex to summarise the facts at this level. Nothing is sent until you confirm or send it in your agent\'s chat, and gaps are listed.'],
    ['Compare with a branch', 'More ▾ › Compare with another branch… marks what changed against another branch. Swap sides or stop from the same menu.']
  ];
  const tourArrowStep = 2, tourDrillStep = 3;

  // The features rail shows this many by default, and offers a filter only when there are more than RAIL_SEARCH_OVER.
  const RAIL_TOP = 5, RAIL_SEARCH_OVER = 8;

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  // AI answers use a small safe Markdown subset (media/markdown.js). Plain text when that script is absent.
  function markdownInto(parent, text) {
    if (typeof renderMarkdown === 'function') parent.append(...renderMarkdown(String(text), element));
    else parent.append(element('p', '', String(text)));
  }

  function button(text, action, className = 'button') {
    const control = element('button', className, text);
    control.type = 'button';
    control.addEventListener('click', action);
    return control;
  }

  // Show the first few items and fold the rest into a details element so long lists do not bury the sections below.
  // renderItem(item, host) always gets a valid host: the parent itself, or a list or details inside the fold.
  function capped(parent, items, renderItem, limit = 5) {
    items.slice(0, limit).forEach(item => renderItem(item, parent));
    if (items.length <= limit) return;
    const inList = parent.tag === 'ul';
    const details = element('details', 'unified-panel-details');
    details.append(element('summary', '', `Show ${items.length - limit} more`));
    let host = details;
    if (inList) {
      host = element('ul', 'unified-doc-list');
      details.append(host);
      const item = element('li');
      item.append(details);
      parent.append(item);
    } else parent.append(details);
    items.slice(limit).forEach(item => renderItem(item, host));
  }

  // A folded group: the summary carries the title and the count, the content stays one click away.
  // A group with nothing in it is one quiet line, not a fold to open.
  function fold(parent, title, count) {
    if (count === 0) {
      const line = element('div', 'unified-panel-note unified-panel-empty', `${title} · 0`);
      parent.append(line);
      return line;
    }
    const details = element('details', 'unified-panel-details unified-panel-fold');
    const summary = element('summary', '', title);
    if (count !== undefined) summary.append(element('span', 'unified-fold-divider', ' · '),
      element('span', 'unified-count-badge', count));
    details.append(summary);
    parent.append(details);
    return details;
  }

  // Groups appear in order of strength: the first is open, every later one folds behind its title and count.
  function strongestFirst(openGroup) {
    let used = false;
    return (parent, title, count) => used ? fold(parent, title, count) : (used = true, openGroup(parent, title));
  }

  // Depth of a box in the hierarchy; a top-level box is level 1, and the boxes inside it are shown at that level.
  const countOf = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

  function boxLevel(nodes, id) {
    let depth = 0;
    for (let item = nodes.get(id); item; item = nodes.get(item.parent)) depth++;
    return depth;
  }

  function icon(text, label, action, className = 'unified-icon') {
    const control = button(text, action, className);
    control.setAttribute('aria-label', label);
    control.title = label;
    return control;
  }

  function countLabel(node) {
    const change = node.change && changeLabels[node.change.status];
    if (node.source === 'library' || node.source === 'runtime' && kindOnly.has(node.kind)) return change ?? '';
    const children = node.children.length;
    const files = node.files.length;
    return (change ? change + ' · ' : '') + (children ? `${children} component${children === 1 ? '' : 's'} · ` : '') +
      `${files} file${files === 1 ? '' : 's'}`;
  }

  function boxTitles(items, nodes) {
    const unique = new Map(items.map(node => [node.id, node]));
    const counts = new Map();
    for (const { title } of unique.values()) counts.set(title, (counts.get(title) ?? 0) + 1);
    const titles = new Map();
    const groups = new Map();
    for (const node of unique.values()) {
      const { id, title, parent } = node;
      const parentTitle = nodes.get(nodes.get(id)?.parent ?? parent)?.title;
      const label = counts.get(title) > 1 && parentTitle ? `${title} · ${parentTitle}` : title;
      titles.set(id, label);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(node);
    }
    const occupied = new Set(groups.keys());
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const suffixes = group.map(node => {
        const files = nodes.get(node.id)?.files ?? node.files ?? [];
        // The shared directory is the narrowest folder containing the component's files.
        const folder = files[0]?.split('/').slice(0, -1) ?? [];
        for (const file of files) {
          if (!folder.length) break;
          const parts = file.split('/').slice(0, -1);
          const mismatch = folder.findIndex((part, index) => part !== parts[index]);
          if (mismatch !== -1) folder.length = mismatch;
        }
        return folder.map((_, index) => folder.slice(index).join('/')).reverse();
      });
      const suffixCounts = new Map();
      for (const paths of suffixes) {
        for (const path of paths) suffixCounts.set(path, (suffixCounts.get(path) ?? 0) + 1);
      }
      group.forEach(({ id, title }, index) => {
        const suffix = suffixes[index].find(path => suffixCounts.get(path) === 1 && !occupied.has(`${title} · ${path}`));
        const label = `${title} · ${suffix ?? id}`;
        titles.set(id, label);
        occupied.add(label);
      });
    }
    return titles;
  }

  function titleLines(title, width, measure) {
    const words = title.trim().split(/\s+/u);
    const single = words.join(' ');
    if (words.length < 2 || measure(single) <= width) return [single];
    let best = Infinity;
    let lines;
    for (let i = 1; i < words.length; i++) {
      const pair = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
      const longest = Math.max(...pair.map(measure));
      if (longest >= best) continue;
      best = longest;
      lines = pair;
    }
    return lines;
  }

  function measureCard(node, measure) {
    // Match the title padding, chip padding/border, toolbar gap and card padding in unified.css.
    const controlSpace = node.canExpand ? 8 + (node.expanded ? 4 * 27 + 3 * 3 : 27) : 0;
    const horizontalSpace = 13 + 10 + controlSpace + 4; // Includes a small allowance for rounding.
    const kind = node.source === 'runtime' ? node.kind : '';
    const chipSpace = kind ? measure(kind.toUpperCase(), 'kind') + 10 + 6 : 0;
    const headingSpace = chipSpace + 4;
    const measureTitle = text => measure(text, 'title');
    const lines = titleLines(node.title, 420 - horizontalSpace - headingSpace, measureTitle);
    const counts = countLabel(node);
    const badges = documentBadges(node.documentCounts);
    if (node.moduleId) badges.unshift([node.moduleId, 'unified-doc-count unified-module-id']);
    const strip = cardMarks(node);
    const countText = [counts, ...badges.map(([label]) => label)].filter(Boolean).join(' · ');
    const countWidth = measure(countText, 'counts') + badges.length * 10 + markWidth;
    const contentWidth = Math.max(...lines.map(measureTitle)) + headingSpace;
    const width = Math.max(200, Math.ceil(horizontalSpace + Math.max(contentWidth, countWidth)));
    // An AI role label takes a second line under the title; it never replaces the code-derived title.
    const role = node.role ? `AI · ${node.role}` : '';
    const roleWidth = role ? measure(role, 'counts') + horizontalSpace : 0;
    const height = (node.expanded ? 54 : 64) + (lines.length - 1) * 18 + (role ? 16 : 0);
    return { kind, counts, badges, strip, lines, role, width: Math.max(width, Math.ceil(roleWidth)), height };
  }

  function measuredCardSize(card, bounds) {
    return { ...card, width: Math.max(200, Math.ceil(bounds.width)),
      height: Math.max(card.height, Math.ceil(bounds.height)) };
  }

  function areaCount(count) {
    return `${count} code ${count === 1 ? 'area' : 'areas'}`;
  }

  function edgeKind(edge) {
    if (edge.kind !== 'calls') return edge.kind;
    const sites = edge.sites ?? [];
    for (const [kind, label] of Object.entries(relationKinds)) {
      if (sites.some(site => site.kind === kind && site.revisionSide !== 'base')) return label;
    }
    for (const [kind, label] of Object.entries(relationKinds)) {
      if (sites.some(site => site.kind === kind)) return label;
    }
    if (Object.values(relationKinds).includes(edge.label)) return edge.label;
    return 'calls';
  }

  const isRuntimeEdge = edge => edge.kind !== 'calls' && edge.kind !== 'inferred';
  const kindName = kind => Object.hasOwn(flowKinds, kind) ? flowKinds[kind] : kind;
  const runtimeLabelKinds = new Set(['http', 'db', 'llm']);
  const edgeLimit = 12;

  function edgeCounts(edge) {
    if (edge.kind !== 'calls') return { [edge.kind]: isRuntimeEdge(edge) ? (edge.evidenceCount ?? 0) : (edge.siteCount ?? 0) };
    const counts = {};
    const fallback = edgeKind(edge);
    for (const row of edge.sites ?? []) {
      const kind = Object.hasOwn(relationKinds, row.kind) ? relationKinds[row.kind] : fallback;
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    if (!edge.sites?.length) counts[fallback] = edge.siteCount ?? 0;
    return counts;
  }

  // The box kinds and arrow kinds in a view with how many of each, in a fixed order, for the legend.
  function legendCounts(view) {
    const tally = (items, order) => {
      const counts = new Map();
      for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
      const rank = key => order.includes(key) ? order.indexOf(key) : order.length;
      return [...counts].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
        .map(([key, count]) => `${key.toUpperCase()} ${count}`).join(' · ');
    };
    const arrow = edge => isRuntimeEdge(edge) ? kindName(edge.kind) :
      ({ calls: 'call', renders: 'render', references: 'reference' }[edgeKind(edge)] ?? edgeKind(edge));
    return {
      boxes: tally(view.nodes.map(node => node.kind || 'other'), ['app', 'service', 'store', 'external', 'actor']),
      arrows: tally(view.edges.map(arrow), ['HTTP', 'DB', 'LLM', 'queue', 'storage', 'uses', 'call', 'render', 'reference', 'inferred'])
    };
  }

  function selectionDirection(from, to, selected, isWithin) {
    if (from === selected) return 'outgoing';
    if (to === selected) return 'incoming';
    if (isWithin(from, selected) !== isWithin(to, selected)) return isWithin(from, selected) ? 'outgoing' : 'incoming';
  }

  function mapGraph(unified, { expanded, selected, selectedIds = selected ? [selected] : [],
    mode = 'focused', references = false, layout = false }, project) {
    const pairId = (from, to) => JSON.stringify(['pair', ...[from, to].sort()]);
    if (layout) {
      const { nodes, edges } = project(unified, { expanded, mode: 'all', siteLimit: 0 });
      const pairs = new Map();
      for (const { from, to } of edges) {
        const id = pairId(from, to);
        if (!pairs.has(id) || from < to) pairs.set(id, { id, from, to });
      }
      // Give ELK a consistent sibling order without depending on analysis IDs or site counts.
      return { nodes: [...nodes].sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)),
        edges: [...pairs.values()].sort((a, b) => a.id.localeCompare(b.id)), hiddenEdges: [] };
    }
    const raw = project(unified, { expanded, selected, selectedIds, mode, separateInferred: true,
      includeSelectedReferences: selectedIds.length > 0, keepRuntime: true, separateChanges: true, siteLimit: Infinity });
    const nodes = new Map(raw.nodes.map(node => [node.id, node]));
    function isWithin(id, ancestor) {
      for (let node = nodes.get(id); node; node = nodes.get(node.parent)) if (node.id === ancestor) return true;
      return false;
    }

    const pairs = new Map();
    for (let edge of raw.edges) {
      if (edge.kind === 'calls' && mode !== 'all' && mode !== 'changes' && !references &&
          !selectedIds.some(id => isWithin(edge.from, id) || isWithin(edge.to, id))) {
        const sites = edge.sites.filter(row => row.kind !== 'reference');
        if (!sites.length && (edge.sites.length || edgeKind(edge) === 'references')) continue;
        if (sites.length !== edge.sites.length) {
          const labels = edge.labels.filter(label => label.toLowerCase() !== 'references');
          edge = { ...edge, label: labels.join(' / '), labels, sites, siteCount: sites.length };
        }
      }
      const endpoints = [edge.from, edge.to].sort();
      const id = pairId(...endpoints);
      if (!pairs.has(id)) pairs.set(id, { endpoints, relations: [] });
      pairs.get(id).relations.push(edge);
    }

    const depths = new Map();
    function depth(id) {
      if (!depths.has(id)) depths.set(id, nodes.get(id).parent ? depth(nodes.get(id).parent) + 1 : 0);
      return depths.get(id);
    }
    const edges = [...pairs].map(([id, { endpoints, relations }]) => {
      const priority = edge => isRuntimeEdge(edge) ? 0 :
        ({ calls: 1, renders: 2, inferred: 3, references: 4 })[edgeKind(edge)];
      const primary = [...relations].sort((a, b) => priority(a) - priority(b) ||
        (b.siteCount + b.evidenceCount) - (a.siteCount + a.evidenceCount))[0];
      const directions = endpoints.flatMap(from => {
        const entries = relations.filter(edge => edge.from === from);
        if (!entries.length) return [];
        const counts = {};
        for (const edge of entries) for (const [kind, count] of Object.entries(edgeCounts(edge))) {
          counts[kind] = (counts[kind] ?? 0) + count;
        }
        return [{ from, to: entries[0].to, counts, relations: entries }];
      });
      const [canonical] = directions;
      const callCount = directions.reduce((sum, direction) => sum + (direction.counts.calls ?? 0), 0);
      const support = directions.reduce((sum, direction) => sum + Object.values(direction.counts)
        .reduce((total, count) => total + count, 0), 0);
      const statuses = new Set(relations.map(edge => edge.change?.status).filter(Boolean));
      const change = statuses.size > 1 ? { status: 'mixed' } : primary.change;
      return { ...primary, id, from: canonical.from, to: canonical.to, number: undefined, directions,
        bidirectional: directions.length > 1, callCount, support, change,
        level: Math.max(...endpoints.map(depth)), runtime: relations.some(isRuntimeEdge) };
    });

    // Reserve room within each depth for runtime flows. A level may exceed the budget if it has more than 12 runtime pairs.
    const totals = new Map();
    for (const edge of edges) if (edge.runtime) totals.set(edge.level, (totals.get(edge.level) ?? 0) + 1);
    const hiddenEdges = [];
    const visible = [];
    const kindPriority = { calls: 0, renders: 1, inferred: 2, references: 3 };
    for (const edge of edges.sort((a, b) => b.callCount - a.callCount ||
      (kindPriority[edgeKind(a)] ?? 0) - (kindPriority[edgeKind(b)] ?? 0) || b.support - a.support ||
      a.id.localeCompare(b.id))) {
      if (edge.runtime) visible.push(edge);
      else if ((totals.get(edge.level) ?? 0) < edgeLimit) {
        visible.push(edge);
        totals.set(edge.level, (totals.get(edge.level) ?? 0) + 1);
      } else hiddenEdges.push(edge);
    }

    const numbered = visible.flatMap(edge => {
      if (!selected) return [];
      const sides = edge.directions.map(({ from, to }) => selectionDirection(from, to, selected, isWithin));
      const side = sides.includes('outgoing') ? 'outgoing' : sides.find(Boolean);
      if (!side) return [];
      const direction = edge.directions[sides.indexOf(side)];
      return [{ edge, side, other: nodes.get(side === 'outgoing' ? direction.to : direction.from) }];
    }).sort((a, b) => Number(b.side === 'outgoing') - Number(a.side === 'outgoing') ||
      a.other.title.localeCompare(b.other.title) || a.other.id.localeCompare(b.other.id));
    numbered.forEach(({ edge }, index) => { edge.number = index + 1; });
    const degrees = new Map();
    for (const edge of visible) for (const id of [edge.from, edge.to]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
    for (const edge of visible) edge.hub = Math.max(degrees.get(edge.from), degrees.get(edge.to)) > 5;
    return { nodes: raw.nodes, edges: visible, hiddenEdges };
  }

  function edgeLabels(edge, hovered) {
    const kind = edgeKind(edge);
    const displayKind = kindName(kind);
    const directions = edge.directions;
    if (directions && hovered && (directions.length > 1 || directions[0].relations.length > 1)) {
      const descriptions = directions.map(({ counts }) => Object.entries(counts)
        .map(([type, count]) => `${kindName(type)}${count ? ` ${count}` : ''}`).join(', '));
      return { short: '', full: directions.length === 2 ? `→ ${descriptions[0]} · ← ${descriptions[1]}` : descriptions[0] };
    }
    const short = kind === 'inferred' ? 'Inferred' : kind === 'calls' ? '' : displayKind;
    if (!hovered) return { short, full: '' };
    const relation = edge.kind === 'calls' || kind === 'inferred';
    const count = relation ? edge.siteCount ?? edge.sites?.length : edge.evidenceCount ?? edge.evidence?.length;
    const label = kind === 'inferred' ? inferredRelation(edge) : displayKind;
    const quantity = count === undefined ? undefined : `${count} ${count === 1 ? 'site' : 'sites'}`;
    const byKind = {};
    if (edge.kind === 'calls') for (const site of edge.sites ?? []) {
      if (relationKinds[site.kind]) byKind[site.kind] = (byKind[site.kind] ?? 0) + 1;
    }
    const breakdown = Object.entries(relationKinds).filter(([kind]) => byKind[kind])
      .map(([kind, label]) => `${byKind[kind]} ${byKind[kind] === 1 && kind !== 'reference' ? `${kind} site` :
        byKind[kind] === 1 ? kind : label}`);
    const detail = edge.label && edge.label.toLowerCase() !== label.toLowerCase() &&
      !edge.label.split(' / ').every(part => Object.values(relationKinds).includes(part)) ? edge.label : undefined;
    return {
      short,
      full: [label, quantity, breakdown.length > 1 ? breakdown.join(', ') : undefined, detail].filter(Boolean).join(' · ')
    };
  }

  // The hover label names both ends. The titles shrink first (an ellipsis) so the kind and the count always stay readable;
  // about 52 characters is the 320 px the label may take.
  function endpointLabel(edge, titles) {
    const full = edgeLabels(edge, true).full;
    const from = titles?.get(edge.from), to = titles?.get(edge.to);
    if (!from || !to) return full;
    const twoWay = edge.directions?.length === 2;
    const detail = twoWay ? edge.directions.map(({ counts }) => Object.entries(counts).filter(([, count]) => count)
      .map(([type, count]) => `${kindName(type)} ${count}`).join(', ') || 'no sites').join(' / ') : full;
    const arrow = twoWay ? ' ⇄ ' : ' → ';
    // Drop a trailing word that only repeats the kind ("DB · 1 site · database").
    const words = detail.split(' · ');
    const kind = words[0]?.toLowerCase();
    const repeat = { db: 'database', llm: 'llm', http: 'http' }[kind];
    const shown = words.filter((word, index) => !(index > 0 && word.toLowerCase() === repeat)).join(' · ');
    // Shorten titles only when the whole label is too long, the longer title first.
    const budget = 54 - shown.length - 3 - arrow.length;
    let [a, b] = [from, to];
    const shorten = title => title.slice(0, Math.max(6, title.length - 2)) + '…';
    while (a.length + b.length > budget && (a.length > 7 || b.length > 7)) {
      if (a.length >= b.length) a = shorten(a.replace(/…$/, '')); else b = shorten(b.replace(/…$/, ''));
    }
    return `${a}${arrow}${b} · ${shown}`;
  }

  function canvasLabel(edge, { emphasized = false, titles } = {}) {
    if (emphasized) return { number: edge.number, text: endpointLabel(edge, titles) };
    return {};
  }

  function labelFits(rect, boxes) {
    return !boxes.some(box => rect.x1 < box.x2 && rect.x2 > box.x1 && rect.y1 < box.y2 && rect.y2 > box.y1);
  }

  const bandHit = (point, half, band) => point.x - half.x < band.x2 && point.x + half.x > band.x1 &&
    point.y - half.y < band.y2 && point.y + half.y > band.y1;

  // The route's rendered polyline is walked outward from its middle until the badge clears every band
  // (a collapsed card, or the header and tool row of an expanded frame). It falls back to the middle.
  function badgePoint(points, bands, half = { x: 14, y: 11 }) {
    if (!points?.length) return;
    const lengths = [0];
    for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
    const total = lengths.at(-1);
    const at = distance => {
      if (!total) return points[0];
      const d = Math.min(total, Math.max(0, distance));
      let i = 1;
      while (i < points.length - 1 && lengths[i] < d) i++;
      const span = lengths[i] - lengths[i - 1] || 1;
      const t = (d - lengths[i - 1]) / span;
      return { x: points[i - 1].x + (points[i].x - points[i - 1].x) * t, y: points[i - 1].y + (points[i].y - points[i - 1].y) * t };
    };
    const middle = total / 2;
    for (let offset = 0; offset <= middle; offset += 4) {
      for (const distance of offset ? [middle - offset, middle + offset] : [middle]) {
        const point = at(distance);
        if (!bands.some(band => bandHit(point, half, band))) return point;
      }
    }
    return at(middle);
  }

  function renderedRoute(cy, line, routes) {
    const route = routes.get(line.id());
    if (!route) return;
    const points = route.from === line.source().id() ? route.points : [...route.points].reverse();
    const zoom = cy.zoom(), pan = cy.pan();
    return points.map(({ x, y }) => ({ x: x * zoom + pan.x, y: y * zoom + pan.y }));
  }

  function edgeWidth(edge) {
    const base = edgeKind(edge) === 'references' ? 1.4 : 2;
    return base + Math.min(1, Math.log1p(edge.callCount) * 0.25);
  }

  function agentFocusTarget(message, nodes, binding) {
    const { focus } = message;
    if (message.type !== 'agent-focus' || !focus || (focus.action && focus.action !== 'focus')) return;
    if ((Object.hasOwn(focus, 'analysisFingerprint') || Object.hasOwn(focus, 'modelFingerprint')) &&
        (!binding || typeof binding.analysisFingerprint !== 'string' ||
          (binding.modelFingerprint !== null && typeof binding.modelFingerprint !== 'string') ||
          focus.analysisFingerprint !== binding.analysisFingerprint || focus.modelFingerprint !== binding.modelFingerprint)) return;
    const id = focus.nodes?.[0];
    if (!nodes.has(id)) return;
    const ancestors = [];
    for (let node = nodes.get(nodes.get(id).parent); node; node = nodes.get(node.parent)) {
      ancestors.unshift(node.id);
    }
    return { id, ancestors };
  }

  // Every box the answer names that exists on this map, first one first, at most 12.
  function agentFocusNodes(focus, nodes) {
    return [...new Set((focus?.nodes ?? []).filter(id => typeof id === 'string' && nodes.has(id)))].slice(0, 12);
  }

  function evidencePayload(file, line, side = 'head', comparisonId) {
    return { file, line, side, ...(comparisonId !== undefined && { comparisonId }) };
  }

  // Structure map colours: what part a file plays, one colour each; folders are neutral.
  const ROLE_COLORS = { entry: '#2563eb', device: '#059669', transport: '#d97706', data: '#7c3aed', errors: '#e11d48', module: '#0f766e', test: '#64748b', external: '#64748b', folder: '#a39b87' };
  const ROLE_ORDER = ['entry', 'device', 'transport', 'data', 'errors', 'module', 'test', 'external', 'folder'];
  const ROLE_LINES = { entry: 'Entry point', device: 'Device binding', transport: 'Transport and adapters', module: '', data: 'Data types and records', errors: 'Exception types', test: 'Tests' };
  const FOCUS_BLUE = '#2563eb';
  // Meaning map: one colour per top-level box, so an arrow can be traced back to the box it leaves. The colour tells
  // boxes apart; it claims nothing about what a box is.
  const BOX_HUES = ['#7c3aed', '#0d9488', '#2563eb', '#d97706', '#be185d', '#4d7c0f'];
  const EDGE_NOTE = 'Which side calls or uses which, not the direction of data.';
  const FLOW_DASH = [10, 6];
  // Arrow width in model units so the drawn line is at least 1.5px at any zoom.
  const structuralRenderWidth = (base, zoom) => Math.max(base, 1.5 / Math.max(0.05, zoom || 1));
  // Inside a file: public classes first, then module functions, then private ones; exceptions and method-less
  // types fold into one small group.
  const ANATOMY_ROWS = 12;
  function anatomyLayout(anatomy) {
    const small = klass => !klass.methods.length || (klass.bases ?? []).some(base => /(?:Exception|Error)$/.test(String(base).split('.').at(-1)));
    const isPrivate = klass => klass.name.startsWith('_');
    const classes = anatomy?.classes ?? [];
    const rest = classes.filter(klass => !small(klass));
    return { pub: rest.filter(klass => !isPrivate(klass)), priv: rest.filter(isPrivate), small: classes.filter(small) };
  }
  const anatomyMethodName = (klass, method) => {
    const prefix = klass.name + '.';
    return method.name.startsWith(prefix) ? method.name.slice(prefix.length) : method.name;
  };
  const isPublicAnatomyMethod = (klass, method) => {
    const name = anatomyMethodName(klass, method);
    return !name.startsWith('_') || name === '__init__';
  };
  function anatomySymbols(anatomy) {
    const map = new Map();
    for (const klass of anatomy.classes ?? []) {
      map.set(klass.id ?? klass.name, { item: klass, label: klass.name, qualified: klass.name });
      for (const method of klass.methods ?? []) {
        map.set(method.id, { item: method, label: anatomyMethodName(klass, method) + '()', qualified: method.name });
      }
    }
    for (const fn of anatomy.functions ?? []) map.set(fn.id, { item: fn, label: fn.name + '()', qualified: fn.name });
    return map;
  }
  function anatomySummaryCounts(anatomy) {
    const layout = anatomyLayout(anatomy);
    const functions = anatomy.functions ?? [];
    const publicFunctions = functions.filter(item => !item.name.startsWith('_'));
    const publicMethods = layout.pub.reduce((sum, klass) =>
      sum + klass.methods.filter(method => isPublicAnatomyMethod(klass, method)).length, 0);
    let internals = 0;
    for (const klass of layout.pub) internals += klass.methods.filter(method => !isPublicAnatomyMethod(klass, method)).length;
    internals += functions.filter(item => item.name.startsWith('_')).length;
    for (const klass of [...layout.priv, ...layout.small]) internals += 1 + (klass.methods?.length ?? 0);
    return { layout, publicMethods, publicFunctions, publicCount: publicMethods + publicFunctions.length, internals,
      callers: anatomy.callers?.length ?? 0 };
  }
  function anatomyFactsText(anatomy, counts = anatomySummaryCounts(anatomy)) {
    const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
    return [
      plural(counts.layout.pub.length, 'main class', 'main classes'),
      plural(counts.publicCount, 'public method', 'public methods'),
      plural(counts.internals, 'internal helper', 'internal helpers'),
      `used by ${plural(counts.callers, 'file', 'files')}`
    ].join(' · ');
  }
  // Story mode of a call sequence: only calls that cross files; constructors of exception classes are skipped;
  // calls inside one file fold into an "N internal steps" note on that file's lifeline.
  function storyLevel(level, isExceptionCall = () => false, keep = new Set()) {
    const internal = new Map();
    const edges = [];
    for (const edge of level.edges) {
      if (isExceptionCall(edge)) continue;
      if (edge.from === edge.to) internal.set(edge.from, (internal.get(edge.from) ?? 0) + 1);
      else edges.push(edge);
    }
    const used = new Set(edges.flatMap(edge => [edge.from, edge.to]));
    const kept = level.nodes.filter((node, index) => index === 0 || used.has(node.id) || keep.has(node.id));
    const nodes = kept.map(node => internal.has(node.id) ? { ...node, internalSteps: internal.get(node.id) } : node);
    return { ...level, nodes, edges };
  }
  // Structure arrows are a flat 1.6 px; the label on the arrow carries the call count.
  const structuralEdgeWidth = () => 1.6;

  function hasIndependentRoots(graph) {
    const roots = new Map();
    const parents = new Map(graph.nodes.map(node => [node.id, node.parent]));
    if (graph.nodes.filter(node => !node.parent).length < 5) return false;
    function rootOf(id) {
      if (!roots.has(id)) roots.set(id, parents.get(id) ? rootOf(parents.get(id)) : id);
      return roots.get(id);
    }
    return graph.edges.every(edge => rootOf(edge.from) === rootOf(edge.to));
  }

  function graphStyle(view) {
    const swatch = view && element('span');
    if (swatch) {
      swatch.hidden = true;
      view.append(swatch);
    }
    const color = name => {
      if (!swatch) return undefined;
      const property = '--unified-' + name;
      swatch.style.color = `var(${property})`;
      return getComputedStyle(swatch).color ?? getComputedStyle(view).getPropertyValue(property).trim();
    };
    const styles = [
      { selector: 'node', style: { shape: 'round-rectangle', 'corner-radius': 6, 'background-color': color('card'),
        'border-width': 1, 'border-color': color('border'), width: 'data(width)', height: 'data(height)' } },
      { selector: 'node.unified-outside', style: { 'border-style': 'dotted', 'border-width': 2,
        'background-color': color('outside') } },
      { selector: 'node.unified-frame', style: { 'background-color': color('frame'), 'background-opacity': 0.22,
        'z-compound-depth': 'bottom', 'z-index': 'data(depth)' } },
      { selector: 'edge', style: { width: 'data(width)', 'curve-style': 'taxi', 'taxi-direction': 'vertical',
        'line-color': color('edge'), 'target-arrow-color': color('edge'), 'source-arrow-color': color('edge'),
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.9 } },
      ...Object.keys(flowKinds).map(kind => ({ selector: `edge.unified-kind-${kind}`, style: {
        'line-color': color('edge-' + kind), 'target-arrow-color': color('edge-' + kind), 'source-arrow-color': color('edge-' + kind) } })),
      { selector: 'edge.unified-bidirectional', style: { 'source-arrow-shape': 'triangle' } },
      { selector: 'edge.unified-hub', style: { opacity: 0.45 } },
      { selector: 'edge.unified-active', style: { width: 2.6, 'z-index': 1 } },
      { selector: 'edge.unified-accent-edge', style: { 'line-color': color('accent'), 'target-arrow-color': color('accent'), 'source-arrow-color': color('accent') } },
      { selector: 'node.unified-hued', style: { 'background-opacity': 0, 'border-opacity': 0 } },
      ...[...boxKinds, 'other'].map(kind => ({ selector: `edge.unified-from-${kind}`, style: {
        'line-color': color('kind-' + kind), 'target-arrow-color': color('kind-' + kind), 'source-arrow-color': color('kind-' + kind) } })),
      { selector: 'edge[hue]', style: { 'line-color': 'data(hue)', 'target-arrow-color': 'data(hue)', 'source-arrow-color': 'data(hue)' } },
      { selector: 'node.unified-dim', style: { 'background-opacity': 0.35, 'border-opacity': 0.42 } },
      { selector: 'edge.unified-dim', style: { opacity: 0.22 } },
      { selector: 'node.change-unchanged', style: { 'border-style': 'solid' } },
      { selector: 'node.change-added', style: { 'border-style': 'solid', 'border-color': color('added'), 'border-width': 2.5 } },
      { selector: 'node.change-modified', style: { 'border-style': 'dashed', 'border-color': color('modified'), 'border-width': 2.5 } },
      { selector: 'node.change-regrouped', style: { 'border-style': 'dashed', 'border-width': 2.5 } },
      { selector: 'node.change-deleted', style: { 'border-style': 'dotted', 'border-color': color('deleted'), 'border-width': 2.5,
        'background-opacity': 0.42 } },
      { selector: 'node.unified-frame', style: { 'border-style': 'dashed' } },
      ...['added', 'modified', 'deleted'].map(status => ({ selector: 'edge.change-' + status, style: {
        'line-style': { added: 'solid', modified: 'dashed', deleted: 'dotted' }[status],
        'line-color': color(status), 'target-arrow-color': color(status), 'source-arrow-color': color(status)
      } })),
      { selector: 'edge.unified-call', style: { 'line-style': 'solid' } },
      { selector: 'edge.unified-render', style: { 'line-style': 'dotted' } },
      { selector: 'edge.unified-reference', style: { 'line-style': 'dashed', 'line-dash-pattern': [5, 3] } },
      { selector: 'edge.unified-inferred', style: { 'line-style': 'dashed', 'line-dash-pattern': [1, 4, 7, 4] } },
      { selector: 'edge.unified-faint', style: { opacity: 0.27 } },
      { selector: 'edge.unified-hovered', style: { width: 3.2, 'z-index': 2 } },
      // Structure arrows: solid grey, blue and thicker on the focused box, 18% when dimmed; both ends when mutual.
      { selector: 'edge.unified-structural-edge', style: { width: 'data(width)', 'line-style': 'solid', opacity: 1,
        'line-color': '#8b8f96', 'target-arrow-color': '#8b8f96', 'source-arrow-color': '#8b8f96',
        'arrow-scale': 1.2, 'z-index-compare': 'manual', 'z-index': 5 } },
      { selector: 'edge.unified-structural-edge.unified-bidirectional', style: { 'source-arrow-shape': 'triangle' } },
      { selector: 'edge.unified-structural-edge.unified-active', style: { width: 'data(activeWidth)', opacity: 1, 'z-index': 6,
        'line-color': FOCUS_BLUE, 'target-arrow-color': FOCUS_BLUE, 'source-arrow-color': FOCUS_BLUE } },
      { selector: 'edge.unified-structural-edge.unified-hovered', style: { width: 'data(activeWidth)', opacity: 1, 'z-index': 7 } },
      { selector: 'edge.unified-structural-edge.unified-dim', style: { opacity: 0.18 } },
      { selector: 'edge.unified-flowing', style: { width: 4, opacity: 1, 'z-index': 8, 'line-style': 'dashed', 'line-dash-pattern': FLOW_DASH,
        'line-color': 'data(flow)', 'target-arrow-color': 'data(flow)', 'source-arrow-color': 'data(flow)' } }
    ];
    swatch?.remove();
    return styles;
  }

  // Health marks: bands from the score, copy for the level line, and the findings of a set of files grouped by check.
  const HEALTH_GROUPS = [['H1', 'Long functions'], ['H2', 'Package cycles'], ['H3', 'Possibly unused'], ['H4', 'Unused imports']];
  const healthBand = score => score >= 80 ? 'good' : score >= 50 ? 'warn' : 'bad';
  // A score is a number, or null for a box none of whose files could be analysed.
  const hasScore = entry => !!entry && (Number.isFinite(entry.score) || entry.score === null);
  const healthBox = (health, nodeId) => {
    const entry = health?.boxes?.[String(nodeId).replace(/^cb:/, '')];
    return hasScore(entry) ? entry : undefined;
  };
  // Files the report skipped, with the most common reasons: "68 files not analysed (Python interpreter not found)".
  function skippedPart(report) {
    const count = Array.isArray(report?.skipped) ? report.skipped.length : 0;
    if (!count) return '';
    const reasons = Object.entries(report.skippedReasons && typeof report.skippedReasons === 'object' ? report.skippedReasons : {})
      .filter(([, n]) => Number.isFinite(n) && n > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 2)
      .map(([reason]) => String(reason).replace(/^not analysed: /, ''));
    return `${count} ${count === 1 ? 'file' : 'files'} not analysed${reasons.length ? ` (${reasons.join(', ')})` : ''}`;
  }
  function healthLine(score, counts = {}, report) {
    const part = (n, one, many) => n > 0 ? `${n} ${n === 1 ? one : many}` : '';
    const parts = [part(counts?.long, 'function over 150 lines', 'functions over 150 lines'),
      part(counts?.cycles, 'import loop between packages', 'import loops between packages'),
      part(counts?.unused, 'function nothing seems to call', 'functions nothing seems to call'),
      part(counts?.imports, 'import never used', 'imports never used')]
      .filter(Boolean);
    const skipped = skippedPart(report);
    if (score === null) return ['Health not available', skipped || 'no file was analysed'].join(' · ');
    return [`Health ${score}/100 (${HEALTH_WORD[healthBand(score)]})`,
      ...(parts.length || skipped ? [...parts, skipped].filter(Boolean) : ['no risk signs found'])].join(' · ');
  }
  // What the badge number means: the risk signs behind it, then how to read it.
  function healthMeaning(score, counts = {}) {
    const part = (n, one, many) => n > 0 ? `${n} ${n === 1 ? one : many}` : '';
    const parts = [part(counts?.long, 'function over 150 lines', 'functions over 150 lines'),
      part(counts?.cycles, 'import loop between packages', 'import loops between packages'),
      part(counts?.unused, 'function nothing seems to call', 'functions nothing seems to call'),
      part(counts?.imports, 'import never used', 'imports never used')].filter(Boolean);
    return `Health ${score}/100 \u2014 ${parts.length ? parts.join(', ') : 'no risk signs found'}. Lower means harder to change safely.`;
  }
  const HEALTH_WORD = { good: 'good', warn: 'worth a look', bad: 'risky' };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, className, attrs = {}) {
    const el = document.createElementNS ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
    if (className) for (const cls of className.split(' ')) if (cls) el.classList.add(cls);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }
  function healthRing(score, size, { showNumber = true } = {}) {
    const band = Number.isFinite(score) ? healthBand(score) : 'none';
    const clamped = Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;
    const stroke = size <= 20 ? 3 : size <= 36 ? 4 : 5;
    const r = (size - stroke) / 2;
    const cx = size / 2;
    const cy = size / 2;
    const circ = +(2 * Math.PI * r).toFixed(2);
    const offset = +(circ * (1 - clamped / 100)).toFixed(2);
    const svg = svgEl('svg', `unified-health-ring unified-health-${band}`, {
      width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': 'true'
    });
    svg.append(
      svgEl('circle', 'unified-health-ring-track', { cx, cy, r, 'stroke-width': stroke }),
      svgEl('circle', 'unified-health-ring-arc', {
        cx, cy, r, 'stroke-width': stroke,
        'stroke-dasharray': circ,
        'stroke-dashoffset': Number.isFinite(score) ? offset : circ,
        transform: `rotate(-90 ${cx} ${cy})`
      })
    );
    if (showNumber) {
      const value = svgEl('text', 'unified-health-ring-value', {
        x: cx, y: cy, 'text-anchor': 'middle', 'dominant-baseline': 'central'
      });
      value.textContent = Number.isFinite(score) ? String(score) : '\u2013';
      svg.append(value);
    }
    return svg;
  }
  // What the score means, shown on hover wherever a score appears.
  const HEALTH_HELP = 'Health is a 0–100 score from the code itself: 100 means no risk signs were found. ' +
    'Long functions, import loops, unused code and unused imports lower it. ' +
    'Dots: green 80–100 good, amber 50–79 worth a look, red below 50 risky, grey not analysed.';

  const READINESS_MARK = { ok: '\u2713', thin: '~', missing: '\u2717' };
  const READINESS_SHORT = { code: 'Code', docs: 'Docs', tests: 'Tests' };
  const READINESS_BAND = { good: 'good', partial: 'warn', poor: 'bad' };

  function readinessEvidenceText(layer) {
    const ev = layer?.evidence ?? {};
    if (layer.id === 'code') {
      const pct = Math.round((ev.ratio ?? 0) * 100);
      return `${ev.documentedFiles ?? 0}/${ev.sourceFiles ?? 0} source files documented (${pct}%)`;
    }
    if (layer.id === 'docs') {
      const count = ev.intentDocs ?? 0;
      const parts = [`${count} intent ${count === 1 ? 'doc' : 'docs'}`];
      if (Array.isArray(ev.harness) && ev.harness.length) parts.push(`harness: ${ev.harness.join(', ')}`);
      parts.push(ev.note ? String(ev.note) : `${ev.commits ?? 0} ${ev.commits === 1 ? 'commit' : 'commits'}`);
      return parts.join(' \u00b7 ');
    }
    if (layer.id === 'tests') {
      const t = ev.testFiles ?? 0;
      const s = ev.sourceFiles ?? 0;
      return `${t} test ${t === 1 ? 'file' : 'files'} / ${s} source ${s === 1 ? 'file' : 'files'}`;
    }
    return '';
  }

  function paintGlanceBadge(badge, { levelHealth, delta, readiness, scope }) {
    const showHealth = Boolean(delta || hasScore(levelHealth));
    const showReadiness = Boolean(readiness && Array.isArray(readiness.layers) && readiness.layers.length);
    if (!showHealth && !showReadiness) {
      badge.hidden = true;
      badge.replaceChildren();
      badge.title = '';
      return;
    }
    badge.hidden = false;
    const items = [];
    const titleParts = [];
    if (showHealth) {
      const score = delta ? delta.head : levelHealth.score;
      items.push(healthRing(score, 16, { showNumber: false }));
      const text = delta ? `${delta.base}\u2192${delta.head}` : (Number.isFinite(score) ? String(score) : '\u2013');
      items.push(element('span', 'unified-glance-badge-score', text));
      if (scope && !delta) items.push(element('span', 'unified-glance-badge-scope', scope));
      titleParts.push(delta ? compareLine(delta) : (Number.isFinite(score) ? healthMeaning(score, levelHealth.counts) : 'Health not available'));
    }
    if (showReadiness) {
      const dots = element('span', 'unified-glance-badge-dots');
      const marks = [];
      for (const layer of readiness.layers) {
        const dot = element('span', `unified-readiness-dot unified-readiness-${layer.status}`);
        dot.setAttribute('aria-hidden', 'true');
        dots.append(dot);
        marks.push(`${READINESS_SHORT[layer.id] ?? layer.label} ${READINESS_MARK[layer.status] ?? '?'}`);
      }
      items.push(dots);
      titleParts.push(`Readiness: ${marks.join(' ')}`);
    }
    badge.replaceChildren(...items);
    badge.title = showHealth && !delta && Number.isFinite(levelHealth.score) && !showReadiness ? titleParts[0] :
      `${titleParts.join(' \u00b7 ')} \u2014 click for details`;
    badge.setAttribute('aria-label', badge.title);
  }

  function renderReadinessDetail(detail, layer, readingOrder) {
    if (!layer) {
      detail.hidden = true;
      detail.replaceChildren();
      return;
    }
    detail.hidden = false;
    const rows = [element('p', 'unified-readiness-evidence', readinessEvidenceText(layer))];
    if (layer.status !== 'ok' && layer.hint) rows.push(element('p', 'unified-readiness-hint', layer.hint));
    if (layer.id === 'docs' && Array.isArray(readingOrder) && readingOrder.length) {
      const preview = readingOrder.slice(0, 3).map(item => item.file).join(', ');
      const extra = readingOrder.length > 3 ? ` (+${readingOrder.length - 3} more)` : '';
      rows.push(element('p', 'unified-readiness-order', `Read first: ${preview}${extra}`));
    }
    detail.replaceChildren(...rows);
  }

  // The Insights card: at most 4 documentation and test gaps, each with its files, the next step and a copyable agent prompt.
  const MAX_INSIGHTS = 4;
  function insightsIn(insights, scopeFiles) {
    const list = Array.isArray(insights) ? insights.filter(item => item && typeof item.title === 'string' && Array.isArray(item.files)) : [];
    const scoped = scopeFiles ? list.filter(item => item.files.some(file => scopeFiles(file))) : list;
    return scoped.slice(0, MAX_INSIGHTS);
  }

  function copyToClipboard(text) {
    try {
      const clipboard = globalThis.window?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
      return typeof clipboard?.writeText === 'function' ? Promise.resolve(clipboard.writeText(text)) : Promise.reject(new Error('no clipboard'));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function renderInsightsCard(parent, items, openCode) {
    if (!items.length) return;
    const card = element('section', 'unified-panel-section unified-insights-card');
    card.append(element('h3', 'unified-panel-heading', 'Insights'));
    const list = element('ul', 'unified-insights');
    for (const item of items) {
      const line = element('li', 'unified-insight');
      line.append(element('strong', 'unified-insight-title', item.title));
      const files = element('span', 'unified-insight-files');
      for (const file of item.files.slice(0, 3)) {
        files.append(button(file, () => openCode(file, 1), 'unified-panel-link unified-insight-file'));
      }
      line.append(files);
      if (item.next) line.append(element('span', 'unified-insight-next', item.next));
      if (item.agentPrompt) {
        const copy = button('Copy for agent', () => {
          copyToClipboard(item.agentPrompt).then(() => { copy.textContent = 'Copied'; },
            () => { copy.textContent = 'Copy failed'; });
          setTimeout(() => { copy.textContent = 'Copy for agent'; }, 2000);
        }, 'button unified-insight-copy');
        line.append(copy);
      }
      list.append(line);
    }
    card.append(list);
    parent.append(card);
  }

  function renderGlanceCard(parent, { health, delta, readiness }) {
    const showHealth = Boolean(delta || hasScore(health));
    const showReadiness = Boolean(readiness && Array.isArray(readiness.layers) && readiness.layers.length);
    if (!showHealth && !showReadiness) return;
    const card = element('div', 'unified-glance-card');
    card.setAttribute('tabindex', '-1');
    const row = element('div', 'unified-glance-row');
    card.append(row);
    if (showHealth) {
      const slot = element('div', 'unified-glance-health');
      slot.title = delta ? `${compareLine(delta)}\n${HEALTH_HELP}` : HEALTH_HELP;
      slot.append(healthRing(delta ? delta.head : health.score, 56));
      slot.append(element('span', 'unified-glance-label', delta ? `${delta.base} \u2192 ${delta.head}` : 'Health'));
      row.append(slot);
    }
    if (showReadiness) {
      const slot = element('div', 'unified-glance-readiness');
      const head = element('div', 'unified-glance-readiness-head');
      head.append(element('span', 'unified-glance-label', 'Readiness'));
      const band = READINESS_BAND[readiness.outcome] ?? 'none';
      head.append(element('span', `unified-readiness-outcome unified-readiness-${band}`, String(readiness.outcome ?? '')));
      slot.append(head);
      const bar = element('div', 'unified-readiness-bar');
      const detail = element('div', 'unified-readiness-detail');
      detail.hidden = true;
      let openId = null;
      const buttons = [];
      for (const layer of readiness.layers) {
        const seg = element('button', `unified-readiness-segment unified-readiness-${layer.status}`);
        seg.type = 'button';
        seg.setAttribute('aria-expanded', 'false');
        seg.append(
          element('span', 'unified-readiness-bar-fill'),
          element('span', 'unified-readiness-seg-label', `${READINESS_SHORT[layer.id] ?? layer.label} ${READINESS_MARK[layer.status] ?? '?'}`)
        );
        seg.addEventListener('click', () => {
          openId = openId === layer.id ? null : layer.id;
          for (const [id, btn] of buttons) {
            const active = id === openId;
            btn.setAttribute('aria-expanded', String(active));
            btn.classList.toggle('is-active', active);
          }
          renderReadinessDetail(detail, openId ? layer : null, readiness.readingOrder);
        });
        buttons.push([layer.id, seg]);
        bar.append(seg);
      }
      slot.append(bar);
      row.append(slot);
      card.append(detail);
    }
    parent.append(card);
  }

  // Health of a Git comparison: both sides must have a report, otherwise there is nothing to compare.
  function compareScores(pair) {
    const base = pair?.base?.score, head = pair?.head?.score;
    return Number.isFinite(base) && Number.isFinite(head) ? { base, head } : undefined;
  }
  function compareLine({ base, head }) {
    const change = head - base;
    return `Health ${base} \u2192 ${head} (${change === 0 ? 'no change' : (change > 0 ? '+' : '\u2212') + Math.abs(change)})`;
  }
  // Findings on head that base does not have: same check and file, matched by symbol, else by line.
  function newFindings(pair, files) {
    const key = item => [item.check, item.file, item.symbol ? 's:' + item.symbol : 'l:' + item.line].join('\0');
    const known = new Set(Object.values(pair.base?.files ?? {}).flatMap(entry => entry?.findings ?? []).map(key));
    return files.flatMap(file => pair.head?.files?.[file]?.findings ?? []).filter(item => !known.has(key(item)));
  }

  // File and symbol levels: left-to-right columns by call depth, one row per node in step order.
  const FLOW_NODE = { width: 220, height: 58, columnGap: 170, rowGap: 30, pad: 20, loop: 30, label: 24 };
  const HEALTH_COUNT_KEYS = { H1: 'long', H2: 'cycles', H3: 'unused', H4: 'imports' };
  // Sequence layout (after Archify's sequence diagrams): parts of the level side by side on top, other boxes on the right,
  // a dashed lifeline under each, and one numbered call per row, top to bottom in call order. No crossing curves.
  const KEY_ARROWS = 12;
  const SEQ = { width: 190, height: 52, gap: 46, pad: 20, first: 44, row: 40, self: 28 };
  function sequenceLayout(level) {
    const { width: w, height: h, gap, pad, first, row, self } = SEQ;
    const order = [...level.nodes].sort((a, b) => (a.kind === 'stub') - (b.kind === 'stub') ||
      (a.step ?? Infinity) - (b.step ?? Infinity));
    const positions = new Map(order.map((node, index) => [node.id, { x: pad + index * (w + gap), y: pad }]));
    const center = id => positions.get(id).x + w / 2;
    const rank = new Map(order.map((node, index) => [node.id, index]));
    const calls = [...level.edges].sort((a, b) => rank.get(a.from) - rank.get(b.from) || rank.get(a.to) - rank.get(b.to));
    const top = pad + h + first;
    const edges = calls.map((edge, index) => {
      const y = top + index * row;
      const [sx, ex] = [center(edge.from), center(edge.to)];
      const label = `${index + 1} \u00b7 ${edge.label}`;
      if (edge.from === edge.to) {
        return { ...edge, label, name: edge.label, y, sx, path: `M ${sx} ${y - 8} h ${self} v 16 h ${-self + 4}`, labelAt: { x: sx + self + 6, y: y + 4 }, anchor: 'start' };
      }
      return { ...edge, label, name: edge.label, y, sx, path: `M ${sx} ${y} L ${ex + (ex > sx ? -4 : 4)} ${y}`, labelAt: { x: (sx + ex) / 2, y: y - 6 } };
    });
    const bottom = top + Math.max(1, calls.length) * row;
    const lifelines = order.map(node => ({ x: center(node.id), y1: pad + h, y2: bottom }));
    return { positions, edges, lifelines, width: pad * 2 + order.length * w + Math.max(0, order.length - 1) * gap + self + 140,
      height: bottom + pad, node: { width: w, height: h } };
  }
  function flowLayout(level) {
    const { width: w, height: h, columnGap, rowGap, pad, loop } = FLOW_NODE;
    const rows = new Map();
    const positions = new Map();
    for (const node of level.nodes) {
      const row = rows.get(node.depth) ?? 0;
      rows.set(node.depth, row + 1);
      positions.set(node.id, { x: pad + node.depth * (w + columnGap), y: pad + row * (h + rowGap) });
    }
    const columns = Math.max(1, ...[...rows.keys()].map(depth => depth + 1));
    const tallest = Math.max(1, ...rows.values());
    const edges = level.edges.map(edge => {
      const a = positions.get(edge.from), b = positions.get(edge.to);
      if (!edge.back && b.x > a.x) {
        const [sx, sy, ex, ey] = [a.x + w, a.y + h / 2, b.x, b.y + h / 2];
        const cx = (sx + ex) / 2;
        return { ...edge, path: `M ${sx} ${sy} C ${cx} ${sy}, ${cx} ${ey}, ${ex} ${ey}`, labelAt: { x: cx, y: (sy + ey) / 2 - 5 } };
      }
      // Back arrows (and calls within one column) loop under both nodes.
      const [sx, sy, ex, ey] = [a.x + w * 0.6, a.y + h, b.x + w * 0.4, b.y + h];
      const dip = Math.max(sy, ey) + loop;
      return { ...edge, path: `M ${sx} ${sy} C ${sx} ${dip}, ${ex} ${dip}, ${ex} ${ey}`, labelAt: { x: (sx + ex) / 2, y: dip - 4 } };
    });
    return { positions, edges, width: pad * 2 + columns * w + (columns - 1) * columnGap,
      height: pad * 2 + tallest * h + (tallest - 1) * rowGap + loop };
  }

  function createUnifiedView({ send, redraw, tourSeen = false, rememberTour = () => {}, onSelection = () => {},
    legendOpen, rememberLegend, healthOn = true, rememberHealth = () => {} }) {
    let health = null;
    let compareHealth = null;
    let readiness = null;
    // File and symbol levels below a leaf box: the engine's entry points, the analysis call graph, the open level and its pick.
    let flows = null, callGraph = null, flowData, flowAt, flowPick;
    // Structural perspective, Features rail, and Trace-from-anywhere state.
    let structural = null;
    let features = [];
    let hasFeaturesPayload = false;
    let featuresCollapsed = false;
    let featuresShowAll = false;
    let featuresQuery = '';
    let perspective = 'semantic';
    let perspectiveExplicit = false;
    const structuralExpanded = new Set();
    let structuralSelected;
    let traceAt, tracePick, traceHighlightSymbol, tracePickerOpen = false;
    let pendingShowFeature = null;
    // Inside a file: the open file, the picked row, the host's per-file bases and imports, symbol docs and the agent's caption.
    let insights = [], sequenceStory = true, sequenceStep = 0, sequenceTimer, sequenceKey, sequencePlaying = false, leadText = '', layers = null, anatomyAt, anatomyPick, anatomyHelpersOpen = false, anatomyExtras = {}, anatomyInput, anatomyInputFrom, agentNote, pendingAgentTarget;
    const anatomyDocs = new Map();
    const anatomyDocsRequested = new Set();
    // The scoped model with each box level cut to 12 boxes (the rest listed as "N more"); rebuilt when scope or selection changes.
    let drawnModel, drawnFrom, drawnKeep;
    let model, structureSource, scoped, status, compareStatus, activeEdge, hoveredEdge, hoveredNode, scope, elk, cy;
    let nodes = new Map();
    let intent, intentError, intentNote, comparisonId, comparisonKind, focusBinding, boxDocumentCounts = {}, contradiction;
    let docStructure, docStructureNote, docStructureRevision, overview;
    let imported, runtimeBuild, legendByDefault = false;
    let explainState;
    let stepTimer;
    let copyTimer;
    let answer;
    // Data journeys (the host's reply per map fingerprint), the one that is open, and the selection to restore on Back.
    const journeyReplies = new Map(), journeyAsked = new Set();
    let activeJourney, journeySaved;
    let viewKey, viewTimer, viewRestored = false;
    const explainResults = new Map();
    let graph = { nodes: [], edges: [] };
    let visibleTitles = new Map();
    let layoutGraph, layoutModel, layoutExpansion, packingRatio;
    const expanded = new Set();
    const picked = new Set();
    let mode = 'focused';
    let showReferences = false;
    let step = -1;
    let layoutKey, layoutPending, placedKey, frameRequest, focusBox, centreBox;
    let pendingFit = {}, lastToggled;
    let positions = new Map(), routes = new Map(), cardSizes = new Map(), labelPlaces = new Map();
    let measuringKey, measuringCards = new Map();
    let cardsDirty = true;
    const cards = new Map();
    const badges = new Map();

    const root = element('section', 'unified-view');
    root.setAttribute('aria-label', 'Unified architecture map');
    const toolbar = element('div', 'unified-toolbar');
    const crumbs = element('nav', 'unified-breadcrumb');
    crumbs.setAttribute('aria-label', 'Map scope');
    // Which engine produced the structure: Alpha's native one, or an imported or older CodeBoarding file.
    const structureSourceLabel = element('span', 'unified-structure-source');
    structureSourceLabel.id = 'structure-source';
    structureSourceLabel.hidden = true;
    const context = element('div', 'unified-context');
    const caption = element('p', 'unified-caption');
    const statusLine = element('p', 'unified-status-line');
    statusLine.setAttribute('role', 'status');
    statusLine.hidden = true;
    let statusTimer;
    // A transient hint; with an action it carries one button and stays long enough to be used.
    function flashStatus(text, action, duration) {
      statusLine.replaceChildren();
      statusLine.textContent = text;
      if (action) statusLine.append(' ', button(action.label, () => { statusLine.hidden = true; action.run(); }, 'button unified-status-action'));
      statusLine.hidden = false;
      clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { statusLine.hidden = true; }, duration ?? (action ? 10000 : 4000));
    }
    const edgeKey = element('ul', 'unified-edge-key');
    edgeKey.setAttribute('aria-label', 'Static relation styles');
    for (const [kind, label] of [['call', 'Calls'], ['render', 'Renders'], ['reference', 'References'], ['inferred', 'Inferred']]) {
      edgeKey.append(element('li', `unified-${kind}`, label));
    }
    const markKey = element('ul', 'unified-mark-key');
    markKey.setAttribute('aria-label', 'Intent, code and proof marks');
    for (const [kind, label, states] of [['intent', 'Intent', [['documented', 'documented'], ['contradicted', 'contradicted'], ['none', 'none']]],
      ['code', 'Code', [['analysed', 'analysed'], ['outside', 'outside the running system'], ['none', 'none']]],
      ['proof', 'Proof', [['tested', 'test file'], ['none', 'none']]]]) {
      const item = element('li', '', label);
      for (const [state, text] of states) {
        const mark = element('span', 'unified-mark-key-state');
        mark.append(element('span', `unified-mark unified-mark-${kind} is-${state}`), text);
        item.append(mark);
      }
      markKey.append(item);
    }
    const explainBar = element('div', 'unified-explain-bar');
    const legendBody = element('div', 'unified-legend-body');
    legendBody.id = 'unified-legend';
    const legendToggle = button('Legend', () => {
      legendOpen = !legendOpen;
      legendByDefault = false;
      applyLegend();
      try {
        if (rememberLegend) rememberLegend(legendOpen);
        else globalThis.localStorage?.setItem('unified-legend', JSON.stringify(legendOpen));
      } catch { /* A legend preference is optional. */ }
    }, 'button unified-legend-toggle');
    legendToggle.setAttribute('aria-controls', 'unified-legend');
    legendToggle.title = 'Show or hide the line styles, the Intent / Code / Proof marks and the comparison key';
    function applyLegend() {
      legendBody.hidden = !legendOpen;
      legendToggle.setAttribute('aria-expanded', String(!!legendOpen));
      legendToggle.classList.toggle('is-open', !!legendOpen);
      placeChangeKey();
    }
    // The legend floats bottom-left of the canvas: colour chips with counts, and the full key behind the toggle.
    const legendDock = element('div', 'unified-legend-dock');
    const legendChips = element('div', 'unified-legend-chips');
    const legendRowDock = element('div', 'unified-legend-row-dock');
    legendRowDock.append(legendToggle, legendChips);
    legendDock.append(legendBody, legendRowDock);
    function paintLegendChips(items) {
      legendChips.replaceChildren(...items.map(([label, count, color]) => {
        const chip = element('span', 'unified-legend-chip');
        const swatch = element('i', 'unified-legend-swatch');
        swatch.style.setProperty('border-color', color);
        chip.append(swatch, `${label} ${count}`);
        return chip;
      }));
      legendDock.hidden = false;
    }
    const captionRow = element('div', 'unified-caption-row');
    // The health ring sits in the top bar; its title says what the number means.
    const glanceBadge = element('button', 'unified-glance-badge');
    glanceBadge.type = 'button';
    glanceBadge.hidden = true;
    captionRow.append(caption);
    // Says when a busy level shows only its strongest arrows.
    const arrowNote = element('p', 'unified-arrow-note');
    arrowNote.hidden = true;
    // One sentence on what the app is for, from the cached project summary or the README; Meaning only.
    const leadLine = element('p', 'unified-lead');
    leadLine.hidden = true;
    context.append(leadLine, captionRow, arrowNote);
    const controls = element('div', 'unified-tools');
    const perspectiveGroup = element('div', 'unified-tool-group unified-perspective');
    perspectiveGroup.hidden = true;
    const setPerspective = next => {
      if (next !== 'semantic' && next !== 'structural') return;
      if (next === 'structural' && (!structural || model?.comparison)) return;
      const changed = perspective !== next || !!traceAt || !!flowAt || !!anatomyAt;
      perspective = next;
      perspectiveExplicit = true;
      traceAt = tracePick = undefined;
      anatomyAt = anatomyPick = agentNote = undefined;
      tracePickerOpen = false;
      tracePicker.hidden = true;
      if (flowAt) closeFlow();
      if (changed) {
        activeEdge = hoveredEdge = undefined;
        placedKey = layoutKey = undefined;
        cardsDirty = true;
        pendingFit = {};
        refresh();
        publishViewState(true);
      }
    };
    const perspectiveSwitch = element('button', 'unified-perspective-switch');
    perspectiveSwitch.type = 'button';
    perspectiveSwitch.setAttribute('role', 'switch');
    perspectiveSwitch.setAttribute('aria-checked', 'false');
    perspectiveSwitch.setAttribute('aria-label', 'Map perspective: Structure or Meaning');
    perspectiveSwitch.title = 'Switch between Structure (folders and files) and Meaning (grouped architecture boxes)';
    // A track with one icon per side and a glowing thumb that slides under the active one; the current mode is
    // named in words beside it.
    const switchIcon = (side, shapes) => {
      const icon = element('span', `unified-switch-icon unified-switch-${side}`);
      const svg = svgEl('svg', '', { viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor',
        'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      for (const [tag, attrs] of shapes) svg.append(svgEl(tag, '', attrs));
      icon.append(svg);
      return icon;
    };
    const box = (x, y, width, height) => ['rect', { x, y, width, height, rx: 1.2 }];
    // Structure: a folder tree. Meaning: grouped boxes.
    const switchLeft = switchIcon('left', [box(1.5, 1.5, 5, 4), ['path', { d: 'M4 5.5v7h3.5M4 9h3.5' }],
      box(8.5, 7, 6, 4), box(8.5, 11, 6, 3.5)]);
    const switchRight = switchIcon('right', [box(1.5, 2, 5.5, 5), box(9, 2, 5.5, 5), box(5.2, 9.5, 5.6, 5),
      ['path', { d: 'M4.3 7v1.3h7.4V7M8 8.3v1.2' }]]);
    const switchTrack = element('span', 'unified-switch-track');
    switchTrack.setAttribute('aria-hidden', 'true');
    switchTrack.append(element('span', 'unified-switch-thumb'), switchLeft, switchRight);
    const switchMode = element('span', 'unified-switch-mode', 'Structure');
    perspectiveSwitch.append(switchMode, switchTrack);
    perspectiveSwitch.addEventListener('click', () => setPerspective(perspective === 'semantic' ? 'structural' : 'semantic'));
    perspectiveSwitch.addEventListener('keydown', event => {
      if (event.key === 'ArrowLeft') { event.preventDefault?.(); setPerspective('structural'); }
      else if (event.key === 'ArrowRight') { event.preventDefault?.(); setPerspective('semantic'); }
    });
    perspectiveGroup.append(perspectiveSwitch);

    const tracePicker = element('div', 'unified-trace-picker');
    tracePicker.hidden = true;
    tracePicker.setAttribute('role', 'dialog');
    tracePicker.setAttribute('aria-label', 'Trace calls from symbol');
    // The search field lives in the canvas dock; the picker opens above it while typing.
    const traceSearch = element('input', 'unified-trace-search');
    traceSearch.type = 'search';
    traceSearch.placeholder = 'Find a function to trace…';
    traceSearch.setAttribute('aria-label', 'Find a function to trace');
    traceSearch.title = 'Type a function, method or class name to trace the calls it starts';
    const traceList = element('ul', 'unified-trace-list');
    const traceEmpty = element('p', 'unified-panel-note');
    traceEmpty.hidden = true;
    tracePicker.append(traceList, traceEmpty);

    function renderTracePicker() {
      const lib = structuralLib();
      const all = lib && callGraph ? lib.traceCandidates(callGraph, flows) : [];
      const query = String(traceSearch.value ?? '').trim().toLowerCase();
      const filtered = query ? all.filter(item =>
        item.qualifiedName.toLowerCase().includes(query) || item.file.toLowerCase().includes(query)
      ) : all;
      traceList.replaceChildren();
      const limit = 60;
      for (const item of filtered.slice(0, limit)) {
        const li = element('li');
        const row = button('', () => {
          tracePickerOpen = false;
          tracePicker.hidden = true;
          traceSearch.value = '';
          flowAt = flowPick = undefined;
          traceAt = { symbolId: item.id, name: item.qualifiedName, file: item.file, line: item.line };
          tracePick = undefined;
          refresh();
        }, 'unified-trace-item');
        const head = element('span', 'unified-trace-name', item.qualifiedName);
        row.append(head);
        if (item.isEntry) row.append(element('span', 'unified-trace-badge', 'entry'));
        row.append(element('span', 'unified-trace-where', `${item.file}:${item.line}`));
        li.append(row);
        traceList.append(li);
      }
      if (!filtered.length) {
        traceEmpty.hidden = false;
        traceEmpty.textContent = all.length ? 'No matching symbols.' : 'No symbols recorded for tracing.';
      } else if (filtered.length > limit) {
        traceEmpty.hidden = false;
        traceEmpty.textContent = `Showing ${limit} of ${filtered.length} matching symbols. Type to narrow.`;
      } else {
        traceEmpty.hidden = true;
      }
    }
    const openTracePicker = () => {
      if (traceSearch.disabled) return;
      tracePickerOpen = true;
      tracePicker.hidden = false;
      renderTracePicker();
    };
    traceSearch.addEventListener('input', openTracePicker);
    traceSearch.addEventListener('focus', openTracePicker);
    traceSearch.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        tracePickerOpen = false;
        tracePicker.hidden = true;
      }
    });

    // More ▾ holds every rarely used action as a full sentence, so the top bar stays quiet.
    const moreMenu = element('details', 'unified-more-menu');
    const moreSummary = element('summary', 'button unified-more-summary', 'More ▾');
    moreSummary.title = 'Compare branches, add the running system, choose which arrows to show';
    const moreList = element('div', 'unified-more-list');
    const closeMore = () => { moreMenu.open = false; };
    const moreItem = (text, action, title) => {
      const item = button(text, () => { closeMore(); action(); }, 'unified-more-item');
      if (title) item.title = title;
      return item;
    };
    const arrowsAll = moreItem('Arrows: show all', () => { mode = 'all'; refresh(); },
      'Draw every arrow at this level, including weaker links');
    const arrowsFocused = moreItem('Arrows: show focused', () => { mode = 'focused'; refresh(); },
      'Draw the key arrows; select a box to see its own');
    const arrowsChanges = moreItem('Arrows: show changes only', () => { mode = 'changes'; refresh(); },
      'Draw only the relations that changed between the two sides');
    // The Arrows mode keeps its old name and states; the two items above are its controls.
    const menu = {
      get value() { return mode; },
      set value(next) {
        arrowsAll.setAttribute('aria-pressed', String(next === 'all'));
        arrowsFocused.setAttribute('aria-pressed', String(next === 'focused' || next === 'same-level'));
        arrowsChanges.setAttribute('aria-pressed', String(next === 'changes'));
      },
      set disabled(value) { arrowsAll.disabled = arrowsFocused.disabled = arrowsChanges.disabled = value; }
    };
    const modeLabel = { set hidden(value) { arrowsAll.hidden = arrowsFocused.hidden = value; } };
    menu.value = mode;
    const compare = moreItem('Compare with another branch…', () => send('unified-compare'));
    const swap = moreItem('Swap sides', () => send('unified-swap'));
    const stop = moreItem('Stop comparing', () => send('unified-stop'));
    const legend = element('div', 'unified-compare-legend');
    legend.setAttribute('aria-label', 'Architecture comparison');
    const changeKey = element('ul', 'unified-compare-key');
    for (const [status, label] of Object.entries(changeLabels)) {
      changeKey.append(element('li', 'change-' + status, status === 'regrouped' ?
        'Regrouped: same code, different grouping' : label));
    }
    const runtimeLegend = element('div');
    runtimeLegend.setAttribute('role', 'group');
    runtimeLegend.setAttribute('aria-label', 'Running-system layer');
    const compareNotice = element('p', 'unified-compare-notice');
    const references = moreItem('References', () => { showReferences = !showReferences; refresh(); });
    references.className = 'button unified-more-item unified-references';
    const referenceCount = element('span', 'unified-count-badge');
    referenceCount.setAttribute('aria-hidden', 'true');
    references.append(referenceCount);
    references.setAttribute('aria-label', 'References');
    const healthToggle = moreItem('Hide health dots', () => {
      healthOn = !healthOn;
      rememberHealth(healthOn);
      cardsDirty = true;
      refresh();
    }, 'Show or hide health dots and the health summary for this level');
    healthToggle.hidden = true;
    let healthAttached = false;
    const paintHealthToggle = () => {
      healthToggle.hidden = !health;
      if (healthAttached !== !!health) paintMore();
      healthToggle.textContent = healthOn ? 'Hide health dots' : 'Show health dots';
      healthToggle.setAttribute('aria-pressed', String(!!healthOn));
    };
    const runtimeAction = moreItem('Add the running system view (apps, services, databases)', () => runtimeBuildAction?.());
    let runtimeBuildAction;
    // Which items the menu holds depends on the state: swap and stop only while comparing, the running system only when it can be built.
    function paintMore() {
      healthAttached = !!health;
      moreList.replaceChildren(compare, ...(model?.comparison ? [swap, stop] : []), ...(runtimeBuildAction ? [runtimeAction] : []),
        arrowsAll, arrowsFocused, ...(model?.comparison ? [arrowsChanges] : []), ...(healthAttached ? [healthToggle] : []), references);
    }
    moreMenu.append(moreSummary, moreList);
    paintMore();
    // The canvas dock: find a function to trace, then Fit, zoom and the tour.
    const canvasDock = element('div', 'unified-dock');
    const zoomButtons = element('div', 'unified-zoom-buttons');
    const zoomPercent = element('span', 'unified-zoom-percent', '100%');
    zoomPercent.title = 'Current zoom';
    const updateZoomPercent = () => { zoomPercent.textContent = `${Math.round((cy ? cy.zoom() : 1) * 100)}%`; };
    zoomButtons.append(icon('Fit', 'Fit', () => fit(undefined, { whole: true }), 'unified-dock-button'),
      icon('−', 'Zoom out', () => zoom(1 / 1.25), 'unified-dock-button'), zoomPercent,
      icon('+', 'Zoom in', () => zoom(1.25), 'unified-dock-button'));
    const tourButton = icon('?', 'Take a tour', startTour, 'unified-dock-button');
    tourButton.title = 'How to read this map';
    canvasDock.append(traceSearch, element('span', 'unified-dock-sep'), zoomButtons, element('span', 'unified-dock-sep'), tourButton);
    controls.append(perspectiveGroup, glanceBadge, explainBar, moreMenu);
    toolbar.append(crumbs, structureSourceLabel, controls);
    const workspace = element('div', 'unified-workspace');
    const featuresRail = element('nav', 'unified-features-rail');
    featuresRail.setAttribute('aria-label', 'What this code does');
    featuresRail.hidden = true;
    const featuresHead = element('div', 'unified-features-head');
    const featuresTitle = element('h2', 'unified-features-heading', 'What this code does');
    const featuresToggle = icon('«', 'Collapse features rail', () => {
      featuresCollapsed = !featuresCollapsed;
      updateFeaturesRailState();
    }, 'unified-icon unified-features-toggle');
    featuresToggle.setAttribute('aria-expanded', 'true');
    featuresHead.append(featuresTitle, featuresToggle);
    const featuresBody = element('div', 'unified-features-body');
    const featuresSearch = element('input', 'unified-features-search');
    featuresSearch.type = 'search';
    featuresSearch.placeholder = 'Filter features…';
    featuresSearch.setAttribute('aria-label', 'Filter features');
    const featuresList = element('ul', 'unified-features-list');
    const featuresMore = button('', () => {
      featuresShowAll = !featuresShowAll;
      renderFeaturesRail();
    }, 'button unified-features-more');
    featuresMore.hidden = true;
    const featuresEmpty = element('div', 'unified-features-empty');
    featuresEmpty.hidden = true;
    const featuresEmptyNote = element('p', 'unified-panel-note', 'No features found automatically.');
    const featuresTraceBtn = button('Trace from a function…', () => {
      tracePickerOpen = true;
      tracePicker.hidden = false;
      traceSearch.value = '';
      renderTracePicker();
      traceSearch.focus?.();
    }, 'button unified-features-trace-btn');
    featuresEmpty.append(featuresEmptyNote, featuresTraceBtn);
    featuresBody.append(featuresSearch, featuresList, featuresMore, featuresEmpty);
    featuresRail.append(featuresHead, featuresBody);
    featuresSearch.addEventListener('input', () => {
      featuresQuery = featuresSearch.value;
      renderFeaturesRail();
    });

    function updateFeaturesRailState() {
      const visible = Boolean(!model?.comparison && perspective !== 'structural' && (hasFeaturesPayload || features.length > 0));
      featuresRail.hidden = !visible;
      featuresRail.classList.toggle('is-collapsed', featuresCollapsed);
      workspace.classList.toggle('has-features-rail', visible);
      workspace.classList.toggle('is-rail-collapsed', visible && featuresCollapsed);
      featuresToggle.textContent = featuresCollapsed ? '»' : '«';
      featuresToggle.title = featuresCollapsed ? 'Expand features rail' : 'Collapse features rail';
      featuresToggle.setAttribute('aria-label', featuresToggle.title);
      featuresToggle.setAttribute('aria-expanded', String(!featuresCollapsed));
      featuresBody.hidden = featuresCollapsed;
    }

    function openFeature(feature, { highlightFile, highlightSymbol } = {}) {
      if (!feature) return;
      traceAt = {
        symbolId: feature.symbolId,
        name: feature.qualifiedName,
        title: feature.name,
        file: feature.file,
        line: feature.line || 1,
        featureId: feature.id
      };
      tracePick = highlightFile ? `file:${highlightFile}` : undefined;
      traceHighlightSymbol = highlightSymbol;
      tracePickerOpen = false;
      tracePicker.hidden = true;
      if (flowAt) closeFlow();
      renderFeaturesRail();
      refresh();
    }

    // The agent's show_feature / show_file request: switch lens, open the target, and keep its note as a caption.
    function focusAgentTarget(target, note) {
      if (!model || model.comparison) {
        pendingAgentTarget = { target, note };
        return false;
      }
      agentNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined;
      if (target?.kind === 'feature') {
        const wanted = String(target.key ?? '');
        const feature = features.find(item => item.id === wanted || item.symbolId === wanted || 'feature:' + item.symbolId === wanted);
        if (!feature) { agentNote = undefined; return false; }
        perspective = 'semantic';
        perspectiveExplicit = true;
        anatomyAt = anatomyPick = undefined;
        openFeature(feature);
        return true;
      }
      if (target?.kind === 'file' && structural && anatomyLib()) {
        perspective = 'structural';
        perspectiveExplicit = true;
        openAnatomy(String(target.file).replace(/\\/g, '/').replace(/^\.\//, ''));
        return true;
      }
      agentNote = undefined;
      return false;
    }

    function stopSequence() {
      clearTimeout(sequenceTimer);
      sequenceTimer = undefined;
      sequencePlaying = false;
    }

    function closeTrace() {
      agentNote = undefined;
      traceAt = tracePick = traceHighlightSymbol = undefined;
      stopSequence();
      pendingFit = {};
      placedKey = layoutKey = undefined;
      renderFeaturesRail();
      refresh();
    }

    function resolveCallGraphSymbol(relFile, line) {
      if (!callGraph?.methods?.length || !relFile) return null;
      const norm = String(relFile).replace(/\\/g, '/').replace(/^\.\//, '');
      const lineNum = Number(line) || 1;
      const candidates = [];
      for (const [id, qualifiedName, file, start, end, type] of callGraph.methods) {
        if (file !== norm || type === 'MODULE') continue;
        if (start <= lineNum && lineNum <= Math.max(end, start)) {
          candidates.push({ id, qualifiedName, file, line: start, endLine: end, type });
        }
      }
      if (!candidates.length) return null;
      const kindRank = t => (t === 'METHOD' || t === 'FUNCTION') ? 0 : 1;
      candidates.sort((a, b) => kindRank(a.type) - kindRank(b.type) || (a.endLine - a.line) - (b.endLine - b.line) || a.line - b.line);
      return candidates[0];
    }

    function showFeatureAt({ file, line, symbolId } = {}) {
      if (!file && !symbolId) return;
      if (!model) {
        pendingShowFeature = { file, line, symbolId };
        return;
      }
      const normFile = file ? String(file).replace(/\\/g, '/').replace(/^\.\//, '') : undefined;
      let sym = null;
      if (symbolId && callGraph?.methods?.length) {
        const row = callGraph.methods.find(m => m[0] === symbolId);
        if (row) sym = { id: row[0], qualifiedName: row[1], file: row[2], line: row[3], endLine: row[4], type: row[5] };
      }
      if (!sym && normFile) sym = resolveCallGraphSymbol(normFile, line);
      const matching = sym ?
        features.filter(f => f.symbolId === sym.id || (Array.isArray(f.symbols) && f.symbols.includes(sym.id))) :
        (normFile ? features.filter(f => f.file === normFile || (Array.isArray(f.files) && f.files.includes(normFile))) : []);
      if (matching.length) {
        openFeature(matching[0], { highlightFile: sym?.file ?? normFile, highlightSymbol: sym?.qualifiedName });
        return;
      }
      if (sym) {
        traceAt = { symbolId: sym.id, name: sym.qualifiedName, file: sym.file, line: sym.line || 1 };
        tracePick = `file:${sym.file}`;
        traceHighlightSymbol = sym.qualifiedName;
        tracePickerOpen = false;
        tracePicker.hidden = true;
        if (flowAt) closeFlow();
        renderFeaturesRail();
        refresh();
      }
    }

    function renderFeaturesRail() {
      updateFeaturesRailState();
      if (featuresRail.hidden) return;
      featuresList.replaceChildren();
      if (!features.length) {
        featuresSearch.hidden = true;
        featuresMore.hidden = true;
        featuresEmpty.hidden = false;
        featuresTraceBtn.hidden = !(callGraph?.methods?.length);
        return;
      }
      featuresSearch.hidden = features.length <= RAIL_SEARCH_OVER;
      featuresEmpty.hidden = true;
      const q = featuresSearch.hidden ? '' : featuresQuery.trim().toLowerCase();
      const filtered = q ? features.filter(f =>
        (f.name || '').toLowerCase().includes(q) ||
        (f.description || '').toLowerCase().includes(q) ||
        (f.qualifiedName || '').toLowerCase().includes(q) ||
        (f.file || '').toLowerCase().includes(q)
      ) : features;
      if (!filtered.length) {
        const li = element('li', 'unified-panel-note', 'No features match your filter.');
        featuresList.append(li);
        featuresMore.hidden = true;
        return;
      }
      const limit = (q || featuresShowAll) ? filtered.length : RAIL_TOP;
      for (const f of filtered.slice(0, limit)) {
        const li = element('li', 'unified-feature-item');
        const active = Boolean(traceAt && (traceAt.featureId === f.id || traceAt.symbolId === f.symbolId));
        const row = button('', () => openFeature(f), `unified-feature-row${active ? ' is-active' : ''}`);
        row.dataset.featureId = f.id;
        if (active) row.setAttribute('aria-current', 'true');
        row.title = `${f.qualifiedName} (${f.file}:${f.line})`;
        row.append(element('span', 'unified-feature-name', f.name));
        if (f.description) row.append(element('span', 'unified-feature-desc', f.description));
        const evidence = element('span', 'unified-feature-evidence', f.usedInExamples?.length ? 'used in example' : f.usedInTests?.length ? 'tested' : '—');
        evidence.title = `Touches ${f.filesTouched} ${f.filesTouched === 1 ? 'file' : 'files'}`;
        row.append(evidence);
        li.append(row);
        featuresList.append(li);
      }
      if (!q && filtered.length > RAIL_TOP) {
        featuresMore.hidden = false;
        featuresMore.textContent = featuresShowAll ? `Show top ${RAIL_TOP}` : `Show all (${filtered.length})`;
      } else {
        featuresMore.hidden = true;
      }
    }

    const board = element('div', 'unified-board');
    const viewport = element('div', 'unified-viewport');
    const canvas = element('div', 'unified-canvas');
    const overlay = element('div', 'unified-overlay');
    const measuringArea = element('div', 'unified-measuring');
    measuringArea.setAttribute('aria-hidden', 'true');
    const state = element('p', 'unified-state');
    state.setAttribute('role', 'status');
    const panel = element('aside', 'unified-panel');
    panel.setAttribute('aria-label', 'Info panel');
    glanceBadge.addEventListener('click', () => {
      panel.hidden = false;
      panel.classList.remove('is-collapsed');
      const target = panel.querySelector('.unified-glance-card') ?? panel;
      target.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
      target.focus?.();
    });
    const help = element('div', 'unified-help');
    help.hidden = true;
    help.append(element('h3', '', 'Map controls'));
    const shortcuts = element('dl');
    for (const [action, keys] of [['Select a box', 'Click or Enter'], ['Add to selection', 'Ctrl or Cmd + click'],
      ['Expand a box', 'Double-click or click +'], ['Pan', 'Drag canvas'], ['Zoom', 'Scroll or toolbar'],
      ['Clear selection', 'Escape or click canvas'], ['Show controls', 'Hold H']]) {
      shortcuts.append(element('dt', '', action), element('dd', '', keys));
    }
    help.append(shortcuts);
    const guide = element('section', 'unified-tour');
    guide.hidden = true;
    guide.setAttribute('aria-label', 'Map tour');
    const tourCopy = element('p');
    const flowArea = element('div', 'unified-flow');
    flowArea.hidden = true;
    flowArea.setAttribute('aria-label', 'Call flow');
    viewport.append(canvas, overlay, flowArea, tracePicker, canvasDock, legendDock, measuringArea, state, help);
    // Step through floats over the map, bottom left, so the lit boxes and the explanation are seen together.
    const stepDock = element('div', 'unified-step-dock');
    stepDock.hidden = true;
    board.append(viewport, guide, stepDock);
    overlay.addEventListener('wheel', event => {
      if (!cy) return;
      event.preventDefault();
      const { left, top } = canvas.getBoundingClientRect();
      // Proportional to the wheel or trackpad distance, and gentle: at most 6% per event.
      const factor = Math.min(1.06, Math.max(1 / 1.06, Math.exp(-event.deltaY * 0.0015)));
      zoom(factor, { x: event.clientX - left, y: event.clientY - top });
    }, { passive: false });
    // The inspector can be widened by dragging its left edge, up to half the map.
    const resizer = element('div', 'unified-panel-resizer');
    resizer.setAttribute('role', 'separator');
    resizer.setAttribute('aria-label', 'Resize the inspector');
    resizer.addEventListener('pointerdown', event => {
      event.preventDefault?.();
      const box = workspace.getBoundingClientRect();
      const move = moved => {
        const width = Math.round(Math.min(box.width * 0.5, Math.max(220, box.right - moved.clientX)));
        workspace.style.setProperty('--panel-width', width + 'px');
      };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    workspace.append(featuresRail, board, panel, resizer);
    const changeRow = element('div', 'unified-legend-row');
    changeRow.append(element('span', 'unified-legend-label', 'Changes'), changeKey);
    // Counts for the boxes and arrows shown right now; refresh() fills them in.
    const viewCounts = { boxes: element('span', 'unified-legend-count'), arrows: element('span', 'unified-legend-count') };
    for (const [name, key] of Object.entries(viewCounts)) key.setAttribute('data-for', name);
    for (const [name, key] of [['Boxes here', viewCounts.boxes], ['Arrows here', viewCounts.arrows]]) {
      const row = element('div', 'unified-legend-row');
      row.append(element('span', 'unified-legend-label', name), key);
      legendBody.append(row);
    }
    for (const [name, key] of [['Arrows', edgeKey], ['Marks', markKey]]) {
      const row = element('div', 'unified-legend-row');
      row.append(element('span', 'unified-legend-label', name), key);
      legendBody.append(row);
    }
    legendBody.append(changeRow);
    context.append(legend);
    root.append(toolbar, statusLine, context, runtimeLegend, compareNotice, workspace);

    const narrowView = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ?
      window.matchMedia('(max-width: 760px)') : undefined;
    // Below 760 px the status line overlays the canvas so the map keeps its height; wide, it sits above the caption.
    legendToggle.setAttribute('data-glyph', '◧');
    function placeStatusLine() {
      if (narrowView?.matches) viewport.append(statusLine);
      else root.insertBefore(statusLine, context);
    }
    if (narrowView) {
      narrowView.addEventListener?.('change', placeStatusLine);
      placeStatusLine();
    }

    const measure = document.createElement('canvas').getContext('2d');
    const resize = new ResizeObserver(() => {
      if (cy && root.isConnected) { cy.resize(); placeOverlays(); }
      if (packingRatio && packingRatio !== canvasAspectRatio()) refresh(false);
      if (pendingFit && layoutKey === placedKey && canvas.clientWidth && canvas.clientHeight) applyPendingFit();
    });
    resize.observe(canvas);
    const measureResize = new ResizeObserver(() => refresh(false));
    new MutationObserver(() => {
      if (cy && root.isConnected) cy.style().fromJson(graphStyle(root)).update();
    }).observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-vscode-theme-id'] });

    const editable = event => event.target !== menu && event.target instanceof Element &&
      !!event.target.closest('input, select, textarea, [contenteditable]');
    window.addEventListener('keydown', event => {
      if (!root.isConnected || editable(event)) return;
      if (event.key.toLowerCase() === 'h' && !event.ctrlKey && !event.metaKey && !event.altKey) help.hidden = false;
      if (event.key === 'Escape' && !guide.hidden) {
        const restoreFocus = guide.contains(document.activeElement);
        step = -1;
        renderTour();
        if (restoreFocus) tourButton.focus();
      }
      else if (event.key === 'Escape') { if (activeJourney) closeJourney(); else select(); }
    });
    window.addEventListener('keyup', event => { if (event.key.toLowerCase() === 'h') help.hidden = true; });
    window.addEventListener('blur', () => { help.hidden = true; clearHover(); });
    canvas.addEventListener('mouseleave', clearHover);
    document.addEventListener('visibilitychange', maybeStartTour);

    function maybeStartTour() {
      if (tourSeen === false && root.isConnected && graph.nodes.length && document.visibilityState !== 'hidden') startTour();
    }

    // The legend starts open on the very first run so the keys are visible; it folds away once the tour is over,
    // unless the user chose a state themselves.
    function collapseDefaultLegend() {
      if (!legendByDefault) return;
      legendByDefault = false;
      legendOpen = false;
      applyLegend();
    }

    function startTour(event) {
      if (!tourSeen) { tourSeen = true; rememberTour(); }
      step = 0;
      renderTour();
      if (event) guide.querySelector('.unified-tour-next')?.focus();
    }

    function updateTourCopy() {
      const canExpand = step === tourDrillStep && graph.nodes.some(node => node.canExpand && !node.expanded);
      root.classList.toggle('unified-tour-expand', canExpand);
      if (step < 0) return;
      let copy = tour[step][1];
      if (step === tourArrowStep && !graph.edges.length) copy = 'This view has no visible arrows. Select a box to number its arrows; References adds weaker links.';
      if (step === tourDrillStep && !canExpand) copy = graph.nodes.some(node => node.expanded) ?
        'Use the frame controls to collapse, fit or open it as root. The breadcrumb takes you back.' :
        'This view has no expandable boxes. Select a box to inspect it.';
      tourCopy.textContent = copy;
    }

    function renderTour() {
      const wasHidden = guide.hidden;
      guide.hidden = step < 0;
      // Opening or closing the tour changes the free area of the map: fit again so nothing sits under the card.
      if (wasHidden !== guide.hidden && cy?.nodes().length) {
        requestAnimationFrame?.(() => { if (root.isConnected && cy && !cy.destroyed() && cy.nodes().length) fit(); });
      }
      legendToggle.classList.toggle('unified-tour-target', step === 0);
      explainBar.querySelector('.unified-explain-run')?.classList.toggle('unified-tour-target', step === 5);
      moreSummary.classList.toggle('unified-tour-target', step === 6);
      updateTourCopy();
      if (step < 0) return;
      const [title] = tour[step];
      const actions = element('div', 'unified-tour-actions');
      const back = button('Back', () => { step--; renderTour(); guide.querySelector('button:not(:disabled)')?.focus(); });
      back.disabled = step === 0;
      if (back.disabled) back.title = 'This is the first step.';
      const next = button(step === tour.length - 1 ? 'Done' : 'Next', () => {
        step = step === tour.length - 1 ? -1 : step + 1;
        if (step < 0) collapseDefaultLegend();
        renderTour();
        if (step >= 0) guide.querySelector('.unified-tour-next')?.focus();
        else tourButton.focus();
      }, 'button unified-tour-next');
      actions.append(back, next);
      const dismiss = icon('×', 'Close tour', () => { step = -1; collapseDefaultLegend(); renderTour(); tourButton.focus(); });
      guide.replaceChildren(dismiss, element('p', 'unified-tour-progress', `${step + 1} of ${tour.length}`),
        element('h3', '', title), tourCopy, actions);
    }

    function isWithin(id, ancestor) {
      for (let node = nodes.get(id); node; node = nodes.get(node.parent)) if (node.id === ancestor) return true;
      return false;
    }

    function setScoped() {
      scoped = scope ? { ...model, nodes: model.nodes.filter(node => node.id !== scope && isWithin(node.id, scope))
        .map(node => node.parent === scope ? { ...node, parent: null } : node) } : model;
    }

    const explainKey = () => {
      const primary = [...picked].at(-1);
      return JSON.stringify([primary ?? null, primary ? null : scope ?? null, primary ? [] : [...expanded].sort()]);
    };

    // AI role labels of the boxes shown, from the explanation of this very level while it is current.
    function roleLabels() {
      const labels = new Map();
      if (!model || model.comparison) return labels;
      const result = explainResults.get(JSON.stringify([null, scope ?? null, [...expanded].sort()]));
      if (!result?.names || result.fingerprint?.modelFingerprint !== focusBinding?.modelFingerprint ||
          result.fingerprint?.analysisFingerprint !== focusBinding?.analysisFingerprint) return labels;
      for (const { box, label } of result.names) {
        if (typeof box === 'string' && typeof label === 'string' && label.length <= 40 && !labels.has(box)) labels.set(box, label);
      }
      return labels;
    }

    function explainView() {
      const key = explainKey();
      const result = explainResults.get(key);
      const comparing = !!model?.comparison;
      const current = explainState && (explainState.key === undefined || explainState.key === key) ? explainState : undefined;
      return {
        state: current?.state ?? 'idle', agent: current?.agent, startedAt: current?.startedAt,
        message: current?.state === 'error' ? current.message : current?.state === 'timeout' ?
          `${current.agent ?? 'The agent'} did not answer in time.` : undefined,
        timedOut: current?.state === 'timeout',
        result: comparing ? undefined : result,
        stale: !!result && (result.fingerprint?.modelFingerprint !== focusBinding?.modelFingerprint ||
          result.fingerprint?.analysisFingerprint !== focusBinding?.analysisFingerprint),
        disabled: comparing ? 'AI summaries are available for the current local map only.' : undefined,
        run: (cli = false) => {
          explainState = { state: 'requested', key };
          const primary = [...picked].at(-1);
          send('unified-explain', { scope, selected: primary, expanded: [...expanded], fingerprint: focusBinding,
            ...(cli === true && { cli: true }) });
          redraw();
        },
        cancel: () => { send('unified-explain-cancel'); explainState = undefined; redraw(); },
        focusFact: highlightFact,
        lightSteps, schedule: scheduleStep, scheduleCopyReset, clearSteps,
        dock: content => { stepDock.replaceChildren(...(content ? [content] : [])); stepDock.hidden = !content; }
      };
    }

    // Step through: the boxes of the current step get the lit class, every other card the dim class.
    function lightSteps(ids) {
      const shown = new Set(graph.nodes.map(node => node.id));
      const end = id => {
        for (let node = nodes.get(id); node; node = nodes.get(node.parent)) if (shown.has(node.id)) return node.id;
      };
      const lit = new Set((ids ?? []).map(end).filter(Boolean));
      for (const [id, el] of cards) {
        el.classList.toggle('unified-step-lit', lit.has(id));
        el.classList.toggle('unified-step-dim', lit.size > 0 && !lit.has(id));
      }
    }
    function scheduleStep(action, delay) {
      clearTimeout(stepTimer);
      stepTimer = action ? setTimeout(() => { stepTimer = undefined; action(); }, delay) : undefined;
    }
    function scheduleCopyReset(action, delay) {
      clearTimeout(copyTimer);
      copyTimer = action ? setTimeout(() => { copyTimer = undefined; action(); }, delay) : undefined;
    }
    function clearSteps() {
      clearTimeout(stepTimer);
      stepTimer = undefined;
      scheduleCopyReset();
      lightSteps(undefined);
    }

    function highlightFact(fact) {
      const shown = new Set(graph.nodes.map(node => node.id));
      const end = id => {
        for (let node = nodes.get(id); node; node = nodes.get(node.parent)) if (shown.has(node.id)) return node.id;
      };
      const ids = [...new Set((fact.refs ?? []).map(end).filter(Boolean))];
      for (const [id, el] of cards) el.classList.toggle('unified-explain-hit', ids.includes(id));
      if (!ids.length || !cy) return;
      const targets = cy.collection(ids.map(id => cy.getElementById(id)));
      const viewport = ids.length > 1 && cy.getFitViewport?.(targets, 38);
      if (viewport && viewport.zoom >= readableZoom && layoutKey === placedKey) cy.viewport(viewport);
      else fit(ids[0]);
    }

    function renderExplainBar() {
      const view = explainView();
      explainBar.replaceChildren();
      const busy = explainBusy(view.state);
      const run = button('Explain this', view.run, 'button primary unified-explain-run');
      run.classList.toggle('unified-tour-target', step === 5);
      run.disabled = busy || !!view.disabled;
      if (view.disabled) run.title = view.disabled;
      else if (busy) run.title = 'A summary is already in progress.';
      else run.title = 'Ask your coding agent (or the Claude or Codex CLI) for a short summary of the facts at this level. Nothing is sent until you confirm, or send it in your agent\'s chat.';
      explainBar.append(run);
      appendExplainStatus(explainBar, view);
    }

    // Collapse every box opened inside `id` (not `id` itself); a selection inside one moves up to the box that now shows it.
    function collapseBelow(id) {
      contradiction = undefined;
      const inside = [...expanded].filter(other => other !== id && isWithin(other, id));
      if (!inside.length) return;
      const previous = [...picked];
      for (const other of inside) expanded.delete(other);
      const shown = selected => {
        for (let node = nodes.get(selected); node && node.id !== id; node = nodes.get(node.parent)) {
          if (node.parent === id) return node.id;
        }
        return selected;
      };
      const moved = previous.map(shown);
      picked.clear();
      for (const selected of moved) picked.add(selected);
      activeEdge = hoveredEdge = undefined;
      focusBox = id;
      refresh();
      if (moved.some((selected, index) => selected !== previous[index])) onSelection([...picked]);
    }

    function renderBreadcrumb() {
      structureSourceLabel.textContent = structureSource ? 'Structure: ' + structureSource : '';
      structureSourceLabel.hidden = !structureSource;
      const path = [];
      for (let node = nodes.get(scope); node; node = nodes.get(node.parent)) path.unshift(node);
      // The boxes opened in place continue the path: the open chain that holds the selection, else the first one.
      const open = graph.nodes.filter(node => node.expanded && node.id !== scope &&
        !graph.nodes.some(other => other.expanded && other.id !== node.id && isWithin(other.id, node.id)));
      const lead = open.find(node => [...picked].some(id => isWithin(id, node.id))) ?? open[0];
      const chain = [];
      for (let node = lead; node && node.id !== scope; node = nodes.get(node.parent)) chain.unshift(node);
      const titles = boxTitles([...graph.nodes, ...path, ...chain], nodes);
      const everything = [...path, ...chain];
      // A crumb opens its level: a scope crumb opens that scope, and any crumb closes the boxes opened inside it.
      const back = (node, index) => () => {
        const isScope = index < path.length;
        if (isScope && node.id !== scope) openScope(node.id);
        else collapseBelow(node.id);
      };
      crumbs.replaceChildren(button('Repository', () => {
        if (scope) openScope();
        else collapseAll();
      }, 'unified-crumb'));
      everything.forEach((node, index) => {
        crumbs.append(element('span', 'unified-crumb-divider', '›'), button(titles.get(node.id), back(node, index), 'unified-crumb'));
      });
      crumbs.lastElementChild.setAttribute('aria-current', 'location');
      const current = path.at(-1);
      const docsStatus = readiness?.layers?.find(layer => layer.id === 'docs')?.status;
      if (docsStatus === 'missing') {
        caption.textContent = 'No docs found — box names and descriptions are guessed from code.';
        caption.title = caption.textContent;
      } else if (docsStatus === 'thin') {
        caption.textContent = 'Few docs found — some names are guessed from code.';
        caption.title = caption.textContent;
      } else {
        caption.textContent = current ? (current.id === outside ? `${outsideCaption} · ` : '') +
          `Inside ${titles.get(current.id)} · ${areaCount(current.children.length)} from static analysis; ` +
          'arrows are calls, renders or references between them.' : rootCaption;
        // Expanded frames show deeper levels in place; name them so the caption never describes only the scope's level.
        if (open.length) {
          const trail = id => {
            const names = [];
            for (let item = nodes.get(id); item && item.id !== scope; item = nodes.get(item.parent)) {
              names.unshift(titles.get(item.id) ?? item.title);
            }
            return names.join(' › ');
          };
          const level = id => boxLevel(nodes, id);
          caption.textContent += ` ${open.length === 1 ? '1 box' : `${open.length} boxes`} open in place.`;
          caption.title = caption.textContent + ' Open in place: ' +
            open.map(node => `${trail(node.id)} (level ${level(node.id)} inside)`).join(', ') + '.';
        } else caption.title = caption.textContent;
      }
    }

    const viewStateOf = () => ({ expanded: [...expanded], scope: scope ?? null, selected: [...picked], edgeMode: mode,
      showReferences, ...(flowAt && { flow: { ...flowAt } }),
      ...(perspectiveExplicit && { perspective }),
      ...(structuralExpanded.size && { structuralExpanded: [...structuralExpanded] }) });
    const viewStateKey = () => JSON.stringify(viewStateOf());

    // Tell the host what the user has open (debounced) so a reload or a narrow re-layout can bring it back.
    function publishViewState(immediate = false) {
      if (!model || model.comparison || !viewRestored) return;
      const key = viewStateKey();
      if (!immediate && key === viewKey) return;
      viewKey = key;
      clearTimeout(viewTimer);
      const state = viewStateOf();
      if (immediate) send('unified-view-state', { state });
      else viewTimer = setTimeout(() => send('unified-view-state', { state }), 400);
    }

    // Keep only what still exists in this analysis, then fit the restored view.
    function restoreView(saved) {
      const known = id => typeof id === 'string' && nodes.has(id);
      scope = known(saved.scope) && nodes.get(saved.scope).canExpand ? saved.scope : undefined;
      const inScope = id => !scope || (id !== scope && isWithin(id, scope));
      expanded.clear();
      for (const id of Array.isArray(saved.expanded) ? saved.expanded : []) {
        if (known(id) && nodes.get(id).canExpand && inScope(id)) expanded.add(id);
      }
      // Many open boxes are clutter on return: keep only the ancestors of the selection (added below) and the scope.
      if (expanded.size > 2) expanded.clear();
      picked.clear();
      for (const id of [].concat(saved.selected ?? [])) {
        if (!known(id) || !inScope(id)) continue;
        picked.add(id);
        for (let parent = nodes.get(nodes.get(id).parent); parent && parent.id !== scope; parent = nodes.get(parent.parent)) {
          expanded.add(parent.id);
        }
      }
      if (modes.some(([value]) => value === saved.edgeMode)) mode = saved.edgeMode;
      showReferences = saved.showReferences === true;
      const flow = saved.flow;
      if (flow && canFlow(nodes.get(flow.box)) && inScope(flow.box)) {
        flowAt = typeof flow.file === 'string' && nodes.get(flow.box).files.includes(flow.file) && flowData.files.has(flow.file) ?
          { box: flow.box, file: flow.file } : { box: flow.box };
      }
      if (saved.perspective === 'semantic' || (saved.perspective === 'structural' && structural)) {
        perspective = saved.perspective;
        perspectiveExplicit = true;
      }
      structuralExpanded.clear();
      if (structural && Array.isArray(saved.structuralExpanded)) {
        const folderIds = new Set(structural.nodes.filter(n => n.kind === 'folder').map(n => n.id));
        for (const id of saved.structuralExpanded) if (folderIds.has(id)) structuralExpanded.add(id);
      }
      pendingFit = {};
      if (picked.size) onSelection([...picked]);
    }

    function openScope(id) {
      const leftFlow = !!flowAt;
      if (leftFlow) closeFlow();
      if (scope === id) {
        if (leftFlow) refresh();
        return;
      }
      contradiction = undefined;
      activeJourney = journeySaved = undefined;
      scope = id;
      activeEdge = hoveredEdge = undefined;
      focusBox = centreBox = lastToggled = undefined;
      pendingFit = {};
      const hadSelection = picked.size > 0;
      picked.clear();
      setScoped();
      refresh();
      if (hadSelection) onSelection([]);
    }

    // A leaf box of analysed code opens one more level: its files as a call flow.
    function canFlow(node) {
      return !!flowData && !model?.comparison && !!node && !node.children?.length && node.source === 'codeboarding' &&
        (node.files?.length ?? 0) > 0;
    }

    function openFlow(at) {
      if (!canFlow(nodes.get(at.box))) return;
      contradiction = undefined;
      activeJourney = journeySaved = undefined;
      flowAt = at.file ? { box: at.box, file: at.file } : { box: at.box };
      flowPick = undefined;
      refresh();
    }

    // Leave the flow for the box level that holds `id` (the flow's box when no id is given).
    function closeFlow(id) {
      const box = flowAt?.box;
      flowAt = flowPick = undefined;
      const target = id ?? box;
      if (target && nodes.has(target) && !(scope && (target === scope || !isWithin(target, scope)))) {
        for (let parent = nodes.get(nodes.get(target).parent); parent && parent.id !== scope; parent = nodes.get(parent.parent)) {
          expanded.add(parent.id);
        }
      }
      pendingFit = {};
    }

    function flowFileHealth(file, from, to) {
      const entry = health?.files?.[file];
      if (!entry || !Number.isFinite(entry.score)) return undefined;
      const findings = (entry.findings ?? []).filter(item => from === undefined ||
        (Number.isSafeInteger(item.line) && item.line >= from && item.line <= to));
      const counts = {};
      for (const item of findings) if (HEALTH_COUNT_KEYS[item.check]) counts[HEALTH_COUNT_KEYS[item.check]] = (counts[HEALTH_COUNT_KEYS[item.check]] ?? 0) + 1;
      return { score: entry.score, counts, findings };
    }

    function drawFlow(updateInspector) {
      const box = nodes.get(flowAt.box);
      const level = UnifiedModel.flowLevel(flowData, flows, flowAt.file ? { boxId: box.id, file: flowAt.file } : { boxId: box.id });
      const layout = sequenceLayout(level);
      canvas.hidden = overlay.hidden = true;
      flowArea.hidden = false;
      state.hidden = true;
      const titles = boxTitles([...nodes.values()].filter(node => node.id === box.id || isWithin(box.id, node.id)), nodes);
      const fileName = flowAt.file?.split('/').at(-1);

      // Breadcrumb: Repository › the box's parents › the box › the file.
      const path = [];
      for (let node = box; node; node = nodes.get(node.parent)) path.unshift(node);
      const back = node => () => {
        if (node.id === box.id) {
          if (flowAt.file) openFlow({ box: box.id });
          return;
        }
        closeFlow(node.id);
        if (scope && (node.id === scope || !isWithin(node.id, scope))) {
          if (node.id === scope) refresh();
          else openScope(node.id);
          return;
        }
        expanded.add(node.id);
        focusBox = node.id;
        collapseBelow(node.id);
        if (!flowArea.hidden) refresh();
      };
      crumbs.replaceChildren(button('Repository', () => {
        closeFlow();
        if (scope) openScope();
        else collapseAll();
      }, 'unified-crumb'));
      for (const node of path) crumbs.append(element('span', 'unified-crumb-divider', '›'), button(titles.get(node.id) ?? node.title, back(node), 'unified-crumb'));
      if (flowAt.file) crumbs.append(element('span', 'unified-crumb-divider', '›'), button(fileName, () => {}, 'unified-crumb'));
      crumbs.lastElementChild.setAttribute('aria-current', 'location');
      const from = level.startedFrom === 'entries' ? 'its entry points' : level.startedFrom === 'roots' ? 'the parts nothing here calls' :
        flowAt.file ? 'its most-called parts' : 'its most-called files';
      caption.textContent = (flowAt.file ? `Classes and functions of ${fileName}` : `Files of ${titles.get(box.id) ?? box.title}`) +
        ` in call order from ${from} · numbered steps; dashed boxes are calls into other ${flowAt.file ? 'files or boxes' : 'boxes'}.`;
      caption.title = caption.textContent;

      // Arrow modes, references and Explain describe box levels; the flow has its own arrows.
      menu.disabled = references.disabled = true;
      for (const control of zoomButtons.children) control.disabled = true;
      explainBar.hidden = true;
      viewCounts.boxes.textContent = String([...level.nodes, ...level.overflow].filter(node => node.kind !== 'stub').length);
      viewCounts.arrows.textContent = String(level.edges.length);
      paintHealthToggle();
      const levelHealth = health && healthOn ? (flowAt.file ? flowFileHealth(flowAt.file) : healthBox(health, box.id)) : undefined;
      paintGlanceBadge(glanceBadge, { levelHealth, delta: undefined, readiness, scope: flowAt.file ? flowAt.file.split('/').pop() : box.title });

      const pick = id => { flowPick = id; drawFlow(true); };
      const stage = element('div', 'unified-flow-stage');
      stage.style.width = layout.width + 'px';
      stage.style.height = layout.height + 'px';
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.classList.add('unified-flow-lines');
      svg.setAttribute('width', layout.width);
      svg.setAttribute('height', layout.height);
      svg.setAttribute('aria-hidden', 'true');
      const defs = document.createElementNS(svgNs, 'defs');
      for (const [id, cls] of [['unified-flow-arrow', ''], ['unified-flow-arrow-back', 'unified-flow-head-back']]) {
        const marker = document.createElementNS(svgNs, 'marker');
        for (const [name, value] of [['id', id], ['viewBox', '0 0 10 10'], ['refX', '9'], ['refY', '5'], ['markerWidth', '7'],
          ['markerHeight', '7'], ['orient', 'auto-start-reverse']]) marker.setAttribute(name, value);
        const head = document.createElementNS(svgNs, 'path');
        head.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
        head.classList.add('unified-flow-head');
        if (cls) head.classList.add(cls);
        marker.append(head);
        defs.append(marker);
      }
      svg.append(defs);
      for (const lane of layout.lifelines ?? []) {
        const line = document.createElementNS(svgNs, 'path');
        line.setAttribute('d', `M ${lane.x} ${lane.y1} L ${lane.x} ${lane.y2}`);
        line.classList.add('unified-flow-lifeline');
        svg.append(line);
      }
      for (const edge of layout.edges) {
        const line = document.createElementNS(svgNs, 'path');
        line.setAttribute('d', edge.path);
        line.classList.add('unified-flow-edge');
        if (edge.back) line.classList.add('is-back');
        if (flowPick && (edge.from === flowPick || edge.to === flowPick)) line.classList.add('is-active');
        line.setAttribute('marker-end', `url(#${edge.back ? 'unified-flow-arrow-back' : 'unified-flow-arrow'})`);
        const label = document.createElementNS(svgNs, 'text');
        label.classList.add('unified-flow-label');
        label.setAttribute('x', edge.labelAt.x);
        label.setAttribute('y', edge.labelAt.y);
        label.setAttribute('text-anchor', edge.anchor ?? 'middle');
        const limit = FLOW_NODE.label + 6;
        const short = edge.label.length > limit ? edge.label.slice(0, limit - 1) + '…' : edge.label;
        label.textContent = short;
        if (short !== edge.label) {
          const full = document.createElementNS(svgNs, 'title');
          full.textContent = edge.label;
          label.append(full);
        }
        svg.append(line, label);
      }
      stage.append(svg);
      for (const node of level.nodes) {
        const at = layout.positions.get(node.id);
        const stub = node.kind === 'stub';
        const item = element('div', `unified-flow-node${stub ? ' is-stub' : ''}${node.id === flowPick ? ' is-picked' : ''}`);
        item.dataset.flowNode = node.id;
        const size = layout.node ?? FLOW_NODE;
        Object.assign(item.style, { left: at.x + 'px', top: at.y + 'px', width: size.width + 'px', height: size.height + 'px' });
        if (node.step) item.append(element('span', 'unified-flow-step', String(node.step)));
        const copy = element('div', 'unified-flow-copy');
        const title = button(node.title, () => {
          pick(node.id);
          if (!stub && node.file) send('unified-open-code', evidencePayload(node.file, node.line ?? 1, 'head'));
        }, 'unified-flow-title');
        title.title = stub ? node.title : `${node.title} (click to open the code)`;
        const opensFile = node.kind === 'file' && flowData.files.has(node.file);
        copy.append(title, element('span', 'unified-flow-where', stub ? 'outside this box' : node.kind === 'file' ? node.file : `${symbolWord(node.title)} · line ${node.line}`));
        item.append(copy);
        if (opensFile) item.append(icon('+', `Open the symbols of ${node.title}`, () => openFlow({ box: box.id, file: node.file }), 'unified-icon unified-expand'));
        stage.append(item);
      }
      flowArea.replaceChildren(stage);
      if (flowAt.file) {
        // Say where the reader is: the symbols of one file, in the order they call each other.
        flowArea.prepend(element('p', 'unified-arrow-note', `Inside ${flowAt.file.split('/').at(-1)}: each card is a function, hook, class or method of this file. ` +
          'Arrows are calls, numbered in the order they happen; cards on the right live in other files. Click a name to open its code.'));
      }
      if (!level.nodes.length) flowArea.append(element('p', 'unified-panel-note', 'No calls were recorded here.'));
      if (level.unreached.length) {
        const below = element('div', 'unified-flow-unreached');
        below.append(element('h4', 'unified-doc-heading', `Not reached from ${level.startedFrom === 'entries' ? 'an entry point' : 'the starting points'} (${level.unreached.length})`));
        const list = element('ul', 'unified-doc-list');
        capped(list, level.unreached, (node, host) => {
          const row = element('li');
          row.append(button(node.title, () => send('unified-open-code', evidencePayload(node.file, node.line, 'head')), 'unified-panel-link'));
          host.append(row);
        }, 20);
        below.append(list);
        flowArea.append(below);
      }
      if (updateInspector) renderFlowInspector(level, box, titles);
    }

    // A plain word for a symbol, from its name alone (the engine records no kind): good enough to orient, never shown as fact.
    function symbolWord(name) {
      const last = String(name).split('.').at(-1);
      if (String(name).includes('.')) return 'method';
      if (/^use[A-Z]/.test(last)) return 'hook';
      if (/^[A-Z]/.test(last)) return 'class or component';
      return 'function';
    }

    function renderFlowInspector(level, box, titles) {
      panel.replaceChildren();
      const add = (parent, tag, cls, text) => { const el = element(tag, cls, text); parent.append(el); return el; };
      const section = title => { const el = add(panel, 'section', 'unified-panel-section'); add(el, 'h3', 'unified-panel-heading', title); return el; };
      const openCode = (file, line) => send('unified-open-code', evidencePayload(file, line, 'head'));
      const where = (parent, file, line) => parent.append(button(`${file}:${line}`, () => openCode(file, line), 'unified-panel-location'));
      const node = level.nodes.find(item => item.id === flowPick) ?? level.overflow.find(item => item.id === flowPick);
      if (!node) {
        const el = section(flowAt.file ? `Inside ${flowAt.file.split('/').at(-1)}` : `Files of ${titles.get(box.id) ?? box.title}`);
        add(el, 'p', 'unified-panel-note', `${level.nodes.filter(item => item.kind !== 'stub').length} shown in call order` +
          (level.startedFrom === 'entries' ? ', starting at the entry points.' : level.startedFrom === 'roots' ?
            ', starting at the ones nothing here calls (no entry point here).' : ', starting at the most-called ones (no entry point here).') +
          ' Click one for its place in the code.');
        if (level.more) {
          const more = add(el, 'div', 'unified-panel-group');
          add(more, 'h4', 'unified-doc-heading', `${level.more} more`);
          const list = add(more, 'ul', 'unified-doc-list');
          capped(list, level.overflow, (item, host) => {
            const row = add(host, 'li', '');
            row.append(button(item.title, () => openCode(item.file, item.line), 'unified-panel-link'));
          }, 20);
        }
        return;
      }
      const el = section(node.title);
      add(el, 'p', 'unified-panel-note', node.kind === 'stub' ? 'Calls leave here for this box.' :
        (node.step ? `Step ${node.step} · ` : '') + (node.kind === 'file' ? 'File' : 'Class or function'));
      if (node.kind === 'stub') {
        const target = node.id.startsWith('stub:file:') ? undefined : node.id.slice('stub:'.length);
        if (target && nodes.has(target)) {
          el.append(button(`Show ${node.title} on the map`, () => { closeFlow(target); select(target); }, 'unified-panel-link'));
        } else where(el, node.file, node.line);
      } else where(el, node.file, node.line);
      if (node.kind === 'file' && flowData.files.has(node.file)) {
        el.append(button(`Open the symbols of ${node.title}`, () => openFlow({ box: box.id, file: node.file }), 'unified-panel-link'));
      }
      const named = id => level.nodes.find(item => item.id === id)?.title ?? id;
      const calls = level.edges.filter(edge => edge.from === node.id);
      const callers = level.edges.filter(edge => edge.to === node.id);
      for (const [title, list, other] of [['Calls', calls, edge => edge.to], ['Called by', callers, edge => edge.from]]) {
        if (!list.length) continue;
        const holder = add(el, 'div', 'unified-panel-group');
        add(holder, 'h4', 'unified-doc-heading', title);
        const rows = add(holder, 'ul', 'unified-doc-list');
        for (const edge of list) {
          const name = named(other(edge));
          add(rows, 'li', '', (name === edge.label ? name : `${name} · ${edge.label}`) + (edge.back ? ' (back)' : ''));
        }
      }
      if (node.kind === 'stub') return;
      const method = node.kind === 'symbol' ? flowData.methods.get(node.id.slice('sym:'.length)) : undefined;
      const own = flowFileHealth(node.file, method?.start, method?.end);
      if (!own) return;
      const findings = section('Health');
      add(findings, 'p', 'unified-panel-note', healthLine(own.score, own.counts));
      const list = add(findings, 'ul', 'unified-doc-list');
      capped(list, own.findings, (finding, host) => {
        const row = add(host, 'li', 'unified-doc-claim');
        if (Number.isSafeInteger(finding.line) && finding.line >= 1) where(row, finding.file ?? node.file, finding.line);
        add(row, 'p', 'unified-panel-note', String(finding.text ?? ''));
      });
    }

    function drawTrace(updateInspector) {
      const lib = structuralLib();
      const fullLevel = lib && callGraph && traceAt ? lib.traceFromSymbol(callGraph, traceAt.symbolId, { maxDepth: 8 }) :
        { nodes: [], edges: [], unreached: [], more: 0, overflow: [], startedFrom: 'trace', root: traceAt };
      const isExceptionCall = edge => {
        const file = String(edge.to).replace(/^file:/, '');
        const name = String(edge.label).replace(/\.__init__$/, '');
        return !name.includes('.') && (/(?:Error|Exception)$/.test(name) ||
          (anatomyExtras[file]?.bases?.[name] ?? []).some(base => /(?:Error|Exception)$/.test(String(base))));
      };
      const level = sequenceStory ? storyLevel(fullLevel, isExceptionCall, new Set(tracePick ? [tracePick] : [])) : fullLevel;
      const layout = sequenceLayout(level);
      canvas.hidden = overlay.hidden = true;
      flowArea.hidden = false;
      state.hidden = true;
      arrowNote.hidden = true;

      crumbs.replaceChildren(
        button(perspective === 'structural' ? 'Code structure' : 'Repository', () => closeTrace(), 'unified-crumb'),
        element('span', 'unified-crumb-divider', '›'),
        button(traceAt.title ? traceAt.title : `Trace: ${traceAt.name}`, () => {}, 'unified-crumb')
      );
      crumbs.lastElementChild.setAttribute('aria-current', 'location');
      caption.textContent = `Calls reachable from ${traceAt.name} (${traceAt.file}:${traceAt.line}) · max depth 8 · lifelines per file.`;
      caption.title = caption.textContent;

      menu.disabled = references.disabled = true;
      modeLabel.hidden = perspective === 'structural';
      for (const control of zoomButtons.children) control.disabled = true;
      explainBar.hidden = true;
      viewCounts.boxes.textContent = String(level.nodes.length);
      viewCounts.arrows.textContent = String(level.edges.length);
      paintHealthToggle();
      const levelHealth = health && healthOn ? flowFileHealth(traceAt.file) : undefined;
      paintGlanceBadge(glanceBadge, { levelHealth, delta: undefined, readiness, scope: traceAt.file.split('/').pop() });

      const key = `${traceAt.symbolId}|${sequenceStory}`;
      if (sequenceKey !== key) { sequenceKey = key; sequenceStep = 0; stopSequence(); }
      const total = layout.edges.length;
      sequenceStep = Math.max(0, Math.min(sequenceStep, total - 1));
      const current = layout.edges[sequenceStep];
      const pick = id => { tracePick = id; drawTrace(true); };
      const go = index => {
        stopSequence();
        tracePick = undefined;
        sequenceStep = Math.max(0, Math.min(index, total - 1));
        drawTrace(true);
      };
      const play = () => {
        if (sequencePlaying) { stopSequence(); drawTrace(false); return; }
        if (sequenceStep >= total - 1) sequenceStep = 0;
        tracePick = undefined;
        sequencePlaying = true;
        const tick = () => {
          sequenceTimer = undefined;
          if (sequenceStep >= total - 1) { stopSequence(); drawTrace(true); return; }
          sequenceStep++;
          if (sequenceStep >= total - 1) sequencePlaying = false;
          else sequenceTimer = setTimeout(tick, 2000);
          drawTrace(true);
        };
        sequenceTimer = setTimeout(tick, 2000);
        drawTrace(true);
      };
      const activeNodes = new Set(current ? [current.from, current.to] : []);
      const stage = element('div', 'unified-flow-stage');
      stage.style.width = layout.width + 'px';
      stage.style.height = layout.height + 'px';
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.classList.add('unified-flow-lines');
      svg.setAttribute('width', layout.width);
      svg.setAttribute('height', layout.height);
      svg.setAttribute('aria-hidden', 'true');
      const defs = document.createElementNS(svgNs, 'defs');
      for (const [id, cls] of [['unified-flow-arrow', ''], ['unified-flow-arrow-hot', 'unified-flow-head-hot']]) {
        const marker = document.createElementNS(svgNs, 'marker');
        for (const [name, value] of [['id', id], ['viewBox', '0 0 10 10'], ['refX', '9'], ['refY', '5'], ['markerWidth', '7'],
          ['markerHeight', '7'], ['orient', 'auto-start-reverse']]) marker.setAttribute(name, value);
        const head = document.createElementNS(svgNs, 'path');
        head.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
        head.classList.add('unified-flow-head');
        if (cls) head.classList.add(cls);
        marker.append(head);
        defs.append(marker);
      }
      svg.append(defs);
      if (current) {
        const band = document.createElementNS(svgNs, 'rect');
        band.classList.add('unified-flow-band');
        for (const [name, value] of [['x', 0], ['y', current.y - 22], ['width', layout.width], ['height', 36]]) band.setAttribute(name, value);
        svg.append(band);
      }
      for (const lane of layout.lifelines ?? []) {
        const line = document.createElementNS(svgNs, 'path');
        line.setAttribute('d', `M ${lane.x} ${lane.y1} L ${lane.x} ${lane.y2}`);
        line.classList.add('unified-flow-lifeline');
        svg.append(line);
      }
      layout.edges.forEach((edge, index) => {
        const isCurrent = index === sequenceStep;
        const line = document.createElementNS(svgNs, 'path');
        line.setAttribute('d', edge.path);
        line.classList.add('unified-flow-edge');
        if (edge.back) line.classList.add('is-back');
        if (isExceptionCall({ to: edge.to, label: edge.name })) line.classList.add('is-failure');
        line.classList.add(isCurrent ? 'is-current' : 'is-faded');
        line.setAttribute('marker-end', `url(#${isCurrent ? 'unified-flow-arrow-hot' : 'unified-flow-arrow'})`);
        const label = document.createElementNS(svgNs, 'text');
        label.classList.add('unified-flow-label', isCurrent ? 'is-current' : 'is-faded');
        label.setAttribute('x', edge.labelAt.x);
        label.setAttribute('y', edge.labelAt.y);
        label.setAttribute('text-anchor', edge.anchor ?? 'middle');
        const limit = FLOW_NODE.label + 6;
        const short = edge.label.length > limit ? edge.label.slice(0, limit - 1) + '…' : edge.label;
        label.textContent = short;
        if (short !== edge.label) {
          const full = document.createElementNS(svgNs, 'title');
          full.textContent = edge.label;
          label.append(full);
        }
        // A small numbered circle under the start of each message; clicking it selects the step.
        const badge = document.createElementNS(svgNs, 'g');
        badge.classList.add('unified-flow-badge', isCurrent ? 'is-current' : 'is-faded');
        const circle = document.createElementNS(svgNs, 'circle');
        for (const [name, value] of [['cx', edge.sx], ['cy', edge.y + 13], ['r', 8]]) circle.setAttribute(name, value);
        const num = document.createElementNS(svgNs, 'text');
        num.setAttribute('x', edge.sx);
        num.setAttribute('y', edge.y + 16.5);
        num.setAttribute('text-anchor', 'middle');
        num.textContent = String(index + 1);
        badge.append(circle, num);
        badge.addEventListener('click', () => go(index));
        svg.append(line, label, badge);
      });
      for (const node of level.nodes) {
        if (!node.internalSteps) continue;
        const at = layout.positions.get(node.id);
        const note = document.createElementNS(svgNs, 'text');
        note.classList.add('unified-flow-note');
        note.setAttribute('x', at.x + (layout.node?.width ?? FLOW_NODE.width) / 2);
        note.setAttribute('y', at.y + (layout.node?.height ?? FLOW_NODE.height) + 16);
        note.setAttribute('text-anchor', 'middle');
        note.textContent = `· ${node.internalSteps} internal ${node.internalSteps === 1 ? 'step' : 'steps'}`;
        svg.append(note);
      }
      stage.append(svg);
      for (const node of level.nodes) {
        const at = layout.positions.get(node.id);
        const item = element('div', `unified-flow-node${node.id === tracePick ? ' is-picked' : ''}${activeNodes.has(node.id) ? ' is-active' : ''}`);
        item.dataset.flowNode = node.id;
        const size = layout.node ?? FLOW_NODE;
        Object.assign(item.style, { left: at.x + 'px', top: at.y + 'px', width: size.width + 'px', height: size.height + 'px' });
        const copy = element('div', 'unified-flow-copy');
        const title = button(node.title, () => {
          pick(node.id);
          if (node.file) send('unified-open-code', evidencePayload(node.file, node.line ?? 1, 'head'));
        }, 'unified-flow-title');
        title.title = `${node.file} (click to open the code)`;
        copy.append(title, element('span', 'unified-flow-where', node.file));
        item.append(copy);
        stage.append(item);
      }

      // Header: what is traced and how big it is. The only way out is the Back in the step panel (and the breadcrumb).
      const seqHeader = element('div', 'unified-sequence-header');
      const seqMain = element('div', 'unified-sequence-main');
      seqMain.append(element('h3', 'unified-sequence-title', traceAt.title || traceAt.name));
      const entryLink = button(traceAt.name, () => send('unified-open-code', evidencePayload(traceAt.file, traceAt.line || 1, 'head')),
        'unified-sequence-entry');
      entryLink.title = `${traceAt.file}:${traceAt.line || 1} (click to open the code)`;
      seqMain.append(entryLink);
      const seqRight = element('div', 'unified-sequence-actions');
      seqRight.append(element('span', 'unified-sequence-stats', `Steps ${level.edges.length} · Files ${level.nodes.length}`));
      seqHeader.append(seqMain, seqRight);

      // Left: the step panel. Right: the sequence diagram with the story hint chip.
      const byNode = new Map(level.nodes.map(item => [item.id, item]));
      const nodeName = id => byNode.get(id)?.title ?? String(id).replace(/^file:/, '');
      const callName = edge => String(edge.name).replace(/\.__init__$/, '');
      const stepPanel = element('div', 'unified-step-panel');
      const stepHead = element('div', 'unified-step-head');
      const stepper = element('div', 'unified-stepper');
      const backStep = button('← Back', () => go(sequenceStep - 1), 'unified-step-back');
      backStep.disabled = sequenceStep <= 0;
      const nextStep = button('Next →', () => go(sequenceStep + 1), 'unified-step-next');
      nextStep.disabled = sequenceStep >= total - 1;
      const playStep = button(sequencePlaying ? '❚❚ Pause' : '▶ Play', play, 'unified-step-play');
      playStep.disabled = !total;
      stepper.append(backStep, element('span', 'unified-step-count', total ? `${sequenceStep + 1} / ${total}` : '0 / 0'), nextStep, playStep);
      stepHead.append(button('Close', () => closeTrace(), 'unified-back-to-map'), stepper);
      stepPanel.append(stepHead);
      const list = element('div', 'unified-step-list');
      layout.edges.forEach((edge, index) => {
        const item = element('div', `unified-step-item${index === sequenceStep ? ' is-current' : ''}`);
        item.setAttribute('role', 'button');
        item.setAttribute('tabindex', '0');
        const toNode = byNode.get(edge.to);
        const body = element('div', 'unified-step-body');
        const names = element('b', 'unified-step-files', `${nodeName(edge.from)} → ${nodeName(edge.to)}`);
        names.title = `${nodeName(edge.from)} → ${nodeName(edge.to)}`;
        body.append(names, element('p', 'unified-step-call', `calls ${callName(edge)}()`));
        if (index === sequenceStep) {
          const line = edge.line || toNode?.line;
          body.append(element('p', 'unified-step-detail', `${callName(edge)}${line ? ` · line ${line}` : ''}`));
        }
        item.append(element('span', 'unified-step-num', String(index + 1)), body);
        item.addEventListener('click', () => go(index));
        list.append(item);
      });
      stepPanel.append(list);

      const sequenceMain = element('div', 'unified-sequence-main-area');
      const fullCount = fullLevel.edges.length;
      const hint = button(sequenceStory ? `Only calls that cross files are shown · show all ${fullCount}` : `All ${fullCount} calls · show only cross-file`, () => {
        sequenceStory = !sequenceStory;
        stopSequence();
        tracePick = undefined;
        drawTrace(true);
      }, 'unified-story-hint');
      sequenceMain.append(hint, stage);
      const split = element('div', 'unified-step-split');
      split.append(stepPanel, sequenceMain);
      flowArea.replaceChildren(seqHeader, ...agentCaption(), split);
      if (!level.edges.length) {
        flowArea.append(element('p', 'unified-panel-note', `No outgoing calls were recorded from ${traceAt.name}.`));
      }
      if (updateInspector) renderTraceInspector(level, layout, current);
    }

    function appendPartOfFeatures(parent, list, highlightFile, onOpen) {
      if (!Array.isArray(list) || !list.length || !onOpen) return;
      const holder = element('div', 'unified-panel-group unified-part-of-features');
      holder.append(element('h4', 'unified-doc-heading', 'Part of these features'));
      const ul = element('ul', 'unified-doc-list unified-feature-links');
      capped(ul, list, (feat, host) => {
        const li = element('li', '');
        const targetFile = typeof highlightFile === 'function' ? highlightFile(feat) : highlightFile;
        const link = button(feat.name, () => onOpen(feat, { highlightFile: targetFile }), 'unified-panel-link unified-feature-link');
        link.title = `${feat.qualifiedName} · touches ${feat.filesTouched} ${feat.filesTouched === 1 ? 'file' : 'files'}`;
        li.append(link);
        host.append(li);
      }, 10);
      holder.append(ul);
      parent.append(holder);
    }

    function renderTraceInspector(level, layout, current) {
      panel.replaceChildren();
      const add = (parent, tag, cls, text) => { const el = element(tag, cls, text); parent.append(el); return el; };
      const section = title => { const el = add(panel, 'section', 'unified-panel-section'); add(el, 'h3', 'unified-panel-heading', title); return el; };
      const openCode = (file, line) => send('unified-open-code', evidencePayload(file, line, 'head'));
      const node = level.nodes.find(item => item.id === tracePick);
      if (!node) {
        const byId = new Map(level.nodes.map(n => [n.id, n]));
        if (!current) {
          const el = section(`Trace: ${traceAt.name}`);
          el.append(button(`${traceAt.file}:${traceAt.line}`, () => openCode(traceAt.file, traceAt.line), 'unified-panel-location'));
          add(el, 'p', 'unified-panel-note', 'No outgoing calls were recorded.');
          return;
        }
        const step = layout.edges.indexOf(current) + 1;
        const name = String(current.name).replace(/\.__init__$/, '');
        const from = byId.get(current.from), to = byId.get(current.to);
        const line = current.line || to?.line || 1;
        const el = section(`Step ${step}: ${name}`);
        for (const [heading, target] of [['FROM', from], ['TO', to]]) {
          const holder = add(el, 'div', 'unified-panel-group');
          add(holder, 'h4', 'unified-doc-heading', heading);
          add(holder, 'p', 'unified-step-file', target?.file ?? target?.title ?? '');
        }
        const holder = add(el, 'div', 'unified-panel-group');
        add(holder, 'h4', 'unified-doc-heading', 'CALL');
        add(holder, 'p', 'unified-step-file', `${name}() at line ${line}`);
        if (to?.file) el.append(button('Open this line of code', () => openCode(to.file, line), 'button primary unified-step-open'));
        return;
      }
      const el = section(node.title);
      el.append(button(`${node.file}:${node.line}`, () => openCode(node.file, node.line), 'unified-panel-location'));
      const otherFeatures = features.filter(f => f.id !== traceAt?.featureId && (f.files?.includes(node.file) || f.file === node.file));
      appendPartOfFeatures(el, otherFeatures, node.file, openFeature);
      const named = id => level.nodes.find(item => item.id === id)?.title ?? id;
      const calls = level.edges.filter(edge => edge.from === node.id);
      const callers = level.edges.filter(edge => edge.to === node.id);
      for (const [title, list, other] of [['Calls in trace', calls, edge => edge.to], ['Called in trace by', callers, edge => edge.from]]) {
        if (!list.length) continue;
        const holder = add(el, 'div', 'unified-panel-group');
        add(holder, 'h4', 'unified-doc-heading', title);
        const rows = add(holder, 'ul', 'unified-doc-list');
        for (const edge of list) add(rows, 'li', '', `${named(other(edge))} · ${edge.label}`);
      }
    }

    function mainFindingText(report, files, counts, score) {
      if (report?.files && Array.isArray(files)) {
        for (const file of files) {
          const first = report.files[file]?.findings?.[0]?.text;
          if (first) return String(first);
        }
      }
      if (counts) {
        const part = (n, one, many) => n > 0 ? `${n} ${n === 1 ? one : many}` : '';
        const found = part(counts.cycles, 'import loop between packages', 'import loops between packages') ||
          part(counts.long, 'function over 150 lines', 'functions over 150 lines') ||
          part(counts.unused, 'function nothing seems to call', 'functions nothing seems to call') ||
          part(counts.imports, 'import never used', 'imports never used');
        if (found) return found;
      }
      return `Health ${score}/100 (${HEALTH_WORD[healthBand(score)]})`;
    }

    function healthFlag(score, tooltip) {
      if (!Number.isFinite(score) || score >= 80) return undefined;
      const band = score >= 50 ? 'warn' : 'bad';
      const flag = element('span', `unified-health-flag unified-health-${band}`);
      flag.title = tooltip || `Health ${score}/100 (${HEALTH_WORD[band]})`;
      flag.setAttribute('aria-label', flag.title);
      const svg = svgEl('svg', 'unified-health-triangle', { width: 12, height: 11, viewBox: '0 0 12 11', 'aria-hidden': 'true' });
      svg.append(svgEl('path', '', { d: 'M6 1L11.2 10H0.8L6 1Z' }));
      flag.append(svg);
      return flag;
    }

    function structuralFolderHealth(folderPath) {
      if (!health?.files) return undefined;
      const prefix = folderPath + '/';
      let min = Infinity;
      let count = 0;
      const matchedFiles = [];
      for (const [file, info] of Object.entries(health.files)) {
        if (file.startsWith(prefix) && Number.isFinite(info?.score)) {
          min = Math.min(min, info.score);
          count++;
          matchedFiles.push(file);
        }
      }
      return count ? { score: min, files: matchedFiles } : undefined;
    }

    // The one quiet line under a file name: its docstring, else a plain phrase for its role.
    const structuralLine = node => node.kind === 'folder' ? node.description ?? '' : node.docstring || ROLE_LINES[node.role] || '';

    function measureStructuralCard(node, measureFn) {
      const label = node.name;
      const count = `${node.fileCount} ${node.fileCount === 1 ? 'file' : 'files'}`;
      const quiet = node.analysed === false ? (node.quietLabel ?? 'not analysed') : '';
      const meta = node.kind === 'folder' ?
        [node.description, count, quiet].filter(Boolean).join(' · ') :
        (structuralLine(node) || quiet);
      const titleWidth = measureFn(label, 'title');
      const metaWidth = meta ? measureFn(meta, 'counts') : 0;
      const toolWidth = node.canExpand ? 34 : 0;
      const width = Math.max(170, Math.min(270, Math.ceil(Math.max(titleWidth + toolWidth, Math.min(metaWidth, 235)) + 34)));
      const lines = meta ? Math.min(2, Math.ceil(metaWidth / Math.max(60, width - 36))) : 0;
      const height = node.kind === 'folder' ? 56 : 18 + 22 + lines * 15;
      return { width, height, meta };
    }

    function structuralCard(node, size, measuring = false) {
      const isFolder = node.kind === 'folder';
      const role = node.role ?? (isFolder ? 'folder' : 'module');
      const entry = element('div', `unified-card unified-structural-card ${isFolder ? 'unified-structural-folder' : 'unified-structural-file'}${node.expanded ? ' unified-frame unified-structural-frame' : ''}${node.analysed === false ? ' is-quiet' : ''}`);
      entry.dataset.node = node.id;
      entry.dataset.kind = node.kind;
      entry.dataset.role = role;
      entry.style.setProperty('--role', ROLE_COLORS[role] ?? ROLE_COLORS.module);
      if (!measuring) entry.style.height = `${size.height}px`;
      if (!node.expanded) entry.append(element('span', 'unified-role-strip', ''));
      const text = element('div', 'unified-card-copy');
      const heading = element('div', 'unified-card-heading');
      const title = button(node.name, () => {
        structuralSelected = node.id;
        if (!isFolder) send('unified-open-code', evidencePayload(node.path, 1, 'head'));
        send('reveal-in-explorer', { path: node.path });
        highlightStructural();
        renderStructuralInspector();
      }, 'unified-box-title unified-structural-title');
      title.title = node.path;
      title.setAttribute('aria-label', size.meta ? `${node.path} · ${size.meta}` : node.path);
      title.addEventListener('dblclick', () => {
        if (isFolder && node.canExpand) toggleStructural(node.id);
        else if (!isFolder) openAnatomy(node.path);
      });
      if (node.expanded) {
        // An open folder is a dashed frame; its name and file count sit in a small tag on the top edge.
        title.textContent = `${node.name}/ · ${node.fileCount} ${node.fileCount === 1 ? 'file' : 'files'}`;
        text.classList.add('unified-frame-tag');
      }
      heading.append(title);
      if (healthOn && !measuring) {
        const info = isFolder ? structuralFolderHealth(node.path) : health?.files?.[node.path];
        if (info && Number.isFinite(info.score) && info.score < 80) {
          const files = isFolder ? info.files : [node.path];
          const tip = mainFindingText(health, files, info.counts, info.score);
          const flag = healthFlag(info.score, `Health ${info.score}/100 · ${tip}`);
          if (flag) heading.append(flag);
        }
      }
      text.append(heading);
      if (size.meta && !node.expanded) {
        const metaEl = element('div', 'unified-count unified-structural-meta', size.meta);
        metaEl.title = size.meta;
        text.append(metaEl);
      }
      entry.append(text);
      if (isFolder && node.canExpand) {
        const buttons = element('div', 'unified-card-tools');
        const expand = icon(node.expanded ? '−' : '+', `${node.expanded ? 'Collapse' : 'Expand'} ${node.name}`,
          event => { event?.stopPropagation?.(); toggleStructural(node.id); }, 'unified-icon unified-expand');
        expand.setAttribute('aria-expanded', String(node.expanded));
        buttons.append(expand);
        entry.append(buttons);
      }
      return entry;
    }

    // The analysis-shaped input FileAnatomy reads, rebuilt from the call graph and the host's per-file bases and imports.
    function anatomySource() {
      if (anatomyInputFrom === callGraph && anatomyInput && anatomyInput.extras === anatomyExtras) return anatomyInput.value;
      const files = {};
      for (const [id, name, file, start, end, type] of callGraph?.methods ?? []) {
        files[file] ??= { methods: {}, ...anatomyExtras[file] };
        files[file].methods[name] = [start, end, type, '', id];
      }
      for (const [file, extra] of Object.entries(anatomyExtras)) files[file] ??= { methods: {}, ...extra };
      const value = { files, edges: (callGraph?.edges ?? []).map(([from, to, line]) => [from, to, line ? [[line, 0]] : []]) };
      anatomyInput = { value, extras: anatomyExtras };
      anatomyInputFrom = callGraph;
      return value;
    }

    function openAnatomy(file) {
      if (!file || !anatomyLib()) return;
      anatomyAt = { file: String(file) };
      anatomyPick = undefined;
      anatomyHelpersOpen = false;
      traceAt = tracePick = traceHighlightSymbol = undefined;
      if (flowAt) closeFlow();
      refresh();
    }

    function closeAnatomy() {
      anatomyAt = anatomyPick = agentNote = undefined;
      placedKey = layoutKey = undefined;
      cardsDirty = true;
      refresh();
    }

    function agentCaption() {
      return agentNote ? [element('p', 'unified-agent-note', `Your agent: ${agentNote}`)] : [];
    }

    function anatomyPurposeText(file) {
      const node = structural?.nodes?.find?.(item => item?.kind === 'file' && item.path === file);
      const described = [node?.description, node?.docstring].find(value => typeof value === 'string' && value.trim());
      return described ? described.trim() : 'No description yet — open the code to see what it does.';
    }

    // Inside a file: a diagram. Callers on the left, the public classes in the middle with one row per method, the files
    // each method reaches on the right. Picking a method keeps only its own edges.
    function drawAnatomy(updateInspector) {
      const lib = anatomyLib();
      const source = anatomySource();
      const anatomy = lib.buildFileAnatomy(source, [], anatomyAt.file);
      const sourceMethods = source?.files?.[anatomy.file]?.methods ?? {};
      const classIds = new Map();
      for (const [qualified, row] of Object.entries(sourceMethods)) {
        if (Array.isArray(row) && row[2] === 'CLASS' && typeof row[4] === 'string') classIds.set(qualified, row[4]);
      }
      for (const klass of anatomy.classes ?? []) {
        if (!klass.id) klass.id = classIds.get(klass.name) ?? klass.name;
      }
      if (!anatomyDocs.has(anatomy.file) && !anatomyDocsRequested.has(anatomy.file)) {
        anatomyDocsRequested.add(anatomy.file);
        send('unified-anatomy-docs', { file: anatomy.file });
      }
      const docs = anatomyDocs.get(anatomy.file) ?? {};
      const fileName = anatomy.file.split('/').at(-1);
      canvas.hidden = overlay.hidden = true;
      flowArea.hidden = false;
      state.hidden = true;
      arrowNote.hidden = true;
      crumbs.replaceChildren(
        button('Code structure', () => closeAnatomy(), 'unified-crumb'),
        element('span', 'unified-crumb-divider', '›'),
        button(fileName, () => {}, 'unified-crumb')
      );
      crumbs.lastElementChild.setAttribute('aria-current', 'location');
      caption.textContent = 'Who uses this file on the left, what it reaches on the right. Click a method to follow it.';
      caption.title = caption.textContent;
      menu.disabled = references.disabled = true;
      modeLabel.hidden = true;
      explainBar.hidden = true;
      for (const control of zoomButtons.children) control.disabled = true;
      paintHealthToggle();
      paintLegendChips([]);
      paintGlanceBadge(glanceBadge, { levelHealth: health && healthOn ? flowFileHealth(anatomy.file) : undefined, delta: undefined, readiness });

      const openAt = (file, line) => send('unified-open-code', evidencePayload(file, line || 1, 'head'));
      const counts = anatomySummaryCounts(anatomy);
      const symbolInfo = anatomySymbols(anatomy);
      for (const [qualified, row] of Object.entries(sourceMethods)) {
        if (!Array.isArray(row) || typeof row[4] !== 'string' || symbolInfo.has(row[4])) continue;
        const bare = qualified.split('.').at(-1);
        symbolInfo.set(row[4], { item: { id: row[4], name: qualified, line: row[0] },
          label: row[2] === 'CLASS' ? bare : bare + '()', qualified });
      }
      const style = getComputedStyle(root);
      const mono = style.getPropertyValue('--mono').trim() || style.fontFamily;
      // Text in SVG cannot ellipsise itself, so cut it to the width and keep the whole text as the tooltip.
      const clip = (text, width, font) => {
        measure.font = font;
        if (measure.measureText(text).width <= width) return text;
        let cut = String(text);
        while (cut.length > 1 && measure.measureText(cut + '…').width > width) cut = cut.slice(0, -1);
        return cut + '…';
      };
      const fonts = { name: `700 12.5px ${mono}`, doc: `11px ${style.fontFamily}`, card: `700 13px ${mono}`, cardLine: `11.5px ${style.fontFamily}` };
      const text = (parent, className, x, y, content, attrs = {}) => {
        const node = svgEl('text', className, { x, y, ...attrs });
        node.textContent = content;
        parent.append(node);
        return node;
      };
      const fileNodeFor = file => structural?.nodes?.find?.(item => item?.kind === 'file' && item.path === file);

      const GEO = { left: 24, card: 220, cardH: 58, classX: 330, classW: 390, right: 830, rowH: 40, headH: 44, top: 28 };
      const W = GEO.right + GEO.card + 24;
      const svg = svgEl('svg', 'unified-anatomy-svg', { role: 'img', 'aria-label': `What ${fileName} offers and reaches`, width: W });
      const defs = svgEl('defs');
      for (const [id, colour] of [['anat-arrow', '#8b8f96'], ['anat-arrow-hot', FOCUS_BLUE]]) {
        const marker = svgEl('marker', '', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' });
        marker.append(svgEl('path', '', { d: 'M0 0L10 5L0 10z', fill: colour }));
        defs.append(marker);
      }
      svg.append(defs);
      const edgeLayer = svgEl('g', 'unified-anatomy-edges');
      const nodeLayer = svgEl('g', 'unified-anatomy-nodes');
      const pillLayer = svgEl('g', 'unified-anatomy-pills');
      svg.append(edgeLayer, nodeLayer, pillLayer);

      // The class boxes, one row per public method.
      const boxes = [];
      for (const klass of counts.layout.pub) {
        const items = klass.methods.filter(method => isPublicAnatomyMethod(klass, method));
        boxes.push({ title: `class ${klass.name}`, qualified: klass.name, line: klass.line, items,
          internal: klass.methods.length - items.length, klass });
        if (klass === counts.layout.pub[0] && counts.publicFunctions.length) {
          boxes.push({ title: 'Functions', items: counts.publicFunctions, internal: 0 });
        }
      }
      if (!counts.layout.pub.length && counts.publicFunctions.length) {
        boxes.push({ title: 'Functions', items: counts.publicFunctions, internal: 0 });
      }
      let y = GEO.top;
      const rowY = new Map();
      for (const box of boxes) {
        box.y = y;
        box.height = GEO.headH + 8 + box.items.length * GEO.rowH;
        box.items.forEach((item, index) => rowY.set(item.id, y + GEO.headH + 4 + index * GEO.rowH + GEO.rowH / 2));
        y += box.height + 18;
      }
      if (!boxes.length) {
        text(nodeLayer, 'unified-anatomy-empty', GEO.classX, y + 18, 'Everything in this file is internal.');
        y += 40;
      }
      const helperItems = [];
      for (const klass of counts.layout.pub) helperItems.push(...klass.methods.filter(method => !isPublicAnatomyMethod(klass, method)));
      helperItems.push(...(anatomy.functions ?? []).filter(item => item.name.startsWith('_')));
      for (const klass of [...counts.layout.priv, ...counts.layout.small]) helperItems.push(klass, ...(klass.methods ?? []));
      const pillY = y;
      let helperRows = 0;
      if (helperItems.length) {
        y += 30;
        if (anatomyHelpersOpen) {
          helperRows = Math.min(helperItems.length, 40);
          y += 8 + helperRows * 30 + (helperItems.length > helperRows ? 24 : 0);
        }
      }

      const rowNode = (parent, item, x, top, width, height, cls = '') => {
        const info = symbolInfo.get(item.id) ?? { item, label: item.name ?? item.id, qualified: item.name ?? '' };
        const picked = anatomyPick === item.id;
        const row = svgEl('g', picked ? `unified-anatomy-row is-active${cls}` : `unified-anatomy-row${cls}`);
        row.dataset.symbol = item.id;
        row.append(svgEl('rect', 'unified-anatomy-row-bg', { x: x + 4, y: top, width: width - 8, height: height - 2, rx: 6 }));
        text(row, 'unified-anatomy-name', x + 16, top + (height > 32 ? 16 : 19), clip(info.label, width - 32, fonts.name));
        const summary = docs[info.qualified];
        if (summary && height > 32) text(row, 'unified-anatomy-doc', x + 16, top + 31, clip(summary, width - 32, fonts.doc));
        const tip = svgEl('title');
        tip.textContent = [info.label, summary, `line ${item.line}`].filter(Boolean).join(' — ');
        row.append(tip);
        row.addEventListener('click', () => { anatomyPick = anatomyPick === item.id ? undefined : item.id; refresh(); });
        parent.append(row);
        return row;
      };

      for (const box of boxes) {
        const group = svgEl('g', 'unified-anatomy-class');
        group.append(svgEl('rect', 'unified-anatomy-class-box', { x: GEO.classX, y: box.y, width: GEO.classW, height: box.height, rx: 12 }),
          svgEl('rect', 'unified-anatomy-class-head', { x: GEO.classX, y: box.y, width: GEO.classW, height: GEO.headH, rx: 12 }));
        const name = text(group, 'unified-anatomy-class-name', GEO.classX + 16, box.y + 28, box.title);
        if (box.line) {
          name.setAttribute('role', 'button');
          name.addEventListener('click', () => openAt(anatomy.file, box.line));
        }
        text(group, 'unified-anatomy-class-count', GEO.classX + GEO.classW - 16, box.y + 28,
          `${box.items.length} public${box.internal ? ` · ${box.internal} internal` : ''}`, { 'text-anchor': 'end' });
        box.items.forEach((item, index) => rowNode(group, item, GEO.classX, box.y + GEO.headH + 4 + index * GEO.rowH, GEO.classW, GEO.rowH));
        nodeLayer.append(group);
      }

      // Internal helpers stay folded behind one dashed pill.
      const internalIds = new Set(helperItems.map(item => item.id));
      if (helperItems.length) {
        const pill = svgEl('g', 'unified-anatomy-helpers');
        pill.setAttribute('role', 'button');
        pill.setAttribute('aria-expanded', String(anatomyHelpersOpen));
        pill.append(svgEl('rect', '', { x: GEO.classX, y: pillY, width: GEO.classW, height: 30, rx: 8 }));
        text(pill, 'unified-anatomy-helpers-text', GEO.classX + GEO.classW / 2, pillY + 19,
          `+ ${helperItems.length} internal helpers ${anatomyHelpersOpen ? '▾' : '▸'}`, { 'text-anchor': 'middle' });
        pill.addEventListener('click', () => { anatomyHelpersOpen = !anatomyHelpersOpen; refresh(); });
        nodeLayer.append(pill);
        if (anatomyHelpersOpen) {
          const list = svgEl('g', 'unified-anatomy-helper-list');
          const listTop = pillY + 38;
          list.append(svgEl('rect', 'unified-anatomy-class-box', { x: GEO.classX, y: listTop, width: GEO.classW,
            height: helperRows * 30 + 8 + (helperItems.length > helperRows ? 24 : 0), rx: 12 }));
          helperItems.slice(0, helperRows).forEach((item, index) => {
            rowNode(list, item, GEO.classX, listTop + 4 + index * 30, GEO.classW, 30);
            rowY.set(item.id, listTop + 4 + index * 30 + 15);
          });
          if (helperItems.length > helperRows) text(list, 'unified-anatomy-doc', GEO.classX + 16, listTop + helperRows * 30 + 22, `+ ${helperItems.length - helperRows} more — open the code`);
          nodeLayer.append(list);
        }
      }
      const anchorFor = id => rowY.get(id) ?? (helperItems.length ? pillY + 15 : (boxes[0]?.y ?? GEO.top) + GEO.headH / 2);

      const pickedPassing = anatomyPick ? new Set((anatomy.reach ?? []).filter(item => item.from === anatomyPick).map(item => item.file)) : undefined;
      const card = (file, x, top, kind, role, line) => {
        const colour = ROLE_COLORS[role] ?? ROLE_COLORS.module;
        const group = svgEl('g', `unified-anatomy-${kind}${pickedPassing && (kind === 'caller' || !pickedPassing.has(file)) ? ' unified-dim' : ''}`);
        group.dataset.file = file;
        group.dataset.role = role;
        group.append(svgEl('rect', 'unified-anatomy-card', { x, y: top, width: GEO.card, height: GEO.cardH, rx: 10, stroke: colour }),
          svgEl('rect', '', { x, y: top + 8, width: 4, height: GEO.cardH - 16, rx: 2, fill: colour }));
        text(group, 'unified-anatomy-card-name', x + 16, top + 24, clip(file.split('/').at(-1), GEO.card - 28, fonts.card));
        if (line) text(group, 'unified-anatomy-card-line', x + 16, top + 43, clip(line, GEO.card - 28, fonts.cardLine));
        const tip = svgEl('title');
        tip.textContent = [file, line].filter(Boolean).join(' — ');
        group.append(tip);
        group.addEventListener('click', () => openAnatomy(file));
        nodeLayer.append(group);
        return group;
      };
      const cardLine = file => {
        const node = fileNodeFor(file);
        return node?.docstring || node?.description || ROLE_LINES[node?.role] || '';
      };
      const edgePath = points => 'M' + points.map(point => point.join(' ')).join(' L');
      const edge = (points, { hot = false, dim = false, from, dashed = false } = {}) => {
        const path = svgEl('path', `unified-anatomy-edge${hot ? ' unified-hot' : ''}${dim ? ' unified-dim' : ''}`, {
          d: edgePath(points), 'marker-end': hot ? 'url(#anat-arrow-hot)' : 'url(#anat-arrow)', ...(dashed && { 'stroke-dasharray': '5 4' }) });
        if (from) path.dataset.from = from;
        edgeLayer.append(path);
        return path;
      };
      const pillAt = (x, yy, label) => {
        const width = label.length * 6.4 + 14;
        const group = svgEl('g', 'unified-anatomy-pill');
        group.append(svgEl('rect', '', { x: x - width / 2, y: yy - 10, width, height: 20, rx: 10 }));
        text(group, '', x, yy + 4, label, { 'text-anchor': 'middle' });
        pillLayer.append(group);
        return group;
      };

      // Left: who calls this file.
      const firstY = boxes[0]?.y ?? GEO.top;
      anatomy.callers.forEach((caller, index) => {
        const top = firstY + index * (GEO.cardH + 18);
        const node = fileNodeFor(caller.file);
        card(caller.file, GEO.left, top, 'caller', node?.role ?? 'module', cardLine(caller.file));
        const mx = 285 + (index % 4) * 10;
        const ty = firstY + 12 + Math.min(index, 4) * 7;
        edge([[GEO.left + GEO.card, top + GEO.cardH / 2], [mx, top + GEO.cardH / 2], [mx, ty], [GEO.classX, ty]], { dim: !!anatomyPick });
        y = Math.max(y, top + GEO.cardH + 24);
      });

      // Right: the files the methods reach.
      const reach = anatomy.reach ?? [];
      const reachedFiles = [...new Set(reach.map(item => item.file))];
      const placement = new Map();
      reachedFiles.forEach((file, index) => placement.set(file, { top: GEO.top + index * (GEO.cardH + 22), taken: 0 }));
      for (const file of reachedFiles) {
        const node = fileNodeFor(file);
        const at = placement.get(file);
        card(file, GEO.right, at.top, 'reached', node?.role ?? 'module', cardLine(file));
        y = Math.max(y, at.top + GEO.cardH + 24);
      }
      reach.forEach((item, index) => {
        const at = placement.get(item.file);
        const hot = anatomyPick === item.from;
        const y1 = anchorFor(item.from);
        const ty = at.top + 14 + Math.min(at.taken++, 3) * 11;
        const mx = GEO.classX + GEO.classW + 24 + (index % 4) * 12;
        const pathEl = edge([[GEO.classX + GEO.classW, y1], [mx, y1], [mx, ty], [GEO.right, ty]],
          { hot, dim: !!anatomyPick && !hot, from: item.from, dashed: /Error$|Exception$/.test(item.name) });
        pathEl.dataset.file = item.file;
        if (hot) pillAt(mx - 56, (y1 + ty) / 2, `${item.name} ×${item.count}`);
      });

      svg.setAttribute('height', String(Math.max(y + 24, 320)));
      svg.setAttribute('viewBox', `0 0 ${W} ${Math.max(y + 24, 320)}`);
      const stage = element('div', 'unified-anatomy');
      stage.append(element('p', 'unified-anatomy-purpose', anatomyPurposeText(anatomy.file)), svg);

      const header = element('div', 'unified-sequence-header');
      const main = element('div', 'unified-sequence-main');
      main.append(element('h3', 'unified-sequence-title', fileName));
      const where = button(anatomy.file, () => openAt(anatomy.file, 1), 'unified-sequence-entry');
      where.title = `${anatomy.file} (click to open the code)`;
      main.append(where);
      const actions = element('div', 'unified-sequence-actions');
      actions.append(button('Back', () => closeAnatomy(), 'button unified-back-to-map'));
      header.append(main, actions);
      flowArea.replaceChildren(header, ...agentCaption(), stage);
      viewCounts.boxes.textContent = String(boxes.length);
      viewCounts.arrows.textContent = String(reach.length + anatomy.callers.length);
      if (anatomyPick && internalIds.has(anatomyPick) && !anatomyHelpersOpen) { anatomyHelpersOpen = true; refresh(false); return; }
      if (updateInspector) renderAnatomyInspector(anatomy, { symbolInfo, docs, openAt });
    }

    function renderAnatomyInspector(anatomy, { symbolInfo = anatomySymbols(anatomy), docs = anatomyDocs.get(anatomy.file) ?? {}, openAt } = {}) {
      panel.replaceChildren();
      const open = openAt ?? ((file, line) => send('unified-open-code', evidencePayload(file, line || 1, 'head')));
      const add = (parent, tag, cls, content) => { const el = element(tag, cls, content); parent.append(el); return el; };
      const section = add(panel, 'section', 'unified-panel-section');
      if (!anatomyPick) {
        add(section, 'h3', 'unified-passport-name', anatomy.file.split('/').at(-1));
        add(section, 'p', 'unified-passport-line', anatomyPurposeText(anatomy.file));
        add(section, 'p', 'unified-panel-note', anatomyFactsText(anatomy));
        return;
      }
      const info = symbolInfo.get(anatomyPick) ?? { item: { line: 0 }, label: anatomyPick, qualified: '' };
      const owner = (anatomy.classes ?? []).find(klass => klass.methods.some(method => method.id === anatomyPick));
      const reach = (anatomy.reach ?? []).filter(item => item.from === anatomyPick);
      const helpers = new Set((anatomy.helperCalls ?? []).filter(item => item.from === anatomyPick).map(item => item.to)).size;
      add(section, 'h3', 'unified-passport-name', `${owner ? owner.name + '.' : ''}${info.label}`);
      const summary = docs[info.qualified];
      if (summary) add(section, 'p', 'unified-passport-line', summary);
      const tiles = add(section, 'div', 'unified-passport-tiles');
      for (const [count, one, many] of [[reach.length, 'file it reaches', 'files it reaches'], [helpers, 'helper it calls', 'helpers it calls']]) {
        const tile = add(tiles, 'div', 'unified-passport-tile');
        add(tile, 'b', '', String(count));
        tile.append(' ' + (count === 1 ? one : many));
      }
      add(section, 'h4', 'unified-passport-heading', 'Reaches');
      if (!reach.length) add(section, 'p', 'unified-panel-note', 'Only internal helpers of this file.');
      for (const item of reach) {
        const row = add(section, 'div', 'unified-passport-row');
        add(row, 'em', '', 'OUT →');
        const link = button(item.file.split('/').at(-1), () => openAnatomy(item.file), 'unified-passport-link');
        link.title = item.file;
        row.append(link);
        add(row, 'small', '', `${item.name} ×${item.count}`);
      }
      const buttons = add(section, 'div', 'unified-passport-actions');
      buttons.append(
        button(`Step through ${info.label}`, () => showFeatureAt({ file: anatomy.file, line: info.item.line, symbolId: anatomyPick }), 'button primary unified-passport-step'),
        button('Open code', () => open(anatomy.file, info.item.line), 'button'));
    }

    function toggleStructural(id) {
      if (structuralExpanded.has(id)) structuralExpanded.delete(id);
      else structuralExpanded.add(id);
      focusBox = id;
      placedKey = layoutKey = undefined;
      cardsDirty = true;
      pendingFit = { id };
      refresh();
      publishViewState(true);
    }

    // Focus: the selected box keeps its edges (blue); every other box and edge fades. Edge labels show always on a calm
    // level (15 edges or fewer), otherwise only for the focused box.
    function highlightStructural() {
      if (!cy) return;
      const sel = structuralSelected && graph.nodes.some(node => node.id === structuralSelected) ? structuralSelected : undefined;
      const connected = new Set();
      if (sel) {
        connected.add(sel);
        for (const edge of graph.edges) {
          if (edge.from === sel || edge.to === sel) {
            connected.add(edge.from);
            connected.add(edge.to);
          }
        }
      }
      cy.batch(() => {
        cy.nodes().forEach(node => {
          const id = node.id();
          const frame = graph.nodes.find(item => item.id === id)?.expanded;
          const dimmed = Boolean(sel && !frame && !connected.has(id));
          node.toggleClass('unified-dim', dimmed);
          const el = cards.get(id);
          el?.classList.toggle('unified-dim', dimmed);
          el?.classList.toggle('unified-card-active', id === sel);
          el?.querySelector('.unified-box-title')?.setAttribute('aria-pressed', String(id === sel));
        });
        overlay.querySelectorAll('.unified-edge-badge').forEach(el => el.remove());
        badges.clear();
        for (const edge of graph.edges) {
          const line = cy.getElementById(edge.id);
          const hover = edge.id === hoveredEdge;
          const active = hover || Boolean(sel && (edge.from === sel || edge.to === sel));
          const dim = Boolean(sel && !active);
          line.toggleClass('unified-active', active);
          line.toggleClass('unified-hovered', hover);
          line.toggleClass('unified-dim', dim);
          if (!line.length || !edge.label || !(graph.edges.length <= 15 || active)) continue;
          const pill = element('div', 'unified-edge-badge unified-structural-pill', edge.label);
          pill.title = edge.label;
          if (hover) pill.append(element('span', 'unified-edge-note', EDGE_NOTE));
          pill.classList.toggle('unified-dim', dim);
          pill.classList.toggle('unified-active', active);
          pill.setAttribute('aria-hidden', 'true');
          overlay.append(pill);
          badges.set(edge.id, pill);
        }
      });
      placeOverlays();
    }

    // A box and everything opened inside it share the colour of its top-level box. Nothing is coloured in Changes.
    function boxHues() {
      const hues = new Map();
      if (mode === 'changes') return hues;
      const shown = new Set(graph.nodes.map(node => node.id));
      const top = node => {
        while (node.parent !== undefined && shown.has(node.parent)) node = nodes.get(node.parent);
        return node.id;
      };
      const tops = graph.nodes.map(top);
      const order = [...new Set(tops)].filter(id => id !== outside).sort();
      graph.nodes.forEach((node, index) => {
        const at = order.indexOf(tops[index]);
        if (at >= 0) hues.set(node.id, BOX_HUES[at % BOX_HUES.length]);
      });
      return hues;
    }

    function paintCard(node, card, hue) {
      const framed = node.hasClass('unified-frame');
      node.toggleClass('unified-hued', !!hue && !framed);
      if (!card) return;
      card.classList.toggle('unified-hued', !!hue && !framed);
      if (hue) card.dataset.hue = hue;
      else delete card.dataset.hue;
      card.style.setProperty('--unified-hue', hue ?? '');
    }

    function selectStructural(id) {
      structuralSelected = id;
      highlightStructural();
      renderStructuralInspector();
    }

    function renderStructuralInspector() {
      renderStructuralInspectorBody();
      const node = structural && structuralSelected ? structural.nodes.find(item => item.id === structuralSelected) : undefined;
      if (!node) return;
      const inScope = node.kind === 'folder' ? file => file.startsWith(node.path + '/') : file => file === node.path;
      renderInsightsCard(panel, insightsIn(insights, inScope), (file, line) => send('unified-open-code', evidencePayload(file, line, 'head')));
    }

    function renderStructuralInspectorBody() {
      panel.replaceChildren();
      if (!structural) return;
      const add = (parent, tag, cls, text) => { const el = element(tag, cls, text); parent.append(el); return el; };
      const section = title => { const el = add(panel, 'section', 'unified-panel-section'); add(el, 'h3', 'unified-panel-heading', title); return el; };
      const openCode = (file, line = 1) => send('unified-open-code', evidencePayload(file, line, 'head'));
      const byIdMap = new Map(structural.nodes.map(n => [n.id, n]));
      const node = structuralSelected ? byIdMap.get(structuralSelected) : undefined;

      // The passport of a box: what it is, who uses it, what it uses, and what travels each way.
      const passportHead = (parent, item, name, line) => {
        const role = item.role ?? 'module';
        const head = add(parent, 'div', 'unified-passport-head');
        const swatch = add(head, 'span', 'unified-passport-swatch');
        swatch.style.setProperty('background', ROLE_COLORS[role] ?? ROLE_COLORS.module);
        add(head, 'h3', 'unified-passport-name', name).title = item.path;
        if (item.kind === 'file') add(head, 'span', 'unified-passport-role', role);
        if (line) add(parent, 'p', 'unified-passport-line', line);
      };
      const passportIO = (parent, item) => {
        const out = [], incoming = [];
        for (const edge of graph.edges) {
          if (edge.from !== item.id && edge.to !== item.id) continue;
          if (edge.bidirectional) {
            const forward = { top: edge.top, count: edge.count - (edge.reverse?.count ?? 0) };
            const [mine, theirs] = edge.from === item.id ? [forward, edge.reverse] : [edge.reverse, forward];
            const other = edge.from === item.id ? edge.to : edge.from;
            out.push({ other, text: `${mine?.top ?? 'imports'} ×${mine?.count ?? 1}` });
            incoming.push({ other, text: `${theirs?.top ?? 'imports'} ×${theirs?.count ?? 1}` });
          } else if (edge.from === item.id) out.push({ other: edge.to, text: edge.label });
          else incoming.push({ other: edge.from, text: edge.label });
        }
        const tiles = add(parent, 'div', 'unified-passport-tiles');
        for (const [count, text] of [[incoming.length, incoming.length === 1 ? 'file uses it' : 'files use it'],
          [out.length, out.length === 1 ? 'file it uses' : 'files it uses']]) {
          const tile = add(tiles, 'div', 'unified-passport-tile');
          add(tile, 'b', '', String(count));
          tile.append(' ' + text);
        }
        for (const [title, rows, mark] of [['Goes out', out, 'OUT →'], ['Comes in', incoming, '→ IN']]) {
          add(parent, 'h4', 'unified-passport-heading', title);
          if (!rows.length) add(parent, 'p', 'unified-panel-note', 'Nothing at this level.');
          for (const row of rows) {
            const other = byIdMap.get(row.other);
            const line = add(parent, 'div', 'unified-passport-row');
            add(line, 'em', '', mark);
            const name = other?.kind === 'folder' ? `${other.name}/` : other?.name ?? row.other;
            const link = button(name, () => selectStructural(row.other), 'unified-passport-link');
            link.title = other?.path ?? name;
            line.append(link);
            add(line, 'small', '', row.text).title = row.text;
          }
        }
      };

      if (!node) {
        if ((health && healthOn) || readiness) {
          renderGlanceCard(panel, { health: health && healthOn ? health : null, delta: undefined, readiness });
        }
        renderInsightsCard(panel, insightsIn(insights), (file, line) => send('unified-open-code', evidencePayload(file, line, 'head')));
        const folders = structural.nodes.filter(n => n.kind === 'folder');
        const files = structural.nodes.filter(n => n.kind === 'file');
        const el = section('Code structure');
        add(el, 'p', 'unified-panel-note',
          `${folders.length} ${folders.length === 1 ? 'folder' : 'folders'} · ${files.length} ${files.length === 1 ? 'file' : 'files'} · ${structural.edges.length} file ${structural.edges.length === 1 ? 'dependency' : 'dependencies'}. ` +
          'Click + on a folder to expand it in place. Click a file to open it and inspect its symbols and imports.');
        const top = structural.nodes.filter(n => n.parent === null);
        if (top.length) {
          const holder = add(el, 'div', 'unified-panel-group');
          add(holder, 'h4', 'unified-doc-heading', 'Top level');
          const list = add(holder, 'ul', 'unified-doc-list');
          capped(list, top, (item, host) => {
            const li = add(host, 'li', '');
            li.append(button(item.kind === 'folder' ? `${item.name}/ (${item.fileCount})` : item.name, () => {
              structuralSelected = item.id;
              if (item.kind === 'file') openCode(item.path, 1);
              highlightStructural();
              renderStructuralInspector();
            }, 'unified-panel-link'));
          }, 20);
        }
        return;
      }

      if (node.kind === 'folder') {
        const el = section('Folder');
        passportHead(el, node, `${node.path}/`, node.description ?? `${node.fileCount} ${node.fileCount === 1 ? 'file' : 'files'}`);
        passportIO(el, node);
        el.append(button(structuralExpanded.has(node.id) ? 'Collapse folder' : 'Expand folder', () => toggleStructural(node.id), 'button'));
        const folderPrefix = node.path + '/';
        const folderFeatures = features.filter(f => (f.files ?? [f.file]).some(file => file.startsWith(folderPrefix)));
        appendPartOfFeatures(el, folderFeatures, feat => (feat.files ?? [feat.file]).find(file => file.startsWith(folderPrefix)), openFeature);
        const kids = (node.children ?? []).map(id => byIdMap.get(id)).filter(Boolean);
        if (kids.length) {
          const holder = add(el, 'div', 'unified-panel-group');
          add(holder, 'h4', 'unified-doc-heading', 'Contents');
          const list = add(holder, 'ul', 'unified-doc-list');
          capped(list, kids, (child, host) => {
            const li = add(host, 'li', '');
            li.append(button(child.kind === 'folder' ? `${child.name}/` : child.name, () => {
              structuralSelected = child.id;
              if (child.kind === 'file') openCode(child.path, 1);
              highlightStructural();
              renderStructuralInspector();
            }, 'unified-panel-link'));
          }, 30);
        }
        return;
      }

      // File inspector: docstring, symbols with lines, imports, imported-by, tests, health findings.
      const el = section('File');
      passportHead(el, node, node.name, node.docstring || ROLE_LINES[node.role] || '');
      el.append(button(node.path, () => openCode(node.path, 1), 'unified-panel-location'));
      passportIO(el, node);
      if (node.analysed !== false) el.append(button(`Look inside ${node.name}`, () => openAnatomy(node.path), 'button primary unified-passport-inside'));

      const fileFeatures = features.filter(f => (f.files ?? [f.file]).includes(node.path));
      appendPartOfFeatures(el, fileFeatures, node.path, openFeature);

      if (node.symbols?.length) {
        const holder = add(el, 'div', 'unified-panel-group');
        add(holder, 'h4', 'unified-doc-heading', `Symbols (${node.symbols.length})`);
        const list = add(holder, 'ul', 'unified-doc-list');
        const hasCallGraph = Boolean(callGraph?.methods?.length);
        capped(list, node.symbols, (sym, host) => {
          const li = add(host, 'li', 'unified-structural-symbol-row');
          li.append(button(`${sym.name} :${sym.line}`, () => openCode(node.path, sym.line), 'unified-panel-link'));
          if (hasCallGraph) {
            li.append(' ', button('Trace', () => {
              traceAt = { symbolId: sym.id, name: sym.name, file: node.path, line: sym.line };
              tracePick = undefined;
              refresh();
            }, 'unified-panel-location'));
          }
        }, 30);
      }

      if (node.testFiles?.length) {
        const holder = add(el, 'div', 'unified-panel-group');
        add(holder, 'h4', 'unified-doc-heading', `Tests (${node.testFiles.length})`);
        const list = add(holder, 'ul', 'unified-doc-list');
        capped(list, node.testFiles, (testFile, host) => {
          const li = add(host, 'li', '');
          li.append(button(testFile, () => openCode(testFile, 1), 'unified-panel-link'));
        }, 10);
      }

      const fileHealth = healthOn ? flowFileHealth(node.path) : undefined;
      if (fileHealth?.findings?.length) {
        const findings = section('Health');
        add(findings, 'p', 'unified-panel-note', healthLine(fileHealth.score, fileHealth.counts));
        const list = add(findings, 'ul', 'unified-doc-list');
        capped(list, fileHealth.findings, (finding, host) => {
          const row = add(host, 'li', 'unified-doc-claim');
          if (Number.isSafeInteger(finding.line) && finding.line >= 1) {
            row.append(button(`${finding.file ?? node.path}:${finding.line}`, () => openCode(finding.file ?? node.path, finding.line), 'unified-panel-location'));
          }
          add(row, 'p', 'unified-panel-note', String(finding.text ?? ''));
        });
      }
    }

    function drawStructural() {
      if (!cy) initGraph();
      const geometryChanged = canvas.dataset.layout !== placedKey;
      const rebuild = geometryChanged || cardsDirty;
      cy.batch(() => {
        if (geometryChanged) cy.elements().remove();
        if (rebuild) {
          overlay.replaceChildren();
          cards.clear();
          for (const node of graph.nodes) {
            const el = structuralCard(node, cardSizes.get(node.id));
            cards.set(node.id, el);
            overlay.append(el);
          }
          cardsDirty = false;
        }
        if (geometryChanged) {
          cy.add(graph.nodes.map(node => {
            const p = positions.get(node.id);
            return { group: 'nodes', data: { id: node.id, width: p.width, height: p.height, depth: p.depth },
              classes: ['unified-structural-node', node.expanded ? 'unified-frame' : ''].filter(Boolean).join(' ') };
          }));
        }
        cy.edges().remove();
        cy.add(graph.edges.map(edge => ({
          group: 'edges', data: { id: edge.id, source: edge.from, target: edge.to, base: structuralEdgeWidth(edge.count),
            width: structuralRenderWidth(structuralEdgeWidth(edge.count), cy.zoom()), activeWidth: structuralRenderWidth(2.4, cy.zoom()) },
          classes: `unified-structural-edge unified-from-${edge.from.startsWith('dir:') ? 'folder' : 'file'}${edge.bidirectional ? ' unified-bidirectional' : ''}`
        })));
      });
      if (geometryChanged) {
        cy.layout({ name: 'preset', fit: false, positions: node => positions.get(node.id()) }).run();
        canvas.dataset.layout = placedKey;
      }
      cy.batch(() => routeEdges(cy, routes));
      applyPendingFit();
      highlightStructural();
      if (focusBox) {
        cards.get(focusBox)?.querySelector('.unified-expand')?.focus({ preventScroll: true });
        focusBox = undefined;
      }
    }

    function refreshStructural(updateInspector = true) {
      const lib = structuralLib();
      if (!flowArea.hidden) {
        flowArea.hidden = true;
        flowArea.replaceChildren();
        canvas.hidden = overlay.hidden = false;
        for (const control of zoomButtons.children) control.disabled = false;
        cardsDirty = true;
      }
      modeLabel.hidden = true;
      explainBar.hidden = true;
      arrowNote.hidden = true;
      runtimeLegend.hidden = true;
      compareNotice.hidden = true;
      crumbs.replaceChildren(button('Code structure', () => {
        if (structuralExpanded.size) {
          structuralExpanded.clear();
          structuralSelected = undefined;
          placedKey = layoutKey = undefined;
          cardsDirty = true;
          pendingFit = {};
          refresh();
          publishViewState(true);
        }
      }, 'unified-crumb'));
      crumbs.lastElementChild.setAttribute('aria-current', 'location');
      const docsStatus = readiness?.layers?.find(layer => layer.id === 'docs')?.status;
      caption.textContent = docsStatus === 'missing' ?
        'No docs found — showing the code structure. Switch to Meaning for guessed groupings.' :
        'Code structure by folder · files in one folder sit on the same level; arrows are recorded imports and calls.';
      caption.title = caption.textContent;

      graph = lib.visibleStructuralGraph(structural, { expanded: structuralExpanded });
      paintHealthToggle();
      const levelHealth = health && healthOn ? health : undefined;
      paintGlanceBadge(glanceBadge, { levelHealth, delta: undefined, readiness });
      viewCounts.boxes.textContent = String(graph.nodes.length);
      viewCounts.arrows.textContent = String(graph.edges.length);
      const roleCounts = new Map();
      for (const node of graph.nodes) if (!node.expanded && node.analysed !== false) roleCounts.set(node.role ?? 'module', (roleCounts.get(node.role ?? 'module') ?? 0) + 1);
      paintLegendChips(ROLE_ORDER.filter(role => roleCounts.has(role)).map(role => [role, roleCounts.get(role), ROLE_COLORS[role]]));
      if (updateInspector) renderStructuralInspector();

      if (!graph.nodes.length) {
        layoutKey = placedKey = undefined;
        cy?.elements().remove();
        overlay.replaceChildren();
        cards.clear();
        badges.clear();
        state.hidden = false;
        state.textContent = 'No source files were recorded for the structural view.';
        return;
      }

      const style = getComputedStyle(root);
      const mono = style.getPropertyValue('--mono').trim() || style.fontFamily;
      const fonts = { title: `600 12.5px ${mono}`, counts: `11px ${style.fontFamily}` };
      const sizes = new Map(graph.nodes.map(node => [
        node.id,
        measureStructuralCard(node, (text, part) => {
          measure.font = fonts[part];
          return measure.measureText(text).width;
        })
      ]));
      const topology = [graph.nodes.map(n => [n.id, n.parent, n.expanded]), graph.edges.map(e => [e.id, e.from, e.to, e.count, e.label])];
      const ratio = hasIndependentRoots(graph) ? canvasAspectRatio() : undefined;
      // Each arrow label is a pill; ELK gets its size so it keeps the pill clear of every card.
      measure.font = `600 10.5px ${mono}`;
      const edgeLabels = new Map(graph.edges.map(edge => [edge.id,
        { width: Math.min(220, Math.ceil(measure.measureText(edge.label ?? '').width) + 18), height: 20 }]));
      const key = 'structural:' + JSON.stringify([[...sizes.values()].map(s => [s.width, s.height]), topology, ratio]);
      if (layoutKey === key && layoutPending) return;
      if (placedKey === key) {
        layoutKey = key;
        try { drawStructural(); state.hidden = true; } catch { /* handled below */ }
        return;
      }
      layoutKey = key;
      state.hidden = false;
      state.textContent = 'Arranging the code structure…';
      if (typeof ELK !== 'function' || typeof cytoscape !== 'function') {
        state.textContent = 'Map layout libraries could not load. Reload the map or reinstall the extension.';
        return;
      }
      const graphToArrange = graph;
      const pending = Promise.resolve().then(() => {
        elk ??= new ELK();
        return arrangeGraph(elk, graphToArrange, sizes, ratio, { structural: true, edgeLabels });
      });
      layoutPending = pending;
      pending.then(placement => {
        if (layoutPending !== pending) return;
        layoutPending = undefined;
        if (layoutKey !== key) return;
        ({ positions, routes } = placement);
        labelPlaces = placement.labels ?? new Map();
        cardSizes = sizes;
        placedKey = key;
        try {
          drawStructural();
          state.hidden = true;
        } catch (error) {
          console.error('Could not draw the map.', error);
          state.hidden = false;
          state.textContent = 'Could not draw the map. Refresh the map.';
        }
      }, () => {
        if (layoutPending !== pending) return;
        layoutPending = undefined;
        if (layoutKey !== key) return;
        placedKey = undefined;
        state.hidden = false;
        state.textContent = 'Could not arrange this graph. Collapse a folder or refresh the analysis and try again.';
      });
    }

    // Open the Contradiction answer card for one box, or (no id) for every box. The next selection returns to the box panel.
    function showContradictions(id) {
      if (!model) return false;
      if (id !== undefined) {
        if (!nodes.has(id)) return false;
        if (picked.size !== 1 || !picked.has(id)) select(id);
      }
      contradiction = { box: id };
      refresh();
      return true;
    }
    function closeContradiction() {
      contradiction = undefined;
      refresh();
    }

    function select(id, additive = false) {
      if (id && !nodes.has(id)) return;
      contradiction = undefined;
      activeJourney = journeySaved = undefined;
      const wasPicked = picked.has(id);
      if (!additive || !id) picked.clear();
      if (id && additive && wasPicked) picked.delete(id);
      else if (id) {
        if (scope && (id === scope || !isWithin(id, scope))) {
          scope = undefined;
          pendingFit = {};
          setScoped();
        }
        for (let parent = nodes.get(nodes.get(id).parent); parent && parent.id !== scope; parent = nodes.get(parent.parent)) {
          expanded.add(parent.id);
        }
        picked.add(id);
      }
      activeEdge = hoveredEdge = undefined;
      refresh();
      onSelection([...picked]);
    }

    const journeyKey = () => focusBinding && (focusBinding.analysisFingerprint || focusBinding.modelFingerprint) ?
      JSON.stringify([focusBinding.analysisFingerprint, focusBinding.modelFingerprint]) : undefined;

    // The local map asks the host for its data journeys once per fingerprint, on the first box selection.
    function ensureJourneys() {
      const key = journeyKey();
      if (!key || !model || model.comparison || imported || journeyAsked.has(key)) return;
      journeyAsked.add(key);
      send('unified-journeys', { fingerprint: { ...focusBinding } });
    }

    function journeyReply() {
      const key = journeyKey();
      return key && !model?.comparison && !imported ? journeyReplies.get(key) : undefined;
    }

    // Select every box of the journey (the handler last, so it stays primary) so the map numbers its arrows.
    function openJourney(id) {
      contradiction = undefined;
      const endpoint = journeyReply()?.data?.endpoints?.find(item => item?.id === id);
      if (!endpoint) return;
      if (!activeJourney) journeySaved = { picked: [...picked], edge: activeEdge, from: [...picked].at(-1) ?? scope };
      activeJourney = { id, from: journeySaved.from };
      const steps = Array.isArray(endpoint.steps) ? endpoint.steps : [];
      const known = box => typeof box === 'string' && nodes.has(box) && (!scope || (box !== scope && isWithin(box, scope)));
      const main = steps.find(item => item.role === 'handler' && known(item.box))?.box;
      const ids = [...new Set(steps.map(item => item.box).filter(known))].filter(box => box !== main);
      if (main) ids.push(main);
      picked.clear();
      for (const box of ids) {
        for (let parent = nodes.get(nodes.get(box).parent); parent && parent.id !== scope; parent = nodes.get(parent.parent)) {
          expanded.add(parent.id);
        }
        picked.add(box);
      }
      activeEdge = hoveredEdge = undefined;
      if (main) centreBox = main;
      refresh();
      onSelection([...picked]);
    }

    function closeJourney() {
      if (!activeJourney) return;
      const saved = journeySaved;
      activeJourney = journeySaved = undefined;
      picked.clear();
      for (const id of saved?.picked ?? []) if (nodes.has(id)) picked.add(id);
      activeEdge = saved?.edge;
      refresh();
      onSelection([...picked]);
    }

    function selectEdge(id) {
      contradiction = undefined;
      activeJourney = journeySaved = undefined;
      activeEdge = id;
      hoveredEdge = undefined;
      refresh();
    }

    function toggle(id) {
      let selectionChanged = false;
      if (expanded.delete(id)) {
        // Replace hidden selections in place so a visible primary selection stays primary.
        const previous = [...picked];
        const next = previous.map(selected => isWithin(selected, id) ? id : selected);
        selectionChanged = next.some((selected, index) => selected !== previous[index]);
        if (selectionChanged) {
          const primary = next.at(-1);
          picked.clear();
          for (const selected of next) if (selected !== primary) picked.add(selected);
          picked.add(primary);
          activeEdge = undefined;
        }
      } else expanded.add(id);
      hoveredEdge = undefined;
      focusBox = lastToggled = id;
      refresh();
      if (selectionChanged) onSelection([...picked]);
    }

    function updateHover(id) {
      if (hoveredEdge === id) return;
      stopFlow();
      hoveredEdge = id;
      if (perspective === 'structural') highlightStructural();
      else highlight();
      if (id !== undefined) startFlow(id);
    }

    // The hovered arrow takes its box colour, and its dashes run from the plain end to the arrowhead. A mutual arrow
    // has two heads, so it stays still. The Changes comparison keeps its status colours.
    let flow;
    function startFlow(id) {
      const line = cy.getElementById(id);
      if (!line.length || perspective !== 'structural' && mode === 'changes') return;
      const source = line.source().id();
      const role = perspective === 'structural' && structural?.nodes.find(item => item.id === source);
      const colour = role ? ROLE_COLORS[role.role ?? (role.kind === 'folder' ? 'folder' : 'module')] ?? ROLE_COLORS.module
        : line.data('hue') ?? FOCUS_BLUE;
      line.data('flow', colour);
      line.addClass('unified-flowing');
      canvas.parentElement?.style.setProperty('--unified-accent', colour);
      let timer;
      const still = line.hasClass('unified-bidirectional') || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!still) {
        let offset = 0;
        line.style('line-dash-offset', offset);
        timer = setInterval(() => {
          if (line.removed() || !root.isConnected) stopFlow();
          else line.style('line-dash-offset', offset -= 2);
        }, 50);
      }
      flow = { line, timer };
    }

    function stopFlow() {
      if (!flow) return;
      const { line, timer } = flow;
      flow = undefined;
      if (timer !== undefined) clearInterval(timer);
      canvas.parentElement?.style.setProperty('--unified-accent', '');
      if (line.removed()) return;
      line.removeClass('unified-flowing');
      line.removeStyle('line-dash-offset');
      line.removeData('flow');
    }

    function clearHover() {
      updateHover();
    }

    function initGraph() {
      // The dotted background follows pan and zoom, so the map reads as a sheet being moved.
      const moveDotGrid = () => {
        const step = 24 * Math.max(0.5, Math.min(2, cy.zoom()));
        const { x, y } = cy.pan();
        viewport.style.backgroundSize = `${step}px ${step}px`;
        viewport.style.backgroundPosition = `${x % step}px ${y % step}px`;
      };
      cy = cytoscape({ container: canvas, elements: [], style: graphStyle(root),
        layout: { name: 'preset', fit: false }, minZoom: 0.15, maxZoom: 3,
        autoungrabify: true, autounselectify: true, boxSelectionEnabled: false });
      cy.on('render', () => {
        if (!frameRequest) frameRequest = requestAnimationFrame(() => { frameRequest = undefined; placeOverlays(); moveDotGrid(); });
      });
      cy.on('zoom', updateZoomPercent);
      cy.on('zoom', () => {
        if (perspective !== 'structural') return;
        const zoom = cy.zoom();
        cy.batch(() => cy.edges('.unified-structural-edge').forEach(edge => {
          edge.data('width', structuralRenderWidth(edge.data('base'), zoom));
          edge.data('activeWidth', structuralRenderWidth(2.4, zoom));
        }));
      });
      cy.on('tap', event => {
        if (event.target !== cy) return;
        if (perspective === 'structural') { if (structuralSelected) selectStructural(undefined); }
        else select();
      });
      cy.on('tap', 'node', event => {
        if (perspective === 'structural') selectStructural(event.target.id());
        else select(event.target.id(), event.originalEvent?.ctrlKey || event.originalEvent?.metaKey);
      });
      cy.on('dbltap', 'node', event => {
        if (perspective === 'structural') {
          const sNode = graph.nodes.find(item => item.id === event.target.id());
          if (sNode?.kind === 'file') openAnatomy(sNode.path);
          else if (sNode?.canExpand) toggleStructural(sNode.id);
          return;
        }
        const node = nodes.get(event.target.id());
        if (node?.canExpand && !expanded.has(node.id)) toggle(node.id);
      });
      cy.on('tap', 'edge', event => selectEdge(event.target.id()));
      cy.on('mouseover mouseout', 'node', event => {
        cards.get(event.target.id())?.classList.toggle('unified-card-hover', event.type === 'mouseover');
      });
      cy.on('mousemove', event => {
        const target = event.target;
        updateHover(target.isEdge?.() ? target.id() : undefined);
      });
    }

    function zoom(factor, renderedPosition = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }) {
      if (cy) cy.zoom({ level: cy.zoom() * factor, renderedPosition });
    }

    // The Fit button shows the whole map, but never smaller than three quarters of the readable zoom.
    const wholeMapZoom = readableZoom * 0.75;

    // Collapse every open box; a selection inside one moves to the box that now shows it.
    function collapseAll() {
      contradiction = undefined;
      const previous = [...picked];
      const outer = id => {
        let top;
        for (let node = nodes.get(id); node && node.id !== scope; node = nodes.get(node.parent)) if (expanded.has(node.id)) top = node.id;
        return top ?? id;
      };
      const next = previous.map(outer);
      expanded.clear();
      picked.clear();
      for (const id of next) picked.add(id);
      activeEdge = hoveredEdge = undefined;
      pendingFit = { whole: true };
      refresh();
      if (next.some((id, index) => id !== previous[index])) onSelection([...picked]);
    }

    // Show the level at `level` zoom, centred on `target`, or from the top-left margin when there is nothing to centre on.
    function placeAt(level, target) {
      cy.zoom(level);
      if (!target) {
        const bounds = cy.elements().renderedBoundingBox({ includeLabels: false, includeOverlays: false });
        const margin = 38;
        cy.panBy({ x: (bounds.w <= canvas.clientWidth ? (canvas.clientWidth - bounds.w) / 2 : margin) - bounds.x1,
          y: margin - bounds.y1 });
      } else if (target.hasClass('unified-frame')) {
        const bounds = cardBounds(target.id());
        const header = cardSizes.get(target.id());
        const width = bounds.w <= canvas.clientWidth ? bounds.w : header.width * level;
        cy.panBy({ x: (canvas.clientWidth - width) / 2 - bounds.x1,
          y: (canvas.clientHeight - header.height * level) / 2 - bounds.y1 });
      } else cy.center(target);
    }

    function fit(id, { whole = false } = {}) {
      if (layoutKey !== placedKey || !canvas.clientWidth || !canvas.clientHeight) {
        pendingFit = { id, whole };
        return;
      }
      if (!cy?.nodes().length) return;
      const visibleBox = id => {
        const box = id && cy.getElementById(id);
        if (box?.nonempty()) return box;
      };
      const frame = visibleBox(id);
      const viewport = cy.getFitViewport(frame ?? cy.elements(), 38);
      if (!viewport) return;
      if (frame && perspective === 'structural') {
        // Expanding or collapsing a folder: glide onto it, fitted but never past 1.0 (180 ms).
        cy.stop();
        cy.animate({ zoom: Math.min(viewport.zoom, 1), center: { eles: frame } }, { duration: 180 });
        return;
      }
      if (whole && !frame && viewport.zoom < wholeMapZoom) {
        // The whole map cannot stay legible: show what fits around the selection and offer to open fewer boxes.
        placeAt(wholeMapZoom, visibleBox([...picked].at(-1)) ?? visibleBox(lastToggled));
        flashStatus('The whole map is too large to read at once. Showing what fits.',
          expanded.size ? { label: 'Collapse all', run: collapseAll } : undefined);
        return;
      }
      // One box never fills the canvas: a collapsed card is centred at the readable zoom, an open frame at 1.0 at most.
      if (frame) {
        const cap = frame.hasClass('unified-frame') ? 1 : readableZoom;
        if (viewport.zoom > cap) {
          placeAt(cap, frame);
          return;
        }
      }
      // A few boxes never fill the canvas at giant size: the whole map stops at 1.0, centred.
      if (!frame && viewport.zoom > 1) {
        placeAt(1);
        return;
      }
      // Opening a level uses the same fit threshold as the toolbar, with the readable view as its fallback.
      if ((!frame && viewport.zoom >= wholeMapZoom) || viewport.zoom >= readableZoom || readableZoom / viewport.zoom < 1.15) {
        cy.viewport(aboveTour(frame ?? cy.elements()) ?? viewport);
        return;
      }
      placeAt(readableZoom, frame ?? visibleBox([...picked].at(-1)) ?? visibleBox(lastToggled));
    }

    // While the tour card floats over the bottom of the map, fit into the area above it so no box hides under it.
    function tourInset() {
      if (guide.hidden || !guide.isConnected) return 0;
      const card = guide.getBoundingClientRect(), area = canvas.getBoundingClientRect();
      return card.height ? Math.max(0, area.bottom - card.top + 8) : 0;
    }
    function aboveTour(elements) {
      const inset = tourInset();
      if (!inset) return undefined;
      const pad = 38, box = elements.boundingBox();
      const width = canvas.clientWidth - 2 * pad, height = canvas.clientHeight - inset - 2 * pad;
      if (width <= 0 || height <= 0 || !box.w || !box.h) return undefined;
      const zoom = Math.min(width / box.w, height / box.h, readableZoom);
      if (zoom < wholeMapZoom) return undefined;
      return { zoom, pan: { x: (canvas.clientWidth - box.w * zoom) / 2 - box.x1 * zoom, y: pad - box.y1 * zoom } };
    }

    function applyPendingFit() {
      if (!pendingFit || !cy?.nodes().length) return;
      const { id, whole } = pendingFit;
      pendingFit = undefined;
      fit(id, { whole });
    }

    function card(node, cardSize, measuring = false) {
      const entry = element('div', `unified-card${node.expanded ? ' unified-frame' : ''}${node.id === outside ? ' unified-outside' : ''}`);
      entry.dataset.node = node.id;
      entry.dataset.kind = boxKinds.includes(node.kind) ? node.kind : 'other';
      const { kind, counts, badges, strip, lines, height, role } = cardSize;
      if (!measuring) entry.style.height = `${height}px`;
      const text = element('div', 'unified-card-copy');
      const heading = element('div', 'unified-card-heading');
      const label = visibleTitles.get(node.id);
      const boxLabel = label ?? node.title;
      const title = button(lines.join('\n'), event => select(node.id, event.ctrlKey || event.metaKey), 'unified-box-title');
      title.title = label;
      title.setAttribute('aria-label', [label, changeLabels[node.change?.status], ...badges.map(([badge]) => badge),
        strip.label].filter(Boolean).join(' · '));
      title.addEventListener('dblclick', () => {
        if (node.canExpand && !node.expanded) toggle(node.id);
        else if (canFlow(node)) openFlow({ box: node.id });
      });
      heading.append(title);
      if (kind) heading.append(element('span', 'unified-kind', kind));
      const boxHealth = healthOn && !measuring ? healthBox(health, node.id) : undefined;
      if (boxHealth && Number.isFinite(boxHealth.score) && boxHealth.score < 80) {
        const tip = mainFindingText(health, node.files ?? [], boxHealth.counts, boxHealth.score);
        const flag = healthFlag(boxHealth.score, `Health ${boxHealth.score}/100 · ${tip}`);
        if (flag) heading.append(flag);
      }
      text.append(heading);
      if (role) {
        const line = element('span', 'unified-role', role);
        line.title = 'Written by an AI from the cited facts. The title above comes from the code.';
        text.append(line);
      }
      const summary = element('div', 'unified-count');
      const metadata = element('span', '', counts);
      for (const [label, className] of badges) {
        if (metadata.childNodes.length) metadata.append(' · ');
        const contradictedCount = className.includes('unified-doc-contradicted') ? boxDocumentCounts[node.id]?.contradicted ?? 0 : 0;
        const chip = contradictedCount ? button(label, event => { event?.stopPropagation?.(); showContradictions(node.id); }, className) :
          element('span', className, label);
        if (contradictedCount) chip.setAttribute('aria-label', contradictedLabel(contradictedCount, boxLabel));
        if (className.includes('unified-module-id')) {
          const { doc, line } = docStructure.byBox[node.id].catalog;
          chip.title = `${doc}:${line}`;
        }
        metadata.append(chip);
      }
      summary.append(metadata);
      text.append(summary);
      if (node.expanded || node.id === outside) {
        const areas = node.expanded ? `${areaCount(node.children.length)} from static analysis · calls, renders or references` : '';
        text.append(element('span', 'unified-frame-caption', [node.id === outside ? outsideCaption : '', areas]
          .filter(Boolean).join(' · ')));
      }
      entry.append(text);
      if (node.canExpand) {
        const buttons = element('div', 'unified-card-tools');
        if (node.expanded) {
          buttons.append(icon('i', `Inspect ${label}`, () => select(node.id)),
            icon('⌖', `Fit to ${label}`, () => fit(node.id)),
            icon('↗', `Open ${label} as root`, () => openScope(node.id)));
        }
        const expand = icon(node.expanded ? '−' : '+', `${node.expanded ? 'Collapse' : 'Expand'} ${label}`,
          event => { event.stopPropagation(); toggle(node.id); }, 'unified-icon unified-expand');
        expand.setAttribute('aria-expanded', String(node.expanded));
        buttons.append(expand);
        entry.append(buttons);
      } else if (canFlow(node)) {
        // A leaf opens one level more: its files, drawn as a call flow.
        const buttons = element('div', 'unified-card-tools');
        buttons.append(icon('+', `Open the files of ${label}`, event => { event?.stopPropagation?.(); openFlow({ box: node.id }); },
          'unified-icon unified-expand'));
        entry.append(buttons);
      }
      return entry;
    }

    // The layer most of a box's files belong to, or undefined when no layer holds at least half of them.
    function boxLayer(id) {
      if (!layers) return undefined;
      const files = nodes.get(id)?.files ?? [];
      const votes = new Map();
      for (const file of files) {
        const layer = layers.byFile[file];
        if (layer) votes.set(layer, (votes.get(layer) ?? 0) + 1);
      }
      const [winner, count] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [];
      return winner && count * 2 >= files.length ? winner : undefined;
    }
    function layerPartition(graph) {
      if (!layers || perspective !== 'semantic' || model?.comparison) return undefined;
      const order = new Map(layers.bands.map((band, index) => [band.id, index]));
      const partition = new Map();
      for (const node of graph.nodes) {
        if (node.parent) continue;
        const layer = boxLayer(node.id);
        if (order.has(layer)) partition.set(node.id, order.get(layer));
      }
      return new Set(partition.values()).size >= 2 ? partition : undefined;
    }
    // Soft horizontal lanes behind the Meaning map, one per detected layer, spanning the boxes that mostly hold its files.
    function placeLayerBands() {
      for (const old of overlay.querySelectorAll('.unified-layer-band')) old.remove();
      if (!layers || perspective !== 'semantic' || model?.comparison || flowAt || traceAt) return;
      const spans = new Map();
      for (const [id] of cards) {
        const winner = boxLayer(id);
        if (!winner) continue;
        const box = cy.getElementById(id).renderedBoundingBox({ includeLabels: false, includeOverlays: false });
        const span = spans.get(winner) ?? { y1: Infinity, y2: -Infinity };
        span.y1 = Math.min(span.y1, box.y1);
        span.y2 = Math.max(span.y2, box.y2);
        spans.set(winner, span);
      }
      const pad = 14;
      for (const band of [...layers.bands].reverse()) {
        const span = spans.get(band.id);
        if (!span || !Number.isFinite(span.y1)) continue;
        const lane = element('div', 'unified-layer-band');
        lane.dataset.layer = band.id;
        lane.setAttribute('aria-hidden', 'true');
        lane.style.top = `${span.y1 - pad}px`;
        lane.style.height = `${span.y2 - span.y1 + 2 * pad}px`;
        lane.append(element('span', 'unified-layer-label', band.label));
        overlay.prepend(lane);
      }
    }

    function placeOverlays() {
      if (!cy) return;
      const scale = cy.zoom();
      overlay.style.setProperty('--unified-badge-scale', Math.min(1, scale));
      const boxes = [];
      const bands = [];
      for (const [id, el] of cards) {
        const box = cy.getElementById(id).renderedBoundingBox({ includeLabels: false, includeOverlays: false });
        el.style.transform = `translate(${box.x1}px, ${box.y1}px) scale(${scale})`;
        el.style.width = `${box.w / scale}px`;
        el.style.setProperty('--unified-box-height', `${box.h / scale}px`);
        boxes.push(box);
        // A frame's header row holds the title and the i, fit, open and collapse tools; badges keep off it.
        const header = cardSizes.get(id)?.height;
        bands.push(cards.get(id).classList.contains('unified-frame') && header ?
          { x1: box.x1, x2: box.x2, y1: box.y1, y2: box.y1 + header * scale } : box);
      }
      placeLayerBands(scale);
      for (const [id, el] of badges) {
        const line = cy.getElementById(id);
        let p = line.renderedMidpoint();
        const placed = el.classList.contains('unified-structural-pill') ? labelPlaces.get(id) : undefined;
        if (placed) {
          // ELK reserved room for this pill on a straight stretch of the route, clear of every card.
          const zoom = cy.zoom(), pan = cy.pan();
          p = { x: placed.x * zoom + pan.x, y: placed.y * zoom + pan.y };
        } else if (!el.classList.contains('unified-runtime-label')) {
          const route = renderedRoute(cy, line, routes);
          const half = { x: 14 * Math.min(1, scale) + 2, y: 11 * Math.min(1, scale) + 2 };
          p = badgePoint(route, bands, half) ?? p;
        }
        if (Number.isFinite(p?.x) && Number.isFinite(p.y)) {
          el.style.left = p.x + 'px';
          el.style.top = p.y + 'px';
          el.hidden = false;
          if (el.classList.contains('unified-runtime-label')) {
            const halfWidth = el.offsetWidth / 2 + 2;
            const halfHeight = el.offsetHeight / 2 + 2;
            const bounds = { x1: p.x - halfWidth, x2: p.x + halfWidth, y1: p.y - halfHeight, y2: p.y + halfHeight };
            el.hidden = !labelFits(bounds, boxes);
            if (!el.hidden) boxes.push(bounds);
            continue;
          }
          const label = el.querySelector('.unified-edge-label');
          if (label) {
            const inset = 5;
            label.style.setProperty('--unified-label-width', `${Math.max(0, overlay.clientWidth - 2 * inset)}px`);
            const halfWidth = label.offsetWidth / 2;
            const x = Math.max(inset + halfWidth, Math.min(p.x, overlay.clientWidth - inset - halfWidth));
            const halfMarker = el.offsetHeight / 2;
            const above = p.y - halfMarker - inset - label.offsetHeight;
            const y = Math.max(inset, Math.min(above < inset ? p.y + halfMarker + inset : above,
              overlay.clientHeight - inset - label.offsetHeight));
            label.style.marginLeft = `${x - p.x}px`;
            label.style.top = `${y - p.y + halfMarker}px`;
          }
        } else el.hidden = true;
      }
    }

    function highlight() {
      if (!cy) return;
      const emphasized = graph.edges.find(edge => edge.id === (hoveredEdge ?? activeEdge));
      const ends = emphasized ? [emphasized.from, emphasized.to] : [];
      const selection = [...picked];
      const highlightBoxes = !!emphasized || selection.length > 0;
      const focus = id => emphasized ? ends.some(end => isWithin(end, id) || isWithin(id, end)) :
        selection.some(selected => isWithin(id, selected) || isWithin(selected, id));
      const levelZero = !scope && !graph.nodes.some(node => node.expanded);
      const hues = boxHues();
      cy.batch(() => {
        cy.nodes().forEach(node => {
          const id = node.id();
          const dimmed = highlightBoxes && !focus(id);
          paintCard(node, cards.get(id), hues.get(id));
          node.toggleClass('unified-dim', dimmed);
          const card = cards.get(id);
          card?.classList.toggle('unified-dim', dimmed);
          card?.classList.toggle('unified-card-active', emphasized ? ends.includes(id) : picked.has(id));
          card?.querySelector('.unified-box-title')?.setAttribute('aria-pressed', String(picked.has(id)));
        });
        overlay.querySelectorAll('.unified-edge-badge').forEach(el => el.remove());
        badges.clear();
        for (const edge of graph.edges) {
          const active = emphasized ? emphasized.id === edge.id : edge.number !== undefined;
          const line = cy.getElementById(edge.id);
          const hover = edge.id === hoveredEdge;
          const faint = mode === 'changes' && edge.change?.status === 'unchanged' && hoveredEdge === undefined;
          const dim = !active && (hoveredEdge !== undefined || mode !== 'changes' && highlightBoxes);
          line.toggleClass('unified-active', active);
          line.toggleClass('unified-accent-edge', active && mode !== 'changes');
          const hue = edge.bidirectional ? undefined : hues.get(edge.from);
          if (hue) line.data('hue', hue);
          else line.removeData('hue');
          line.toggleClass('unified-hovered', hover);
          line.toggleClass('unified-faint', faint);
          line.toggleClass('unified-hub', edge.hub && !active && !hover && edge.number === undefined);
          line.toggleClass('unified-dim', dim);
          const { number, text, avoidBoxes } = canvasLabel(edge, { emphasized: hover || edge.id === activeEdge, levelZero, titles: visibleTitles });
          if (!line.length || (number === undefined && !text)) continue;
          const badge = element('div', 'unified-edge-badge');
          const marker = element('div', 'unified-edge-marker');
          if (number !== undefined) marker.append(element('span', 'unified-edge-number', number));
          if (avoidBoxes) marker.append(element('span', 'unified-edge-kind', text));
          badge.append(marker);
          badge.classList.toggle('unified-dim', faint || dim);
          badge.classList.toggle('unified-hovered', hover);
          badge.classList.toggle('unified-runtime-label', !!avoidBoxes);
          if (text && !avoidBoxes) badge.append(element('span', 'unified-edge-label', text));
          if (hover && mode !== 'changes') badge.append(element('span', 'unified-edge-note', EDGE_NOTE));
          badge.setAttribute('aria-hidden', 'true');
          overlay.append(badge);
          badges.set(edge.id, badge);
        }
      });
      placeOverlays();
    }


    function mount() {
      if (!root.isConnected || layoutKey !== placedKey) return;
      try {
        draw();
        state.hidden = true;
      } catch (error) {
        console.error('Could not draw the map.', error);
        state.hidden = false;
        state.textContent = 'Could not draw the map. Refresh the map.';
        canvas.removeAttribute('data-layout');
        overlay.replaceChildren();
        cy?.destroy();
        cy = undefined;
        pendingFit ??= {};
      }
    }

    function draw() {
      if (!cy) initGraph();
      const geometryChanged = canvas.dataset.layout !== placedKey;
      const anchor = geometryChanged && focusBox && cardBounds(focusBox);
      const rebuild = geometryChanged || cardsDirty;
      cy.batch(() => {
        if (geometryChanged) cy.elements().remove();
        if (rebuild) {
          overlay.replaceChildren();
          cards.clear();
          for (const node of graph.nodes) {
            const el = card(node, cardSizes.get(node.id));
            cards.set(node.id, el);
            overlay.append(el);
          }
          cardsDirty = false;
        }
        if (geometryChanged) {
          cy.add(graph.nodes.map(node => {
            const p = positions.get(node.id);
            // ELK owns the frame bounds. Cytoscape compound sizing would move them around their children.
            return { group: 'nodes', data: { id: node.id, width: p.width, height: p.height, depth: p.depth },
              classes: [node.id === outside ? 'unified-outside' : '', node.expanded ? 'unified-frame' : ''].join(' ') };
          }));
        }
        const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
        cy.edges().filter(line => {
          const edge = edges.get(line.id());
          return !edge || line.source().id() !== edge.from || line.target().id() !== edge.to;
        }).remove();
        cy.add(graph.edges.filter(edge => cy.getElementById(edge.id).empty()).map(edge => ({
          group: 'edges', data: { id: edge.id, source: edge.from, target: edge.to, width: edgeWidth(edge) }
        })));
        for (const edge of graph.edges) {
          const line = cy.getElementById(edge.id);
          line.data('width', edgeWidth(edge));
          line.toggleClass('unified-bidirectional', edge.bidirectional);
          for (const flowKind of Object.keys(flowKinds)) line.toggleClass('unified-kind-' + flowKind, edge.kind === flowKind);
          // The arrow takes the colour of the box it leaves, so the flow reads from its source.
          const sourceKind = boxKinds.includes(nodes.get(edge.from)?.kind) ? nodes.get(edge.from).kind : 'other';
          for (const kind of [...boxKinds, 'other']) line.toggleClass('unified-from-' + kind, kind === sourceKind);
          const kind = edgeKind(edge);
          for (const [name, label] of [...Object.entries(relationKinds), ['inferred', 'inferred']]) {
            line.toggleClass('unified-' + name, kind === label);
          }
        }
        for (const status of Object.keys(changeLabels)) {
          for (const node of graph.nodes) cy.getElementById(node.id).toggleClass('change-' + status, node.change?.status === status);
          for (const edge of graph.edges) cy.getElementById(edge.id).toggleClass('change-' + status, edge.change?.status === status);
        }
      });
      if (geometryChanged) {
        cy.layout({ name: 'preset', fit: false, positions: node => positions.get(node.id()) }).run();
        canvas.dataset.layout = placedKey;
      }
      cy.batch(() => routeEdges(cy, routes));
      if (anchor) {
        const after = cardBounds(focusBox);
        if (after) cy.panBy({ x: anchor.x1 - after.x1, y: anchor.y1 - after.y1 });
      }
      applyPendingFit();
      if (geometryChanged && expanded.has(focusBox)) revealExpandedFrame(focusBox);
      const target = centreBox && cy.getElementById(centreBox);
      if (target && !target.empty()) cy.center(target);
      centreBox = undefined;
      highlight();
      if (focusBox) {
        cards.get(focusBox)?.querySelector('.unified-expand')?.focus({ preventScroll: true });
        focusBox = undefined;
      }
    }

    function cardBounds(id) {
      const node = cy.getElementById(id);
      if (node.nonempty()) return node.renderedBoundingBox({ includeLabels: false, includeOverlays: false });
    }

    function revealExpandedFrame(id) {
      const width = canvas.clientWidth, height = canvas.clientHeight;
      let bounds = cardBounds(id);
      if (!bounds || !width || !height) return;
      const scale = Math.min(width / bounds.w, height / bounds.h);
      if (scale < 1) {
        cy.zoom({ level: Math.max(readableZoom, cy.zoom() * scale),
          renderedPosition: { x: bounds.x1, y: bounds.y1 } });
        bounds = cardBounds(id);
      }
      const { x1, y1, w, h } = bounds;
      const fits = w <= width + 0.01 && h <= height + 0.01;
      const x = fits ? Math.min(Math.max(x1, 0), Math.max(0, width - w)) : 0;
      const y = fits ? Math.min(Math.max(y1, 0), Math.max(0, height - h)) : 0;
      cy.panBy({ x: x - x1, y: y - y1 });
    }

    function canvasAspectRatio() {
      return Math.max(0.5, Math.round(4 * canvas.clientWidth / Math.max(1, canvas.clientHeight)) / 4);
    }

    function refresh(updateInspector = true) {
      if (!root.isConnected || !scoped) return;
      publishViewState();
      const canStructural = Boolean(structural && !model?.comparison);
      perspectiveGroup.hidden = !canStructural || Boolean(traceAt);
      const isMeaning = perspective === 'semantic';
      updateFeaturesRailState();
      perspectiveSwitch.setAttribute('aria-checked', String(isMeaning));
      perspectiveSwitch.classList.toggle('is-meaning', isMeaning);
      switchLeft.classList.toggle('is-active', !isMeaning);
      switchRight.classList.toggle('is-active', isMeaning);
      switchMode.textContent = isMeaning ? 'Meaning' : 'Structure';
      traceSearch.disabled = !(callGraph?.methods?.length && !model?.comparison);
      if (traceSearch.disabled && !tracePicker.hidden) { tracePickerOpen = false; tracePicker.hidden = true; }
      legendChips.replaceChildren();
      menu.value = mode;
      leadLine.textContent = leadText;
      leadLine.hidden = !(leadText && isMeaning && !traceAt && !anatomyAt && !flowAt && !model?.comparison);
      if (traceAt) {
        drawTrace(updateInspector);
        return;
      }
      if (anatomyAt && perspective === 'structural' && canStructural) {
        drawAnatomy(updateInspector);
        return;
      }
      if (perspective === 'structural' && canStructural) {
        refreshStructural(updateInspector);
        return;
      }
      modeLabel.hidden = false;
      if (flowAt) {
        drawFlow(updateInspector);
        return;
      }
      if (!flowArea.hidden) {
        flowArea.hidden = true;
        flowArea.replaceChildren();
        canvas.hidden = overlay.hidden = false;
        menu.disabled = false;
        for (const control of zoomButtons.children) control.disabled = false;
        explainBar.hidden = false;
        cardsDirty = true;
      }
      const primary = [...picked].at(-1);
      if (picked.size || scope) ensureJourneys();
      const keepKey = JSON.stringify([...picked].sort());
      if (drawnFrom !== scoped || drawnKeep !== keepKey) {
        drawnModel = UnifiedModel.capLevels ? UnifiedModel.capLevels(scoped, { keep: [...picked] }) : scoped;
        drawnFrom = scoped;
        drawnKeep = keepKey;
      }
      graph = mapGraph(drawnModel, { expanded, selected: primary, selectedIds: [...picked], mode, references: showReferences },
        UnifiedModel.visibleGraph);
      // A busy level in Focused mode with nothing selected keeps its key arrows: every runtime flow (HTTP, database, LLM…),
      // then each box's strongest outgoing call, then the strongest remaining calls, up to KEY_ARROWS. Selecting a box
      // or choosing Arrows: All shows every arrow.
      const allArrows = graph.edges.length;
      if (mode === 'focused' && !primary && allArrows > KEY_ARROWS) {
        const strength = edge => edge.count ?? 1;
        const runtime = graph.edges.filter(edge => edge.kind !== 'calls' && edge.kind !== 'inferred');
        const calls = graph.edges.filter(edge => !runtime.includes(edge)).sort((a, b) => strength(b) - strength(a));
        const kept = new Set(runtime);
        const firstOut = new Set();
        for (const edge of calls) if (!firstOut.has(edge.from) && kept.size < KEY_ARROWS) { firstOut.add(edge.from); kept.add(edge); }
        for (const edge of calls) if (kept.size < KEY_ARROWS) kept.add(edge);
        graph = { ...graph, edges: graph.edges.filter(edge => kept.has(edge)) };
      }
      arrowNote.hidden = graph.edges.length === allArrows;
      arrowNote.textContent = arrowNote.hidden ? '' : `Showing the ${graph.edges.length} key arrows of ${allArrows}. ` +
        'Select a box for its own arrows, or choose Arrows: All.';
      references.disabled = mode === 'all' || mode === 'changes';
      references.setAttribute('aria-pressed', String(references.disabled || showReferences));
      const weaker = graph.hiddenEdges.length;
      const hiddenRelations = `${weaker} weaker relation${weaker === 1 ? '' : 's'} hidden`;
      const referenceReason = mode === 'all' ? 'All arrows already includes references.' :
        mode === 'changes' ? 'Changes mode shows only changed relations.' : '';
      references.title = [referenceReason || (weaker ? 'References adds weaker links' : 'References'),
        weaker ? hiddenRelations : ''].filter(Boolean).join(' · ');
      references.setAttribute('aria-label', weaker ? `References · ${hiddenRelations}` : 'References');
      referenceCount.hidden = !weaker;
      referenceCount.textContent = weaker ? String(weaker) : '';
      visibleTitles = boxTitles(graph.nodes, nodes);
      paintHealthToggle();
      const levelHealth = health && healthOn ? (scope ? healthBox(health, scope) : health) : undefined;
      const delta = model.comparison && compareScores(compareHealth);
      paintGlanceBadge(glanceBadge, { levelHealth, delta, readiness });
      const shownKinds = legendCounts(graph);
      const kindCounts = new Map();
      for (const node of graph.nodes) kindCounts.set(node.kind || 'other', (kindCounts.get(node.kind || 'other') ?? 0) + 1);
      paintLegendChips([...kindCounts].map(([kind, count]) => [kind, count, `var(--unified-kind-${kind}, var(--unified-kind-other))`]));
      viewCounts.boxes.textContent = shownKinds.boxes || 'None';
      viewCounts.arrows.textContent = shownKinds.arrows || 'None';
      if (step >= 0) updateTourCopy();
      if (!graph.edges.some(edge => edge.id === activeEdge)) activeEdge = undefined;
      if (!graph.edges.some(edge => edge.id === hoveredEdge)) hoveredEdge = undefined;
      const currentComparisonId = model.comparison ? comparisonId : undefined;
      if (updateInspector) {
        renderBreadcrumb();
        renderExplainBar();
        const currentDocStructureRevision = docStructureRevision;
        for (const el of cards.values()) el.classList.remove('unified-explain-hit');
        clearSteps();
        renderUnifiedInspector(panel, { model, intent, explain: explainView(), answer,
          dismissAnswer: () => { answer = undefined; refresh(); }, contradiction, closeContradiction, intentError, intentNote, nodes, graph, selected: primary,
          scope, openScope, roleNames: roleLabels(),
          journeys: journeyReply(), journey: activeJourney, openJourney, closeJourney,
          edgeSelection: activeEdge, select, selectEdge, docStructure, docStructureNote,
          runtimeBuild, overview, health, compareHealth, readiness, moreBoxes: drawnModel.more ?? [],
          features, onOpenFeature: openFeature, insights,
          openCode: (file, line, side) => send('unified-open-code', evidencePayload(file, line, side, currentComparisonId)),
          openDocStructure: (file, line) => send('unified-open-doc-structure',
            { file, line, docStructureRevision: currentDocStructureRevision }),
          openDocument: claimId => send('unified-open-doc', { claimId }), extractClaims: () => send('extract-claims') });
      }
      if (!graph.nodes.length) {
        layoutKey = placedKey = undefined;
        packingRatio = undefined;
        measuringKey = undefined;
        measuringCards.clear();
        measureResize.disconnect();
        measuringArea.replaceChildren();
        cy?.elements().remove();
        overlay.replaceChildren();
        cards.clear();
        badges.clear();
        canvas.removeAttribute('data-layout');
        state.hidden = false;
        const reasons = Object.keys(model.coverage?.not_analyzed_by_reason ?? {}).map(reason => reason.replace(/^not analysed: /, ''));
        state.textContent = !scope && !model.nodes.length && reasons.length ?
          `No supported source files to group (only ${reasons.join(', ')})` :
          'The analysis contains no boxes for this scope. Return to the repository or analyze it again.';
        return;
      }
      const style = getComputedStyle(root);
      const mono = style.getPropertyValue('--mono').trim();
      const fonts = { title: `600 ${titleFontSize}px ${style.fontFamily}`, kind: `10px ${mono}`, counts: `11.5px ${style.fontFamily}` };
      const moduleId = node => docStructure?.byBox[node.id]?.catalog?.id;
      // Proof on a collapsed box counts its parts too, or a tested service would look untested at level 0.
      const subtreeTests = new Map();
      for (const item of model.nodes) {
        const own = item.testFiles?.filter(test => test.primary).length ?? 0;
        if (!own) continue;
        for (let at = item; at; at = nodes.get(at.parent)) subtreeTests.set(at.id, (subtreeTests.get(at.id) ?? 0) + own);
      }
      const markInputs = node => ({ documented: Boolean(docStructure?.byBox[node.id]?.catalog || docStructure?.byBox[node.id]?.readme ||
          docStructure?.byBox[node.id]?.mentions?.length),
        outsideRunning: isWithin(node.id, outside), subtreeTests: subtreeTests.get(node.id) ?? 0 });
      const roles = roleLabels();
      const formatKey = JSON.stringify([fonts, graph.nodes.map(node =>
        [node.id, roles.get(node.id), node.parent, visibleTitles.get(node.id), node.source, node.kind, node.canExpand, node.expanded,
          node.files.length, node.children.length, node.change?.status, boxDocumentCounts[node.id], moduleId(node),
          node.testFiles?.filter(test => test.primary).length, markInputs(node).documented, markInputs(node).outsideRunning,
          markInputs(node).subtreeTests, canFlow(node)])]);
      if (measuringKey !== formatKey) {
        measuringKey = formatKey;
        measureResize.disconnect();
        measuringCards = new Map(graph.nodes.map(node => {
          const format = measureCard({ ...node, canExpand: node.canExpand || canFlow(node), title: visibleTitles.get(node.id),
            documentCounts: boxDocumentCounts[node.id], moduleId: moduleId(node), role: roles.get(node.id), ...markInputs(node) }, (text, part) => {
            measure.font = fonts[part];
            return measure.measureText(text).width;
          });
          const probe = card(node, format, true);
          return [node.id, { probe, format }];
        }));
        measuringArea.replaceChildren(...[...measuringCards.values()].map(({ probe }) => probe));
        for (const { probe } of measuringCards.values()) measureResize.observe(probe, { box: 'border-box' });
      }
      const sizes = new Map([...measuringCards].map(([id, { probe, format }]) =>
        [id, measuredCardSize(format, probe.getBoundingClientRect())]));
      // Use every visible connection so edge mode and selection leave positions alone.
      const expansion = JSON.stringify([...expanded].sort());
      if (layoutModel !== drawnModel || layoutExpansion !== expansion) {
        layoutGraph = mapGraph(drawnModel, { expanded, mode: 'all', layout: true }, UnifiedModel.visibleGraph);
        layoutModel = drawnModel;
        layoutExpansion = expansion;
      }
      packingRatio = hasIndependentRoots(layoutGraph) ? canvasAspectRatio() : undefined;
      const topology = [layoutGraph.nodes.map(node => node.id), layoutGraph.edges.map(edge => [edge.id, edge.from, edge.to])];
      const key = JSON.stringify([formatKey, [...sizes.values()].map(({ width, height }) => [width, height]),
        topology, packingRatio, [...(layerPartition(layoutGraph) ?? [])]]);
      if (layoutKey === key && layoutPending) return;
      if (placedKey === key) {
        layoutKey = key;
        if (updateInspector || !state.hidden) mount();
        return;
      }
      layoutKey = key;
      state.hidden = false;
      state.textContent = 'Arranging the architecture map…';
      if (typeof ELK !== 'function' || typeof cytoscape !== 'function') {
        state.textContent = 'Map layout libraries could not load. Reload the map or reinstall the extension.';
        return;
      }
      const graphToArrange = layoutGraph;
      const ratio = packingRatio;
      const partition = layerPartition(graphToArrange);
      const pending = Promise.resolve().then(() => {
        elk ??= new ELK();
        return arrangeGraph(elk, graphToArrange, sizes, ratio, partition ? { partition } : {});
      });
      layoutPending = pending;
      pending.then(placement => {
        if (layoutPending !== pending) return;
        layoutPending = undefined;
        if (layoutKey !== key) return;
        ({ positions, routes } = placement);
        labelPlaces = new Map();
        cardSizes = sizes;
        placedKey = key;
        mount();
      }, () => {
        if (layoutPending !== pending) return;
        layoutPending = undefined;
        if (layoutKey !== key) return;
        placedKey = undefined;
        state.hidden = false;
        state.textContent = 'Could not arrange this graph. Collapse a frame, switch scope, or refresh the analysis and try again.';
      });
    }

    function placeChangeKey() {
      // The change colours only mean something while comparing; without a comparison the row is noise.
      changeRow.hidden = !model?.comparison;
      const parent = model?.comparison && !legendOpen ? legend : changeRow;
      if (changeKey.parentElement !== parent) parent.append(changeKey);
    }

    function renderCompareControls() {
      const sides = model?.comparison;
      swap.hidden = stop.hidden = legend.hidden = !sides;
      compare.disabled = swap.disabled = compareStatus?.state === 'running';
      compare.title = compare.disabled ? 'An architecture comparison is in progress.' : compare.textContent;
      swap.title = swap.disabled ? compare.title : swap.textContent;
      stop.title = stop.textContent;
      compareNotice.hidden = !compareStatus?.message;
      compareNotice.textContent = compareStatus?.message ?? '';
      compareNotice.setAttribute('role', compareStatus?.state === 'error' ? 'alert' : 'status');
      if (sides) {
        const names = element('div', 'unified-compare-sides');
        for (const role of ['base', 'head']) {
          const runtime = runtimeLabels[model.runtimeComparison?.[role]];
          names.append(element('span', '', [role === 'base' ? 'Base' : 'Head', sides[role], runtime].filter(Boolean).join(' · ')));
        }
        // Say in one sentence what this view is, which side is which, and what the two buttons do.
        const changed = model.nodes.filter(node => node.change && node.change.status && node.change.status !== 'unchanged').length;
        legend.replaceChildren(element('p', 'unified-compare-explain',
          `Comparing ${sides.base} (before) with ${sides.head} (after). ` +
          (changed ? `${changed} ${changed === 1 ? 'box differs' : 'boxes differ'}: green added, amber changed, red removed; unchanged boxes stay plain. `
            : 'No box differs at this level; open a box with + to look deeper. ') +
          'Swap flips before and after. Stop comparing goes back to your working copy.'), names);
        if (comparisonKind === 'git') {
          const loss = model.comparison?.safeModeLoss;
          legend.append(element('p', 'unified-compare-safe-mode',
            'Branch analyses use safe mode: project tooling is not run, so fewer TypeScript calls are resolved.' +
            (loss?.arrows ? ` Here ${loss.arrows} ${loss.arrows === 1 ? 'arrow' : 'arrows'} of the normal map ` +
              `${loss.arrows === 1 ? 'is' : 'are'} not resolved` +
              (loss.examples?.length ? ` (for example ${loss.examples.join(', ')}).` : '.') : '')));
        }
      }
      placeChangeKey();
      menu.value = mode;
      paintMore();
    }

    let renderError;
    function render(container, { building = false } = {}) {
      renderError?.remove();
      renderError = undefined;
      try {
        renderCompareControls();
        if (!model) {
          if (status) {
            const notice = element('div', status.missing ? 'unified-fallback unified-first-run' : 'unified-fallback');
            const message = element(status.missing ? 'h2' : 'p', '', status.reason);
            if (status.missing) notice.setAttribute('aria-live', 'polite');
            else message.setAttribute('role', 'status');
            notice.append(message);
            if (status.missing) {
              const symbol = element('span', 'unified-first-run-icon');
              symbol.setAttribute('aria-hidden', 'true');
              notice.prepend(symbol);
              const steps = element('ol', 'unified-first-run-steps');
              for (const text of ['Reads the code on this computer, without AI', 'Groups it into boxes and labels what flows between them',
                'Shows the map']) steps.append(element('li', '', text));
              const next = element('div', 'unified-first-run-next');
              next.append(element('h3', '', 'What happens'), steps);
              notice.append(element('p', 'unified-fallback-detail',
                'Runs on this computer without AI.'),
              button('Analyze repository', () => send('unified-analyze'), 'button primary'), next);
            }
            notice.append(compareNotice);
            container.append(notice);
          }
          return false;
        }
        runtimeBuild = !imported && !model.comparison && !model.nodes.some(node => node.source === 'runtime') ? {
          build: () => send('build-system'), building, modelBuilt: !!focusBinding?.modelFingerprint
        } : undefined;
        runtimeLegend.hidden = true;
        runtimeLegend.replaceChildren();
        runtimeBuildAction = runtimeBuild?.build;
        paintMore();
        runtimeAction.disabled = !!runtimeBuild?.building;
        runtimeAction.textContent = runtimeBuild?.building ? 'Adding the running system view…' : 'Add the running system view (apps, services, databases)';
        if (compareNotice.parentElement !== root) root.insertBefore(compareNotice, workspace);
        const reattached = root.parentElement !== container;
        if (reattached) container.append(root);
        if (reattached && cy) {
          cy.resize();
          cy.style().fromJson(graphStyle(root)).update();
        }
        setScoped();
        refresh();
        maybeStartTour();
        return true;
      } catch (error) {
        console.error('Could not display the architecture map.', error);
        root.remove();
        renderError = element('div', 'unified-fallback');
        const detail = error?.message || String(error);
        const message = element('p', '', `Could not display the architecture map. ${detail}`);
        message.setAttribute('role', 'alert');
        renderError.append(message);
        container.append(renderError);
        return true;
      }
    }

    function receive(message) {
      if (message.type === 'unified-anatomy-docs') {
        if (typeof message.file !== 'string' || !message.docs || typeof message.docs !== 'object' || Array.isArray(message.docs)) return;
        anatomyDocs.set(message.file, message.docs);
        if (anatomyAt?.file === message.file) refresh();
        return;
      }
      if (message.type === 'unified-show-feature') {
        showFeatureAt(message);
        return;
      }
      if (message.type === 'unified-tour-seen') {
        tourSeen = true;
        return;
      }
      if (message.type === 'agent-focus' && message.target) return focusAgentTarget(message.target, message.note);
      if (message.type === 'agent-focus') {
        const target = agentFocusTarget(message, nodes, focusBinding);
        if (!model || !target) return false;
        for (const id of target.ancestors) expanded.add(id);
        centreBox = target.id;
        select(target.id);
        // The other boxes of the answer join the selection; the first stays primary.
        const others = agentFocusNodes(message.focus, nodes).filter(id => id !== target.id &&
          (!scope || (id !== scope && isWithin(id, scope))));
        if (others.length) {
          for (const id of others) {
            for (let parent = nodes.get(nodes.get(id).parent); parent && parent.id !== scope; parent = nodes.get(parent.parent)) {
              expanded.add(parent.id);
            }
          }
          picked.clear();
          for (const id of others) picked.add(id);
          picked.add(target.id);
          refresh();
          onSelection([...picked]);
        }
        const { focus } = message;
        const text = [focus.summary, ...(focus.notes ?? [])].filter(item => typeof item === 'string' && item.trim());
        contradiction = undefined;
        answer = text.length || focus.title ? {
          title: typeof focus.title === 'string' ? focus.title : undefined, text,
          engine: typeof focus.engine === 'string' ? focus.engine : undefined,
          grounded: Object.hasOwn(focus, 'analysisFingerprint'),
          boxes: agentFocusNodes(focus, nodes), binding: { ...focusBinding }
        } : undefined;
        redraw();
        return true;
      }
      if (message.type === 'unified-update-status') {
        if (typeof message.text === 'string') flashStatus(message.text.slice(0, 120), undefined, 6000);
        return;
      }
      if (message.type === 'unified-compare-status') {
        compareStatus = message;
      } else if (message.type === 'unified-explain-status') {
        explainState = message.state === 'idle' ? undefined : { state: message.state, key: message.key, message: message.message,
          agent: message.agent, startedAt: message.startedAt };
      } else if (message.type === 'unified-explain') {
        explainState = undefined;
        explainResults.delete(message.key);
        explainResults.set(message.key, message);
        if (explainResults.size > 20) explainResults.delete(explainResults.keys().next().value);
      } else if (message.type === 'unified-journeys') {
        const { fingerprint } = message;
        const key = JSON.stringify([fingerprint?.analysisFingerprint, fingerprint?.modelFingerprint]);
        journeyReplies.delete(key);
        journeyReplies.set(key, message.dataJourneys && typeof message.dataJourneys === 'object' && !message.error ?
          { data: message.dataJourneys } : { error: String(message.error || 'Data journeys are unavailable.') });
        if (journeyReplies.size > 5) journeyReplies.delete(journeyReplies.keys().next().value);
        if (activeJourney && !journeyReply()?.data?.endpoints?.some(item => item?.id === activeJourney.id)) {
          activeJourney = journeySaved = undefined;
        }
      } else if (message.type === 'unified') {
        if (message.tourSeen === true) tourSeen = true;
        else if (message.tourSeen === false && tourSeen === null) tourSeen = false;
        if ((message.model.comparison || model?.comparison) &&
            (message.comparisonId === undefined || message.comparisonId !== comparisonId)) {
          if (picked.size) onSelection([]);
          picked.clear();
          expanded.clear();
          focusBox = centreBox = lastToggled = undefined;
          scope = activeEdge = hoveredEdge = flowAt = flowPick = undefined;
          pendingFit = {};
        }
        if (message.model.comparison && !model?.comparison) mode = 'changes';
        if (!message.model.comparison && mode === 'changes') mode = 'focused';
        model = message.model;
        const sent = message.health && typeof message.health === 'object' ? message.health : null;
        health = sent && !model.comparison ? sent : null;
        compareHealth = sent && model.comparison ? sent : null;
        const sentReadiness = message.readiness && typeof message.readiness === 'object' && Array.isArray(message.readiness.layers) ? message.readiness : null;
        readiness = sentReadiness && !model.comparison ? sentReadiness : null;
        const sentStructural = message.structural && typeof message.structural === 'object' && Array.isArray(message.structural.nodes) ? message.structural : null;
        structural = sentStructural && !model.comparison ? sentStructural : null;
        if (!structural) {
          structuralExpanded.clear();
          structuralSelected = undefined;
          if (perspective === 'structural') perspective = 'semantic';
        } else {
          const validIds = new Set(structural.nodes.map(n => n.id));
          for (const id of structuralExpanded) if (!validIds.has(id)) structuralExpanded.delete(id);
          if (structuralSelected && !validIds.has(structuralSelected)) structuralSelected = undefined;
        }
        structureSource = typeof message.structureSource === 'string' ? message.structureSource : undefined;
        overview = message.overview ?? model.overview;
        ({ intent, intentError, intentNote, comparisonId, comparisonKind, imported } = message);
        ({ docStructure, docStructureNote, docStructureRevision } = message);
        focusBinding = model.comparison ? undefined : {
          analysisFingerprint: message.analysisFingerprint, modelFingerprint: message.modelFingerprint
        };
        if (answer && (!focusBinding || answer.binding.analysisFingerprint !== focusBinding.analysisFingerprint ||
            answer.binding.modelFingerprint !== focusBinding.modelFingerprint)) answer = undefined;
        if (activeJourney && !journeyReply()?.data?.endpoints?.some(item => item?.id === activeJourney.id)) {
          activeJourney = journeySaved = undefined;
        }
        boxDocumentCounts = documentCounts(intent);
        status = undefined;
        const previousNodes = nodes;
        nodes = new Map(model.nodes.map(node => [node.id, node]));
        // The nearest box of the last map that this map still has (and that can open, when asked).
        const nearest = (id, opens = () => true) => {
          for (let node = previousNodes.get(id); node; node = previousNodes.get(node.parent)) {
            if (nodes.has(node.id) && opens(nodes.get(node.id))) return node.id;
          }
        };
        const sentFlows = message.flows && typeof message.flows === 'object' && Array.isArray(message.flows.entries) ? message.flows : null;
        flows = model.comparison ? null : sentFlows;
        callGraph = flows ? message.callGraph : null;
        insights = Array.isArray(message.insights) && !model.comparison ? message.insights : [];
        leadText = typeof message.lead === 'string' && !model.comparison ? message.lead.trim() : '';
        layers = message.layers && typeof message.layers === 'object' && Array.isArray(message.layers.bands) && message.layers.byFile &&
          !model.comparison ? message.layers : null;
        anatomyExtras = message.anatomy && typeof message.anatomy === 'object' && !Array.isArray(message.anatomy) && !model.comparison ? message.anatomy : {};
        if (anatomyAt && (!structural || !callGraph)) anatomyAt = anatomyPick = undefined;
        hasFeaturesPayload = Array.isArray(message.features) && !model.comparison;
        features = hasFeaturesPayload ? message.features : [];
        if (traceAt && (!callGraph || !callGraph.methods?.some(m => m[0] === traceAt.symbolId))) {
          traceAt = tracePick = traceHighlightSymbol = undefined;
        }
        renderFeaturesRail();
        flowData = flows ? UnifiedModel.flowSource?.(model, callGraph) : undefined;
        let flowFallback;
        if (flowAt && !canFlow(nodes.get(flowAt.box))) {
          flowFallback = nearest(flowAt.box);
          flowAt = flowPick = undefined;
        } else if (flowAt?.file && !(nodes.get(flowAt.box).files.includes(flowAt.file) && flowData.files.has(flowAt.file))) {
          flowAt = { box: flowAt.box };
          flowPick = undefined;
        }
        // The answer card follows fresh claims; it never outlives its box, its claims or a comparison.
        if (contradiction && (model.comparison ||
            (contradiction.box === undefined ? !Object.values(boxDocumentCounts).some(counts => counts.contradicted) :
              !nodes.has(contradiction.box) || !boxDocumentCounts[contradiction.box]?.contradicted))) contradiction = undefined;
        if (scope && !nodes.get(scope)?.canExpand) {
          scope = nearest(scope, node => node.canExpand);
          pendingFit = {};
        }
        for (const id of expanded) if (!nodes.get(id)?.canExpand) expanded.delete(id);
        const lastCount = picked.size;
        for (const id of picked) if (!nodes.has(id) || scope && (id === scope || !isWithin(id, scope))) picked.delete(id);
        if (flowFallback) {
          // The open flow's box is gone: show the nearest box that is still there.
          if (scope && (flowFallback === scope || !isWithin(flowFallback, scope))) scope = undefined;
          for (let parent = nodes.get(nodes.get(flowFallback).parent); parent && parent.id !== scope; parent = nodes.get(parent.parent)) {
            expanded.add(parent.id);
          }
          picked.clear();
          picked.add(flowFallback);
          pendingFit = {};
          onSelection([...picked]);
        } else if (picked.size !== lastCount) onSelection([...picked]);
        cardsDirty = true;
        if (!viewRestored) {
          viewRestored = true;
          if (message.viewState && !model.comparison) restoreView(message.viewState);
          if (!perspectiveExplicit && structural && !model.comparison &&
              readiness?.layers?.find(layer => layer.id === 'docs')?.status === 'missing') {
            perspective = 'structural';
          }
          viewKey = viewStateKey();
        } else if (!perspectiveExplicit && structural && !model.comparison &&
            readiness?.layers?.find(layer => layer.id === 'docs')?.status === 'missing') {
          perspective = 'structural';
        }
        if (legendOpen === undefined) {
          try { legendOpen = JSON.parse(globalThis.localStorage?.getItem('unified-legend') ?? 'null') ?? undefined; } catch { /* Optional. */ }
          if (legendOpen === undefined) { legendOpen = tourSeen !== true; legendByDefault = legendOpen; }
        }
        applyLegend();
        if (pendingAgentTarget) {
          const request = pendingAgentTarget;
          pendingAgentTarget = undefined;
          focusAgentTarget(request.target, request.note);
        }
        if (pendingShowFeature) {
          const req = pendingShowFeature;
          pendingShowFeature = null;
          showFeatureAt(req);
        }
      } else if (message.type === 'unified-missing' || message.type === 'unified-error') {
        model = undefined;
        health = null;
        readiness = null;
        structural = null;
        structuralExpanded.clear();
        structuralSelected = undefined;
        perspective = 'semantic';
        perspectiveExplicit = false;
        flows = callGraph = null;
        flowData = flowAt = flowPick = traceAt = tracePick = undefined;
        tracePickerOpen = false;
        tracePicker.hidden = true;
        compareHealth = null;
        structureSource = undefined;
        focusBinding = undefined;
        answer = undefined;
        explainState = undefined;
        explainResults.clear();
        clearSteps();
        activeJourney = journeySaved = undefined;
        mode = 'focused';
        const missing = message.type === 'unified-missing';
        const reason = message.reason || 'CodeBoarding analysis is unavailable.';
        status = { missing, reason: missing ? reason.replace(/ Run Analyze (?:Structure|with CodeBoarding engine)(?: again)?\.$/, '') : reason };
        if (status.reason === 'analysis.json is missing.') status.reason = 'This repository has not been analysed yet.';
        if (picked.size) { picked.clear(); onSelection([]); }
        expanded.clear();
        scope = activeEdge = hoveredEdge = placedKey = layoutKey = layoutPending = centreBox = focusBox =
          lastToggled = packingRatio = undefined;
        pendingFit = {};
        nodes.clear();
        canvas.removeAttribute('data-layout');
      } else return;
      redraw();
    }

    // Show a box from elsewhere (the Project tab): leave any opened scope, open only the ancestors, select it and fit to it.
    function reveal(id) {
      if (!model || model.comparison || !nodes.has(id)) return false;
      if (flowAt) closeFlow();
      if (scope) {
        scope = undefined;
        setScoped();
      }
      pendingFit = { id };
      centreBox = id;
      select(id);
      return true;
    }

    // The code-derived title of a box and its documented module id, so other tabs can name boxes as the map does.
    // `id` may be a map box id, or a folder (for example the folder of a README) that a box covers.
    function boxInfo(id, folder) {
      if (!model || model.comparison) return undefined;
      const node = nodes.get(id) ?? (folder !== undefined ? boxForFolder(folder) : undefined);
      return node ? { id: node.id, title: node.title, moduleId: docStructure?.byBox[node.id]?.catalog?.id, tech: node.tech ?? [] } : undefined;
    }
    // How many documented claims about a box the code contradicts (0 when none or no document check ran).
    function contradicted(boxId) {
      return boxDocumentCounts[boxId]?.contradicted ?? 0;
    }
    // The box whose code lives in `folder`: the runtime box of that folder, else the deepest box whose files all sit in it.
    function boxForFolder(folder) {
      const runtime = nodes.get('box:@runtime/' + folder);
      if (runtime) return runtime;
      const inside = file => folder === '.' || file.startsWith(folder + '/');
      const depth = node => { let d = 0; for (let n = node; n; n = nodes.get(n.parent)) d++; return d; };
      return [...nodes.values()].filter(node => node.files?.length && node.files.every(inside))
        .sort((a, b) => depth(a) - depth(b) || b.files.length - a.files.length)[0];
    }

    return { render, receive, selection: () => model?.comparison ? [] : [...picked], reveal, boxInfo, contradicted, showContradictions,
      hasModel: () => !!model, isComparing: () => !!model?.comparison };
  }

  function runtimeBuildNotice({ build, building, modelBuilt }) {
    const notice = element('div', 'unified-runtime-notice');
    const text = modelBuilt ? 'The running-system layer has no detected runtime boxes.' :
      'The running-system layer is unavailable for this workspace.';
    const action = button(building ? 'Adding the running system…' : 'Add the running system (apps, services, databases)', build);
    action.disabled = building;
    if (building) action.title = 'The running-system analysis is in progress.';
    notice.append(element('p', '', text), action);
    return notice;
  }

  const explainBusy = state => ['requested', 'running', 'running-cli', 'waiting-agent'].includes(state);
  const elapsed = startedAt => {
    const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  // One timer refreshes every visible "… 0:12" while an AI request is running.
  let elapsedTimer;
  function tickElapsed() {
    const clocks = document.querySelectorAll?.('.unified-explain-elapsed') ?? [];
    for (const clock of clocks) clock.textContent = elapsed(Number(clock.dataset.startedAt));
    elapsedTimer = clocks.length ? setTimeout(tickElapsed, 1000) : undefined;
  }
  function working(parent, label, startedAt) {
    const status = element('span', 'unified-explain-status', label + '… ');
    status.setAttribute('role', 'status');
    if (Number.isFinite(startedAt)) {
      const clock = element('span', 'unified-explain-elapsed', elapsed(startedAt));
      clock.dataset.startedAt = String(startedAt);
      status.append(clock);
      elapsedTimer ??= setTimeout(tickElapsed, 1000);
    }
    parent.append(status);
    return status;
  }

  function appendExplainStatus(parent, view) {
    if (view.state === 'requested') parent.append(element('span', 'unified-explain-status', 'Waiting for your confirmation…'),
      button('Cancel', view.cancel));
    else if (view.state === 'waiting-agent') {
      working(parent, `Waiting for ${view.agent ?? 'your coding agent'}`, view.startedAt);
      parent.append(element('span', 'unified-panel-note', 'Send the request in its chat.'), button('Cancel', view.cancel));
    } else if (view.state === 'running-cli' || view.state === 'running') {
      working(parent, view.agent ? `${view.agent} is writing the summary in the background (usually 10–30 s)` : 'Explaining from the listed facts', view.startedAt);
      parent.append(button('Cancel', view.cancel));
    } else if (view.message) {
      const failure = element('span', 'unified-explain-status unified-explain-error', view.message);
      failure.setAttribute('role', 'alert');
      parent.append(failure);
      if (view.timedOut) parent.append(button('Run with the CLI instead', () => view.run(true)))
    }
  }

  const tokens = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  function renderExplanation(parent, explain, { openCode, openDocStructure }) {
    const result = explain.result;
    explain.dock?.(undefined);
    if (!result) return;
    let block = element('section', 'unified-panel-section unified-explain');
    const used = result.usage && Number.isFinite(result.usage.input) ?
      ` · ${tokens(result.usage.input + (result.usage.output || 0))} tokens` : '';
    block.append(element('h3', 'unified-panel-heading', `AI summary · ${result.engine} · from ${result.facts.length} facts${used}`));
    parent.append(block);
    const facts = new Map(result.facts.map(fact => [fact.id, fact]));
    // Every claim owns the place where its opened fact shows, directly under it; one is open at a time.
    const details = [];
    const factFor = () => {
      const detail = element('div', 'unified-explain-fact');
      detail.hidden = true;
      details.push(detail);
      return detail;
    };
    const showFact = (fact, detail) => {
      for (const other of details) other.hidden = other !== detail;
      detail.replaceChildren(element('p', 'unified-panel-note', `Fact ${fact.id.replace(/^f/, '')} · ${fact.text}`));
      if (fact.cite) {
        const { file, line } = fact.cite;
        detail.append(button(`${file}:${line}`, () => fact.cite.doc ? openDocStructure(file, line) : openCode(file, line, 'head'),
          'unified-panel-location'));
      }
      explain.focusFact(fact);
    };
    const citationLimit = 3;
    const refs = (parent, ids, detail) => {
      const cited = ids.filter(id => facts.has(id));
      const addRef = id => {
        const fact = facts.get(id);
        const ref = element('sup', 'unified-explain-sup');
        const link = button(id.replace(/^f/, ''), () => showFact(fact, detail), 'unified-panel-link unified-explain-ref');
        link.setAttribute('aria-label', `Evidence ${id.replace(/^f/, '')}: ${fact.text}`);
        link.title = fact.text;
        ref.append(link);
        parent.append(ref);
      };
      cited.slice(0, citationLimit).forEach(addRef);
      if (cited.length <= citationLimit) return;
      // A long run of numbers reads as a wall; keep three and fold the rest behind +N.
      const more = button(`+${cited.length - citationLimit}`, () => {
        const rest = cited.slice(citationLimit);
        more.remove();
        rest.forEach(addRef);
      }, 'unified-panel-link unified-explain-more');
      more.title = `Show ${cited.length - citationLimit} more citations`;
      more.setAttribute('aria-label', more.title);
      parent.append(more);
    };
    if (explain.stale) block.append(element('p', 'unified-panel-note unified-explain-stale',
      'The map changed after this summary was written. Explain again to refresh it.'));
    if (result.eli5?.length) {
      const short = element('p', 'unified-explain-eli5');
      const shortFact = factFor();
      for (const item of result.eli5) {
        short.append(element('span', '', item.text + ' '));
        refs(short, item.refs, shortFact);
      }
      block.append(element('h4', 'unified-doc-heading', 'Answer'), short, shortFact);
    }
    if (!result.sentences.length) block.append(element('p', 'unified-panel-note', 'No supported statements were returned.'));
    else block.append(element('h4', 'unified-doc-heading', 'Why'));
    const why = element('ol', 'unified-explain-why');
    for (const sentence of result.sentences) {
      const item = element('li', 'unified-explain-sentence', sentence.text + ' ');
      const detail = factFor();
      refs(item, sentence.refs, detail);
      item.append(detail);
      why.append(item);
    }
    if (result.sentences.length) block.append(why);
    const steps = Array.isArray(result.steps) ? result.steps : [];
    let current = -1;
    if (steps.length) {
      const group = element('div', 'unified-explain-steps');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', 'Step through the answer');
      const counter = element('span', 'unified-explain-counter', `0 / ${steps.length}`);
      const text = element('div', 'unified-explain-step-text');
      text.setAttribute('aria-live', 'polite');
      const stepFact = factFor();
      const chips = steps.map((step, index) => {
        const chip = button(String(index + 1), () => go(index), 'unified-panel-link unified-explain-chip');
        chip.setAttribute('aria-label', `Go to step ${index + 1}`);
        return chip;
      });
      const previous = button('◀ Prev', () => go(current - 1), 'button unified-explain-prev');
      const next = button('Next ▶', () => go(current + 1), 'button unified-explain-next');
      previous.setAttribute('aria-label', 'Previous step');
      next.setAttribute('aria-label', 'Next step');
      function go(index) {
        if (index < 0 || index >= steps.length) return;
        current = index;
        const step = steps[index];
        counter.textContent = `${index + 1} / ${steps.length}`;
        previous.disabled = index === 0;
        next.disabled = index === steps.length - 1;
        chips.forEach((chip, at) => {
          chip.setAttribute('aria-current', String(at === index));
          chip.classList.toggle('unified-explain-chip-current', at === index);
        });
        text.replaceChildren(element('span', 'unified-explain-step-sentence', step.text + ' '));
        stepFact.hidden = true;
        refs(text, step.refs, stepFact);
        text.append(stepFact);
        explain.lightSteps(step.boxes);
      }
      previous.disabled = true;
      text.append(element('span', 'unified-panel-note', 'Press Next to walk through the boxes one by one.'));
      group.addEventListener('keydown', event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault?.();
        go(current + (event.key === 'ArrowRight' ? 1 : -1));
      });
      const controls = element('div', 'unified-explain-bar');
      controls.append(previous, next, counter);
      const chipRow = element('div', 'unified-explain-chips');
      chipRow.append(...chips);
      group.append(element('h4', 'unified-doc-heading', `Step through · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`),
        controls, chipRow, text);
      if (explain.dock) explain.dock(group); else block.append(group);
    }
    if (result.gaps.length) {
      // Secondary: folded so the summary reads first.
      const gapsFold = element('details', 'unified-explain-gaps');
      gapsFold.append(element('summary', 'unified-panel-link', `Not established by these facts (${result.gaps.length})`));
      block.append(gapsFold);
      const realBlock = block;
      block = gapsFold;
      const list = element('ul', 'unified-explain-check');
      list.setAttribute('role', 'list');
      for (const gap of result.gaps) {
        const item = element('li', 'unified-doc-claim');
        const mark = element('span', 'unified-explain-box', '☐ ');
        mark.setAttribute('aria-hidden', 'true');
        item.append(mark, element('span', '', gap.text + ' '));
        const detail = factFor();
        refs(item, gap.refs, detail);
        item.append(detail);
        list.append(item);
      }
      block.append(list);
      block = realBlock;
    }
    const askLabel = 'Copy question for your agent';
    const copyStatus = element('span', 'unified-explain-copy-status unified-panel-note');
    copyStatus.setAttribute('aria-live', 'polite');
    const ask = button(askLabel, () => {
      const step = steps[current];
      const requestKey = /^[a-f0-9]{64}$/.test(result.requestKey ?? '') ? result.requestKey : undefined;
      const lines = [`Alpha Architecture: question about the map level "${result.level?.title ?? 'this level'}".`,
        requestKey ? `Request key: ${requestKey}` : 'Explain this level again in Alpha Architecture to get a request key.',
        ...(step ? [`Step: ${step.text}`, `Boxes: ${step.boxes.join(', ')}`, `Fact IDs: ${step.refs.join(', ')}`] : []),
        'Answer using get_level_facts and cite fact IDs.'];
      const show = (label, spoken) => {
        ask.textContent = label;
        copyStatus.textContent = spoken;
        explain.scheduleCopyReset(() => { ask.textContent = askLabel; copyStatus.textContent = ''; }, 2000);
      };
      let written;
      try {
        const clipboard = window.navigator?.clipboard ?? globalThis.navigator?.clipboard;
        written = typeof clipboard?.writeText === 'function' ? Promise.resolve(clipboard.writeText(lines.join('\n'))) :
          Promise.reject(new Error('no clipboard'));
      } catch (error) {
        written = Promise.reject(error);
      }
      written.then(() => show('Copied', 'Copied the question to the clipboard.'),
        () => show('Copy failed', 'Copy failed. Select the text manually.'));
    }, 'button unified-explain-ask');
    block.append(ask, copyStatus);
    if (result.dropped > 0) block.append(element('p', 'unified-panel-note',
      `${result.dropped} unsupported ${result.dropped === 1 ? 'statement was' : 'statements were'} removed.`));
    block.append(element('p', 'unified-panel-note', 'Generated from the facts above; verify before acting.'));
  }

  function renderUnifiedInspector(panel, { model, intent, intentError, intentNote, nodes, graph, selected, edgeSelection, select,
    selectEdge, openCode, openDocument, extractClaims, runtimeBuild, docStructure, docStructureNote, openDocStructure,
    overview = model.overview, explain, scope, openScope, answer, dismissAnswer, contradiction, closeContradiction, roleNames = new Map(),
    journeys, journey, openJourney, closeJourney, health, compareHealth, readiness, moreBoxes = [],
    features = [], onOpenFeature, insights = [] }) {
    panel.replaceChildren();
    const add = (parent, tag, cls, text) => { const el = element(tag, cls, text); parent.append(el); return el; };
    const heading = (parent, title) => add(parent, 'h3', 'unified-panel-heading', title);
    const note = (parent, text) => add(parent, 'p', 'unified-panel-note', text);
    // A long paragraph shows its first words; the whole text sits in a fold so nothing is lost.
    const longNote = (parent, text, limit = 24) => {
      const words = String(text).trim().split(/\s+/);
      if (words.length <= limit + 6) return note(parent, text);
      note(parent, words.slice(0, limit).join(' ') + ' …');
      note(fold(parent, 'Full text'), text);
    };
    const section = title => { const el = add(panel, 'section', 'unified-panel-section'); heading(el, title); return el; };
    const group = (parent, title) => {
      const el = add(parent, 'div', 'unified-panel-group');
      add(el, 'h4', 'unified-doc-heading', title);
      return el;
    };
    // Fixed Info panel header naming what the panel currently shows.
    const journeyData = journeys?.data;
    const endpointsById = new Map((Array.isArray(journeyData?.endpoints) ? journeyData.endpoints : [])
      .filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
    const journeyEndpoint = journey && openJourney ? endpointsById.get(journey.id) : undefined;
    const selectedEdge = (graph.edges || []).find(edge => edge.id === edgeSelection);
    const selectedNode = nodes.get(selected);
    const scopedNode = !selectedNode && scope ? nodes.get(scope) : undefined;
    const visibleForTitle = graph.nodes ?? [];
    const headerSubject = contradiction
      ? (contradiction.box === undefined ? 'Repository' : (nodes.get(contradiction.box)?.title ?? contradiction.box))
      : journeyEndpoint ? journeyEndpoint.id
      : selectedEdge ? edgeLabels(selectedEdge, true).full
      : selectedNode ? (boxTitles([...visibleForTitle, selectedNode], nodes).get(selectedNode.id) ?? selectedNode.title)
      : scopedNode ? `Inside ${boxTitles([...visibleForTitle, scopedNode], nodes).get(scopedNode.id) ?? scopedNode.title}`
      : 'Repository';
    const infoHeader = add(panel, 'header', 'unified-info-header');
    add(infoHeader, 'h2', 'unified-info-title', 'Info');
    add(infoHeader, 'p', 'unified-info-subject', headerSubject);
    // An AI answer to the user's question, shown above everything else and dismissible. It never replaces the map facts.
    if (answer && !journeyEndpoint && !contradiction) {
      const box = add(panel, 'section', 'unified-panel-section unified-answer');
      box.setAttribute('aria-label', 'AI answer');
      const head = add(box, 'div', 'unified-answer-head');
      add(head, 'h3', 'unified-panel-heading', 'AI answer' + (answer.engine ? ' · ' + answer.engine : ''));
      head.append(button('Dismiss', dismissAnswer, 'unified-panel-link unified-answer-dismiss'));
      note(box, answer.grounded ? 'Grounded in the facts of this map: boxes, runtime flows and static relations. Verify before acting.' :
        'Written by an agent about this map. Verify before acting.');
      if (answer.title) add(box, 'h4', 'unified-doc-heading', answer.title);
      const body = add(box, 'div', 'unified-answer-text');
      for (const text of answer.text) markdownInto(body, text);
      const named = answer.boxes.filter(id => nodes.has(id));
      if (named.length) {
        const titles = boxTitles(named.map(id => nodes.get(id)), nodes);
        const list = add(box, 'div', 'unified-answer-boxes');
        add(list, 'span', 'unified-panel-label', 'Boxes in this answer ');
        for (const id of named) list.append(button(titles.get(id) ?? id, () => select(id), 'unified-panel-link'));
      }
    }
    // Box levels draw at most 12 boxes; the rest of each level is listed here and opens on click.
    for (const { parent, boxes } of moreBoxes) {
      const holder = add(panel, 'section', 'unified-panel-section unified-more-boxes');
      const where = parent && nodes.get(parent) ? `in ${nodes.get(parent).title}` : 'on this level';
      add(holder, 'h3', 'unified-panel-heading', `${boxes.length} more ${where}`);
      const list = add(holder, 'ul', 'unified-doc-list');
      capped(list, boxes, (item, host) => {
        const row = add(host, 'li', '');
        row.append(button(item.title, () => select(item.id), 'unified-panel-link'));
        add(row, 'span', 'unified-doc-meta', ` · ${item.files} ${item.files === 1 ? 'file' : 'files'}`);
      }, 20);
    }
    const path = id => {
      const result = [], seen = new Set();
      for (let n = nodes.get(id); n && !seen.has(n.id); n = nodes.get(n.parent)) { seen.add(n.id); result.unshift(n); }
      return result;
    };
    const within = (id, ancestor) => path(id).some(n => n.id === ancestor);
    const location = (parent, label, file, line, side) => {
      if (file && Number.isSafeInteger(line) && line >= 1) {
        parent.append(button(`${label}${file}:${line}`, () => openCode(file, line, side), 'unified-panel-location'));
      } else note(parent, `${label}${file || 'Location unavailable'}${line ? ':' + line : ''}`);
    };
    // Answer first, proof on demand: what the documents claim, what the code shows, and where to check both.
    function contradictionCard() {
      const clip = text => text.length > 160 ? text.slice(0, 159).trimEnd() + '…' : text;
      const groups = contradiction.box === undefined ? Object.entries(intent?.byBox ?? {}) :
        [[contradiction.box, intent?.byBox?.[contradiction.box] ?? []]];
      const items = groups.flatMap(([id, entries]) => contradictedEntries(entries).map(entry => ({ id, entry })));
      const total = items.length;
      const card = add(panel, 'section', 'unified-panel-section unified-contradiction');
      card.setAttribute('aria-label', 'Contradiction answer');
      heading(card, `${total} document ${total === 1 ? 'claim' : 'claims'} contradicted by the code`);
      note(card, contradiction.box === undefined ? 'the project' : nodes.get(contradiction.box)?.title ?? contradiction.box);
      const list = add(card, 'ul', 'unified-doc-list');
      for (const { id, entry } of items) {
        const item = add(list, 'li', 'unified-doc-claim');
        if (contradiction.box === undefined) {
          item.append(button(nodes.get(id)?.title ?? id, () => select(id), 'unified-panel-link'));
        }
        const proven = (entry.verdicts ?? [entry]).filter(verdict => verdict.status === 'contradicted');
        const says = add(item, 'p', 'unified-panel-note unified-contradiction-says');
        add(says, 'strong', '', 'Docs say: ');
        says.append(clip(String(entry.quote ?? '')));
        const shows = add(item, 'p', 'unified-panel-note unified-contradiction-shows');
        add(shows, 'strong', '', 'Code shows: ');
        shows.append([...new Set(proven.map(verdict => verdict.reason).filter(Boolean))].join(' · ') ||
          'The code does not match this claim.');
        const line = entry.lines?.[0];
        if (entry.doc && Number.isSafeInteger(line) && line > 0) {
          item.append(button(`${entry.doc}:${line}`, () => openDocument(entry.claimId), 'unified-panel-location'));
        }
        const seen = new Set();
        for (const { file, line: at } of proven.flatMap(verdict => verdict.evidence ?? [])) {
          const place = Number.isSafeInteger(at) && at > 0 ? `${file}:${at}` : file;
          if (typeof file !== 'string' || !file || seen.has(place)) continue;
          seen.add(place);
          item.append(button(place, () => openCode(file, place === file ? 1 : at, 'head'), 'unified-panel-location'));
        }
      }
      card.append(button(contradiction.box === undefined ? 'Back to map' : 'Back to box', closeContradiction, 'unified-panel-link'));
    }
    if (contradiction) {
      contradictionCard();
      return;
    }
    // What the health report found in this box (or the whole repository): one collapsed fold with counts and findings.
    function healthSection(node) {
      if (!health || typeof health !== 'object') return;
      const own = node ? healthBox(health, node.id) : health;
      if (!hasScore(own)) return;
      const files = new Set();
      const collect = (item, seen = new Set()) => {
        if (!item || seen.has(item.id)) return;
        seen.add(item.id);
        for (const file of item.files ?? []) files.add(file);
        for (const child of item.children ?? []) collect(nodes.get(child), seen);
      };
      if (node) collect(node);
      const findings = (node ? [...files] : Object.keys(health.files ?? {})).flatMap(file => health.files?.[file]?.findings ?? []);
      // A clean box needs no Health details fold: nothing to act on.
      if (node && own.score === 100 && !findings.length) return;
      const hasCounts = Object.values(own.counts ?? {}).some(n => Number.isFinite(n) && n > 0);
      const hasDetail = findings.length > 0 || hasCounts || own.score === null || (Array.isArray(own.skipped) && own.skipped.length > 0);
      const count = findings.length || (hasDetail ? undefined : 0);
      const el = fold(panel, 'Health details', count);
      if (!hasDetail) return;
      const line = note(el, healthLine(own.score, own.counts, node ? undefined : own));
      line.title = HEALTH_HELP;
      for (const [check, title] of HEALTH_GROUPS) {
        const all = findings.filter(item => item.check === check);
        if (!all.length) continue;
        const rows = all.slice(0, 100);
        const holder = group(el, title);
        const list = add(holder, 'ul', 'unified-doc-list');
        if (all.length > rows.length) note(holder, `${all.length - rows.length} more not listed`);
        capped(list, rows, (finding, host) => {
          const item = add(host, 'li', 'unified-doc-claim');
          if (finding.file && Number.isSafeInteger(finding.line) && finding.line >= 1) {
            item.append(button(`${finding.file}:${finding.line}`, () => openCode(finding.file, finding.line, 'head'), 'unified-panel-location'));
          } else add(item, 'span', 'unified-doc-meta', finding.file || 'Location unavailable');
          note(item, String(finding.text ?? ''));
        });
      }
    }
    // Comparison only: what head's files have that base's did not.
    function newOnHeadSection(node) {
      if (!model.comparison || !compareScores(compareHealth)) return;
      const files = new Set();
      const collect = (item, seen = new Set()) => {
        if (!item || seen.has(item.id)) return;
        seen.add(item.id);
        for (const file of item.files ?? []) files.add(file);
        for (const child of item.children ?? []) collect(nodes.get(child), seen);
      };
      if (node) collect(node);
      const fresh = newFindings(compareHealth, node ? [...files] : Object.keys(compareHealth.head.files ?? {}));
      if (!fresh.length) return;
      const el = node ? section('New on ' + model.comparison.head) : fold(panel, 'New on ' + model.comparison.head, fresh.length);
      const list = add(el, 'ul', 'unified-doc-list');
      for (const finding of fresh.slice(0, 10)) {
        const item = add(list, 'li', 'unified-doc-claim');
        if (finding.file && Number.isSafeInteger(finding.line) && finding.line >= 1) {
          item.append(button(`${finding.file}:${finding.line}`, () => openCode(finding.file, finding.line, 'head'), 'unified-panel-location'));
        } else add(item, 'span', 'unified-doc-meta', finding.file || 'Location unavailable');
        note(item, String(finding.text ?? ''));
      }
      if (fresh.length > 10) note(el, `and ${fresh.length - 10} more`);
    }
    const counts = (parent, node) => note(parent, `${countOf(node.files?.length || 0, 'file')} · ${countOf(node.methods?.length || 0, 'method')}`);
    const endpoint = (parent, id, label, titles) => {
      const row = add(parent, 'div', 'unified-panel-endpoint');
      add(row, 'span', 'unified-panel-label', label + ' ');
      row.append(button(titles.get(id) ?? id, () => select(id), 'unified-panel-link'));
    };
    const visible = graph.nodes ?? [];
    const relationTitles = edges => boxTitles([
      ...visible, ...edges.flatMap(edge => [nodes.get(edge.from), nodes.get(edge.to)]).filter(Boolean)
    ], nodes);
    function statusChip(parent, status, reason, suffix = '') {
      const chip = add(parent, 'span', 'unified-doc-status');
      if (status === 'contradicted') chip.classList.add('unified-doc-contradicted');
      add(chip, 'span', '', statusIcons[status] ?? '?').setAttribute('aria-hidden', 'true');
      chip.append(status + suffix);
      if (reason) chip.title = reason;
    }
    function claimRow(list, entry) {
      const item = add(list, 'li', 'unified-doc-claim');
      const label = claimLabel(entry);
      const reason = entry.reason || (label === 'Path exists' ? 'Only the path was checked.' : undefined);
      if (!entry.unanchored && !entry.verdicts) statusChip(item, label, reason);
      if (entry.attribution?.length) add(item, 'span', 'unified-doc-meta', 'Linked by ' + entry.attribution.join(', '));
      if (entry.time === 'forward') add(item, 'span', 'unified-doc-meta', 'Forward');
      if (entry.stale) add(item, 'span', 'unified-doc-meta', 'Stale');
      if (entry.quote) add(item, 'blockquote', 'unified-doc-quote', entry.quote);
      const line = entry.lines?.[0];
      if (entry.doc && !entry.unanchored && Number.isSafeInteger(line) && line > 0) {
        item.append(button(`${entry.doc}:${line}`, () => openDocument(entry.claimId), 'unified-panel-location'));
      } else if (entry.doc) {
        note(item, entry.doc + ' · quote location unavailable');
      }
      if (entry.verdicts && !entry.unanchored) {
        for (const outcome of entry.verdicts) {
          const { predicate } = outcome;
          const label = claimLabel(outcome);
          const reason = outcome.reason || (label === 'Path exists' ? 'Only the path was checked.' : undefined);
          const verdict = add(item, 'div', 'unified-panel-evidence');
          if (predicate) note(verdict, `${predicate.op}(${predicate.args.join(', ')})`);
          statusChip(verdict, label, reason);
          if (reason) note(verdict, reason);
        }
      } else if (reason && !entry.unanchored) {
        const details = add(item, 'details', 'unified-panel-details');
        add(details, 'summary', '', 'Status reason');
        note(details, reason);
      }
    }
    const docLink = (parent, entry, line = entry.line, label) => {
      const source = `${entry.doc}:${line}`;
      const link = button(label ?? source, () => openDocStructure(entry.doc, line),
        label ? 'unified-panel-link unified-module-id' : 'unified-panel-location');
      if (label) {
        link.title = source;
        link.setAttribute('aria-label', `${label} · ${source}`);
      }
      parent.append(link);
    };
    const catalogLabel = entry => [entry.id, entry.name === entry.id ? undefined : entry.name].filter(Boolean).join(' · ');
    const headNote = parent => { if (model.comparison) note(parent, 'Head documentation · ' + model.comparison.head); };
    const callSite = (parent, site) => {
      if (site) location(parent, 'Call site · ', site.file, site.line, 'head');
      else note(parent, 'Call site location unavailable.');
    };
    function undescribed(parent, calls) {
      const list = add(parent, 'ul', 'unified-doc-list');
      capped(list, calls, ({ from, to, site, fromDoc, toDoc }, host) => {
        const item = add(host, 'li', 'unified-doc-claim');
        const direction = add(item, 'div', 'unified-call-modules');
        if (fromDoc) docLink(direction, fromDoc, fromDoc.line, from);
        else direction.append(from);
        direction.append(' → ');
        if (toDoc) docLink(direction, toDoc, toDoc.line, to);
        else direction.append(to);
        callSite(item, site);
      });
    }
    function structureForBox(parent, details, grp = group) {
      if (!details) return;
      const { catalog, readme, steps, mentions } = details;
      if (catalog) {
        const documented = grp(parent, 'Documented as', 1);
        headNote(documented);
        note(documented, [catalogLabel(catalog), catalog.responsibility].filter(Boolean).join(' · '));
        docLink(documented, catalog);
        if (catalog.outsideCount) {
          note(documented, `${catalog.outsideCount} analysed ${catalog.outsideCount === 1 ? 'file lies' : 'files lie'} outside ` +
            `the documented folder: ${catalog.outside.join(', ')}${catalog.outsideCount > catalog.outside.length ? ', …' : ''}`);
        }
      }
      if (readme) {
        const summary = grp(parent, 'README', 1);
        if (!catalog) headNote(summary);
        longNote(summary, readme.text);
        docLink(summary, readme);
      }
      if (steps?.length) {
        const cases = grp(parent, 'Use cases', steps.length);
        if (!catalog && !readme) headNote(cases);
        // Evidence links module pairs, not the named operation, so say so before any status chip.
        note(cases, 'Status checks the module pair in code, not the named operation.');
        let previousDoc, list, listHost;
        capped(cases, steps, (step, host) => {
          if (previousDoc !== step.doc || listHost !== host) {
            add(host, 'h4', 'unified-doc-heading', step.title);
            docLink(host, step, step.titleLine);
            list = add(host, 'ul', 'unified-doc-list');
            previousDoc = step.doc;
            listHost = host;
          }
          const item = add(list, 'li', 'unified-doc-claim');
          note(item, `${step.from} → ${step.to} · ${step.label}`);
          const chip = add(item, 'span', 'unified-doc-status', stepStatusLabels[step.status] ?? step.status);
          if (stepStatusHelp[step.status]) chip.title = stepStatusHelp[step.status];
          docLink(item, step);
          if (step.status === 'module call recorded' || step.status === 'call recorded') callSite(item, step.site);
          if ((step.status === 'module HTTP recorded' || step.status === 'HTTP') && step.site?.handler) {
            location(item, 'HTTP client · ', step.site.file, step.site.line, 'head');
            const { file, line, handlerLine } = step.site.handler;
            location(item, 'Handler · ', file, handlerLine ?? line, 'head');
            if (step.helperCall) location(item, 'Helper call · ', step.helperCall.file, step.helperCall.line, 'head');
            if (step.moduleCall) location(item, 'Module call · ', step.moduleCall.file, step.moduleCall.line, 'head');
          }
        });
      }
      if (mentions?.length) {
        const mentioned = grp(parent, 'Mentioned in documents', mentions.length);
        if (!catalog && !readme && !steps?.length) headNote(mentioned);
        capped(mentioned, mentions, (mention, host) => {
          const item = add(host, 'div', 'unified-panel-evidence');
          note(item, mention.text);
          docLink(item, mention, mention.line);
        });
      }
    }
    function structureOverview(overview) {
      headNote(overview);
      if (docStructureNote) note(overview, docStructureNote);
      if (!docStructure) {
        if (!docStructureNote) note(overview, 'No documented modules were recorded.');
        return overview;
      }
      const { matchedCount, stepCounts, undescribedCalls } = docStructure;
      const stepTotal = Object.values(stepCounts).reduce((sum, count) => sum + count, 0);
      const documented = matchedCount + (docStructure.withoutCode?.length ?? 0);
      note(overview, `${countOf(documented, 'documented module')} · ${matchedCount} matched to boxes · ${countOf(stepTotal, 'use-case step')}`);
      const totals = add(fold(overview, 'Step status', Object.keys(stepCounts).length), 'div', 'unified-doc-totals');
      for (const [status, count] of Object.entries(stepCounts)) {
        const chip = add(totals, 'span', 'unified-doc-status', `${stepStatusLabels[status] ?? status} · ${count}`);
        if (stepStatusHelp[status]) chip.title = stepStatusHelp[status];
      }
      if (undescribedCalls?.length) {
        undescribed(fold(overview, 'Calls no use case describes', undescribedCalls.length), undescribedCalls);
      }
      return overview;
    }
    function documents(parent, node, grp = group) {
      if (intentNote) {
        note(parent, intentNote);
        return;
      }
      if (intentError) {
        note(parent, intentError);
        return;
      }
      if (!intent) {
        parent.append(button('Extract Intent Claims from Docs', extractClaims));
        return;
      }
      if (model.comparison) note(parent, 'Document claims are checked against the current workspace.');
      if (!node) {
        const totals = add(parent, 'div', 'unified-doc-totals');
        for (const [status, count] of Object.entries(intent.totals)) statusChip(totals, status, undefined, ` ${count}`);
        return;
      }
      const groups = groupDocumentClaims(intent.byBox[node.id] ?? []);
      for (const { label, entries } of groups) {
        const host = grp(parent, label, entries.length);
        const list = add(host, 'ul', 'unified-doc-list');
        capped(list, entries, (entry, host) => claimRow(host, entry));
      }
    }

    function testReports(parent) {
      const proof = model.testFiles;
      for (const { file } of proof?.reports ?? []) note(parent, `A test report exists at ${file}; results are not read yet.`);
      const more = (proof?.reportCount ?? 0) - (proof?.reports?.length ?? 0);
      if (more > 0) note(parent, `${more} more ${more === 1 ? 'test report' : 'test reports'} found.`);
    }

    function notAttached() {
      const tests = model.testFiles;
      const previews = [
        ['Unlinked claims', overview?.unattachedClaims, intent?.unlinkedCount, intent?.unlinked, claimRow],
        ['Unattached test files', overview?.unattachedTestFiles, tests?.unattachedCount, tests?.unattached, (list, entry) => {
          const item = add(list, 'li', 'unified-proof-file');
          location(item, '', entry.file, entry.line, 'head');
          note(item, entry.reason);
        }],
        ['Modules without analysed code', overview?.modulesWithoutCode, docStructure?.withoutCode?.length,
          docStructure?.withoutCode, (list, entry) => {
            const item = add(list, 'li', 'unified-doc-claim');
            note(item, catalogLabel(entry));
            if (!entry.directory) note(item, `${entry.reference} · documented, no matching folder`);
            docLink(item, entry);
          }]
      ];
      const sized = previews.map(([label, preview, total, entries, render]) => {
        const items = (preview?.items ?? entries ?? []).slice(0, 20);
        return { label, items, render, count: preview?.count ?? total ?? items.length };
      });
      const parent = fold(panel, 'Not attached', sized.reduce((sum, entry) => sum + entry.count, 0));
      for (const { label, items, render, count } of sized) {
        const details = fold(parent, label, count);
        if (!items.length) note(details, 'No items recorded.');
        else {
          const list = add(details, 'ul', 'unified-doc-list');
          for (const entry of items) render(list, entry);
          if (items.length < count) note(details, `Showing ${items.length} of ${count}.`);
        }
      }
    }
    function changes(parent, change, subject, showStatus = true) {
      if (showStatus) note(parent, change.status === 'regrouped' ? 'Regrouped: same code, different grouping' : changeLabels[change.status]);
      if (change.formation || change.membership) {
        const formation = { formed: 'Component formed', dissolved: 'Component dissolved' };
        note(parent, 'Formation · ' + (formation[change.formation] ?? 'Existing component'));
      }
      if (change.membership) {
        const labels = { movedIn: 'methods moved in', movedOut: 'methods moved out', indexedIn: 'methods indexed in',
          indexedOut: 'methods indexed out', filesIn: 'files joined', filesOut: 'files left' };
        const counts = Object.entries(labels).flatMap(([key, label]) => {
          const count = change.membership[key]?.length;
          return count ? [`${count} ${label}`] : [];
        });
        note(parent, 'Membership · ' + (counts.join(' · ') || 'Unchanged'));
      }
      if (change.source) {
        const unknown = change.source.unknownCount;
        note(parent, 'Source · ' + (changeLabels[change.source.status] ?? change.source.status) +
          (unknown ? ` · ${unknown} without comparable source evidence` : ''));
      }
      if (!change.reasons.length) {
        if (change.status === 'unchanged') {
          note(parent, subject === 'box' ? 'Method membership and known content are unchanged.' : 'Evidence locations are unchanged.');
        } else {
          note(parent, subject === 'box' ? 'No method locations were recorded for this box.' :
            'No evidence locations were recorded for this change.');
        }
      }
      for (const reason of change.reasons) {
        const item = add(parent, 'div', 'unified-panel-evidence');
        if (reason.kind === 'regrouped') {
          note(item, `${reason.movedIn} moved in · ${reason.movedOut} moved out`);
          continue;
        }
        if (reason.kind === 'unverified-moves') {
          note(item, `${reason.count} method membership changes without comparable content hashes`);
          continue;
        }
        const action = reason.kind === 'child' ? changeLabels[reason.status] + ' child' :
          reason.detail || { added: 'Added', removed: 'Removed', changed: 'Changed' }[reason.kind];
        note(item, [action, reason.name].filter(Boolean).join(' · '));
        const sideLabel = reason.side === 'base' ? 'Base · ' : reason.side === 'head' ? 'Head · ' : '';
        if (reason.file) location(item, sideLabel, reason.file, reason.line, reason.side);
      }
    }
    function evidence(parent, edge) {
      const inferred = edge.kind === 'inferred';
      const calls = edge.kind === 'calls' || inferred;
      note(parent, inferred ? inferredRelation(edge) : calls ? `Static ${edgeKind(edge)}` : `Runtime flow · ${edge.kind}`);
      const rows = calls ? (edge.sites || []) : (edge.evidence || []);
      if (!rows.length && !inferred) note(parent, calls ? 'The analysis recorded no call lines for it.' : 'The runtime model recorded no evidence locations for this flow.');
      function renderRows(list, pageRows) {
        const handlers = new Set();
        for (const row of pageRows) {
          const handler = edge.kind === 'http' ? row.handler ??
            (row.side === 'to' && Number.isSafeInteger(row.handlerLine) ? row : undefined) : undefined;
          const handlerLine = handler?.handlerLine ?? handler?.line;
          const handlerKey = JSON.stringify([handler?.file, handlerLine, row.revisionSide]);
          const showHandler = handler && !handlers.has(handlerKey);
          if (row.side === 'to' && handler && !showHandler) continue;
          const item = add(list, 'div', 'unified-panel-evidence');
          if (row.from?.qualifiedName) note(item, 'Caller · ' + row.from.qualifiedName);
          if (!handler || row.side !== 'to') {
            const siteKind = { render: 'Render site · ', reference: 'Reference · ' }[row.kind];
            // Inferred rows (store adapter by folder, provider URL in code) say so and name their rule.
            const inferredKind = { adapter: 'Adapter (inferred) · ', endpoint: 'Endpoint in code (inferred) · ',
              operation: 'Driver call · ' }[row.kind];
            const label = inferredKind ?? (row.side === 'to' || !calls && edge.kind !== 'http' && row.side !== 'from' ?
              'Evidence · ' : siteKind ?? 'Call site · ');
            location(item, label, row.file, row.line, row.revisionSide);
            if (row.rule) add(item, 'span', 'unified-doc-status', 'rule: ' + row.rule).title =
              'Inferred by a rule, not by a resolved call. Open the line to check it.';
          }
          if (showHandler) {
            location(item, 'Handler · ', handler.file, handlerLine, row.revisionSide);
            if (handler.line !== handlerLine) location(item, 'Route declaration · ', handler.file, handler.line, row.revisionSide);
            const journeyOf = openJourney && endpointAt(handler.file, [handlerLine, handler.line]);
            if (journeyOf) item.append(button('Data journey', () => openJourney(journeyOf.id), 'unified-panel-link unified-journey-open'));
            handlers.add(handlerKey);
          }
          if (row.column !== undefined) note(item, 'Column ' + row.column);
          if (row.to) {
            if (row.to.qualifiedName) note(item, 'Callee · ' + row.to.qualifiedName);
            location(item, 'Definition · ', row.to.file, row.to.line, row.revisionSide);
          }
          if (row.targets?.length > 1) {
            // One call site can resolve to several definitions; name the alternatives to the one shown.
            const others = row.targets.filter(target => target.qualifiedName !== row.to?.qualifiedName);
            note(item, 'also resolves to: ' + (others.length ? others : row.targets)
              .map(target => `${target.qualifiedName} (${target.file}:${target.line})`).join(', '));
          }
          // The kind is already in the row label for inferred and driver rows; do not repeat it.
          for (const key of ['reason', 'snippet', 'description', 'detail', 'kind']) {
            if (key === 'kind' && ['adapter', 'endpoint', 'operation', 'call', 'render', 'reference'].includes(row.kind)) continue;
            if (typeof row[key] === 'string' && row[key]) note(item, row[key]);
          }
        }
      }
      const total = calls ? edge.siteCount : edge.evidenceCount;
      const siteLabel = edgeKind(edge) === 'renders' ? 'render sites' : edgeKind(edge) === 'references' ? 'references' : 'call sites';
      if (!calls || rows.length <= callSitePageSize) {
        renderRows(parent, rows);
        if (total > rows.length) note(parent, `Showing ${rows.length} of ${total} ${calls ? siteLabel : 'evidence locations'}.`);
        return;
      }
      const controls = add(parent, 'div', 'unified-page-controls');
      const range = add(controls, 'span', 'unified-panel-note');
      range.setAttribute('role', 'status');
      let offset = 0;
      const previous = button('Previous', () => showPage(offset - callSitePageSize, previous));
      const next = button('Next', () => showPage(offset + callSitePageSize, next));
      previous.setAttribute('aria-label', `Previous ${siteLabel}`);
      next.setAttribute('aria-label', `Next ${siteLabel}`);
      controls.append(previous, next);
      const list = add(parent, 'div');
      function showPage(start, active) {
        offset = start;
        const end = Math.min(rows.length, offset + callSitePageSize);
        range.textContent = `Showing ${offset + 1}–${end} of ${total ?? rows.length} ${siteLabel}.`;
        previous.disabled = offset === 0;
        next.disabled = end === rows.length;
        previous.title = previous.disabled ? 'This is the first page.' : '';
        next.title = next.disabled ? 'This is the last page.' : '';
        list.replaceChildren();
        renderRows(list, rows.slice(offset, end));
        if (active?.disabled) (active === previous ? next : previous).focus();
      }
      showPage(0);
    }
    function relationFilters(node) {
      const direction = edge => edge.from === node.id || (edge.to !== node.id && within(edge.from, node.id));
      const crossesBox = edge => edge.from === node.id || edge.to === node.id || within(edge.from, node.id) !== within(edge.to, node.id);
      const belongs = edge => (edge.directions ?? [edge]).some(crossesBox);
      return { direction, crossesBox, belongs };
    }
    // The numbered arrows on the map that touch this box.
    const touchingEdges = node => {
      const { belongs } = relationFilters(node);
      return (graph.edges || []).filter(edge => edge.number !== undefined && belongs(edge)).sort((a, b) => a.number - b.number);
    };
    function renderRelations(parent, node) {
      const { direction, crossesBox, belongs } = relationFilters(node);
      const visible = touchingEdges(node);
      const hidden = (graph.hiddenEdges ?? []).filter(belongs);
      const staticEdges = visible.filter(edge => !isRuntimeEdge(edge));
      const runtimeEdges = visible.filter(isRuntimeEdge);
      const visibleFlows = new Set(runtimeEdges.flatMap(edge => (edge.directions?.flatMap(dir => dir.relations) ?? [edge])
        .filter(isRuntimeEdge).flatMap(relation => (relation.members ?? []).map(id => `${id}:${direction(relation)}`))));
      for (const flow of model.flows ?? []) {
        const projections = flow.projections ?? [{ from: flow.from, to: flow.to, rows: flow.evidence ?? [] }];
        const groups = new Map();
        for (const projection of projections) {
          if (!crossesBox(projection) || visibleFlows.has(`${flow.id}:${direction(projection)}`)) continue;
          const outgoing = direction(projection);
          const from = outgoing ? node.id : flow.from ?? projection.from;
          const to = outgoing ? flow.to ?? projection.to : node.id;
          const key = JSON.stringify([from, to]);
          if (!groups.has(key)) groups.set(key, { ...flow, from, to, evidence: new Map() });
          for (const row of projection.rows) groups.get(key).evidence.set(JSON.stringify(row), row);
        }
        for (const edge of groups.values()) runtimeEdges.push({ ...edge, evidenceCount: edge.evidence.size,
          evidence: [...edge.evidence.values()].slice(0, 50) });
      }
      // Runtime flows of one kind that cross the box both ways to the same box become one row with a direction for each way.
      const merged = new Map();
      const flowEdges = [];
      for (const edge of runtimeEdges) {
        if (edge.directions || !edge.id) { flowEdges.push(edge); continue; }
        const other = edge.from === node.id || (within(edge.from, node.id) && !within(edge.to, node.id)) ? edge.to : edge.from;
        const key = JSON.stringify([edge.kind, other]);
        if (!merged.has(key)) merged.set(key, []);
        merged.get(key).push(edge);
      }
      for (const group of merged.values()) {
        if (group.length < 2) { flowEdges.push(group[0]); continue; }
        const directions = group.map(edge => ({ from: edge.from, to: edge.to, counts: edgeCounts(edge), relations: [edge] }));
        flowEdges.push({ ...group[0], directions, bidirectional: true });
      }
      const titles = relationTitles([...staticEdges, ...flowEdges, ...hidden]);
      const crossing = edge => (edge.directions ?? [edge]).filter(crossesBox);
      const directionKind = edge => {
        const dirs = crossing(edge);
        const out = dirs.filter(direction), inc = dirs.filter(dir => !direction(dir));
        return out.length && inc.length ? 'both' : out.length ? 'outgoing' : 'incoming';
      };
      const strength = dir => Object.values(dir.counts ?? edgeCounts(dir)).reduce((sum, count) => sum + count, 0);
      const describe = dir => Object.entries(dir.counts ?? edgeCounts(dir)).filter(([, count]) => count)
        .map(([kind, count]) => `${kindName(kind)} ${count}`).join(', ') || 'no sites';
      // The stronger direction comes first so the row reads as mostly outgoing or mostly incoming.
      const bothSummary = edge => {
        const dirs = crossing(edge).map(dir => ({ dir, out: direction(dir) }));
        dirs.sort((a, b) => strength(b.dir) - strength(a.dir) || Number(b.out) - Number(a.out));
        return dirs.map(({ dir, out }) => `${out ? '→' : '←'} ${describe(dir)}`).join(' · ');
      };
      function render(parent, edge, kind = directionKind(edge)) {
        const details = add(parent, 'details', 'unified-panel-relation');
        const outgoing = kind === 'both' ? direction(crossing(edge).sort((a, b) => strength(b) - strength(a))[0]) :
          kind === 'outgoing';
        const matching = crossing(edge).find(dir => direction(dir) === outgoing) ?? edge;
        const id = outgoing ? matching.to : matching.from;
        const number = edge.number === undefined ? '' : `${edge.number}. `;
        const summary = add(details, 'summary', 'unified-panel-relation-summary',
          `${number}${titles.get(id) ?? id} · ${kind === 'both' ? bothSummary(edge) : edgeLabels(edge, true).full}`);
        summary.title = kind === 'both' ? 'This box and that box call each other. Expand for evidence in both directions.' :
          'Expand relation evidence';
        details.addEventListener('toggle', () => {
          if (edge.number !== undefined) details.append(button('Select relation', () => selectEdge(edge.id), 'unified-panel-link'));
          renderEvidence(details, edge, titles, node.id);
        }, { once: true });
      }
      const groups = [['outgoing', 'Outgoing'], ['incoming', 'Incoming'], ['both', 'Both directions']];
      const none = !visible.length && !hidden.length && !flowEdges.length;
      const relations = fold(parent, 'Relations', staticEdges.length);
      if (none) {
        relations.textContent = 'No relations to other boxes were recorded.';
        relations.title = 'Code can also be connected through configuration (for example a router file), dependency injection, ' +
          'events or framework conventions, which static analysis does not record.';
      }
      else if (staticEdges.length) for (const [kind, label] of groups) {
        const items = staticEdges.filter(edge => directionKind(edge) === kind);
        if (kind === 'both' && !items.length) continue;
        add(relations, 'h5', 'unified-panel-direction', label);
        if (!items.length) note(relations, 'No visible static relations in this direction.');
        capped(relations, items, (edge, host) => render(host, edge, kind));
      }
      if (hidden.length) {
        const weaker = fold(parent, 'Weaker relations hidden from the map', hidden.length);
        capped(weaker, hidden, (edge, host) => render(host, edge));
      }
      if (flowEdges.length) {
        const flows = fold(parent, 'Runtime flows', flowEdges.length);
        for (const [kind, label] of groups) {
          const items = flowEdges.filter(edge => directionKind(edge) === kind);
          if (!items.length) continue;
          add(flows, 'h5', 'unified-panel-direction', label);
          capped(flows, items, (edge, host) => render(host, edge, kind));
        }
      }
    }
    function renderEvidence(parent, edge, titles, selected) {
      const directions = edge.directions ?? [{ from: edge.from, to: edge.to, relations: [edge] }];
      for (const { from, to, relations } of directions) {
        if (from !== selected) endpoint(parent, from, 'From', titles);
        if (to !== selected) endpoint(parent, to, 'To', titles);
        for (const relation of relations) {
          if (relation.change) {
            note(parent, kindName(edgeKind(relation)) + ' · ' + changeLabels[relation.change.status]);
            changes(parent, relation.change, 'relation', false);
          }
          evidence(parent, relation);
        }
      }
    }
    // A type name opens its fields in place (at most 12, then +N more); a name the analysis did not describe stays text.
    function knownType(text) {
      const types = journeyData?.types ?? {};
      const name = Object.hasOwn(types, text) ? text : String(text).match(/[A-Za-z_][\w.]*/gu)?.find(token => Object.hasOwn(types, token));
      return name && types[name];
    }
    function typeLink(parent, text) {
      const shape = knownType(text);
      if (!shape) return add(parent, 'span', 'unified-journey-type', String(text));
      let open;
      const toggle = button(String(text), () => {
        if (open) {
          open.remove();
          open = undefined;
        } else {
          open = add(parent, 'div', 'unified-journey-fields');
          const fields = Array.isArray(shape.fields) ? shape.fields : [];
          const list = add(open, 'ul', 'unified-doc-list');
          for (const field of fields.slice(0, 12)) {
            // A field whose type the journey describes links to it; any other field stays one plain line.
            if (!knownType(field.type)) add(list, 'li', 'unified-panel-note', `${field.name}: ${field.type}`);
            else typeLink(add(list, 'li', 'unified-panel-note', `${field.name}: `), field.type);
          }
          const more = (Number.isSafeInteger(shape.more) ? shape.more : 0) + Math.max(0, fields.length - 12);
          if (!fields.length && !more) add(list, 'li', 'unified-panel-note', 'No fields recorded.');
          if (more) add(list, 'li', 'unified-panel-note', `+${more} more`);
          if (shape.file) location(open, 'Defined · ', shape.file, shape.line);
        }
        toggle.setAttribute('aria-expanded', String(!!open));
      }, 'unified-panel-link unified-journey-type');
      toggle.setAttribute('aria-expanded', 'false');
      parent.append(toggle);
      return toggle;
    }
    const endpointAt = (file, lines) => [...endpointsById.values()].find(item =>
      item.handler?.file === file && lines.includes(item.handler.line));
    if (journeyEndpoint) {
      const steps = Array.isArray(journeyEndpoint.steps) ? journeyEndpoint.steps : [];
      const fromNode = journey.from && nodes.get(journey.from);
      const titles = boxTitles([...visible, ...steps.map(item => nodes.get(item.box)).filter(Boolean),
        ...(fromNode ? [fromNode] : [])], nodes);
      panel.append(button(fromNode ? `← ${titles.get(fromNode.id)}` : '← Back', closeJourney, 'unified-panel-link unified-journey-back'));
      heading(panel, journeyEndpoint.id);
      note(panel, journeyEndpoint.steps?.some?.(step => step.inferred) ? 'From recorded calls and annotations; steps marked inferred follow a stated rule. The map shows the boxes of this journey.' : 'From recorded calls and annotations. The map shows the boxes of this journey.');
      const list = add(panel, 'ol', 'unified-journey-steps');
      let shownRule;
      steps.forEach(item => {
        const row = add(list, 'li', 'unified-journey-step');
        const head = add(row, 'div', 'unified-journey-step-head');
        add(head, 'span', 'unified-doc-status unified-journey-role', String(item.role));
        add(head, 'strong', '', titles.get(item.box) ?? String(item.box));
        if (item.function) add(row, 'div', 'unified-journey-function', item.function);
        if (item.in || item.out) add(row, 'div', 'unified-panel-note unified-journey-io', `${item.in ?? '—'} → ${item.out ?? '—'}`);
        location(row, '', item.file, item.line);
        // A bridged step (port -> implementation) is inferred, not a recorded call: say so and name the rule.
        if (item.inferred) {
          const tag = add(row, 'span', 'unified-doc-status unified-journey-inferred', 'inferred');
          tag.title = item.inferred.rule ?? 'Inferred by a rule, not by a recorded call.';
          if (item.inferred.rule && item.inferred.rule !== shownRule) add(row, 'div', 'unified-panel-note', item.inferred.rule);
          shownRule = item.inferred.rule;
        }
        if (item.note) note(row, item.note);
      });
      const { input = {}, output = {} } = journeyEndpoint;
      const incoming = section('Input');
      const params = [...(input.path ?? []).map(param => ['Path', param]), ...(input.query ?? []).map(param => ['Query', param])];
      for (const [kind, param] of params) {
        const row = add(incoming, 'div', 'unified-panel-endpoint');
        add(row, 'span', 'unified-panel-label', `${kind} · ${param.name}: `);
        typeLink(row, param.type);
      }
      if (input.body?.type) {
        const row = add(incoming, 'div', 'unified-panel-endpoint');
        add(row, 'span', 'unified-panel-label', 'Body · ');
        typeLink(row, input.body.type);
      }
      if (input.injected?.length) note(incoming, `Injected · ${input.injected.join(', ')}`);
      if (!params.length && !input.body?.type && !input.injected?.length) note(incoming, 'No input was recorded.');
      const outgoing = section('Output');
      if (output.type) {
        const row = add(outgoing, 'div', 'unified-panel-endpoint');
        add(row, 'span', 'unified-panel-label', 'Returns · ');
        typeLink(row, output.type);
      }
      if (output.status) note(outgoing, `Status · ${output.status}`);
      if (output.errors?.length) note(outgoing, `Errors · ${output.errors.join(', ')}`);
      if (!output.type && !output.status && !output.errors?.length) note(outgoing, 'No output was recorded.');
      const operations = Array.isArray(journeyEndpoint.store) ? journeyEndpoint.store : [];
      if (operations.length) {
        const stores = section('Store operations');
        const storeList = add(stores, 'ul', 'unified-doc-list');
        capped(storeList, operations, (operation, host) => {
          const row = add(host, 'li', 'unified-proof-file');
          add(row, 'span', 'unified-doc-status', String(operation.op));
          row.append(' ' + (nodes.get(operation.store)?.title ??
            String(operation.store).replace(/^box:@runtime\//u, '')));
          location(row, '', operation.file, operation.line);
        }, 5);
      }
      return;
    }
    const activeEdge = (graph.edges || []).find(edge => edge.id === edgeSelection);
    if (activeEdge) {
      heading(panel, edgeLabels(activeEdge, true).full);
      const titles = relationTitles([activeEdge]);
      const entries = activeEdge.directions?.flatMap(dir => dir.relations) ?? [activeEdge];
      if (entries.length > 1) {
        const detail = section('Relation evidence');
        if (activeEdge.change?.status === 'mixed') note(detail, changeLabels.mixed);
        renderEvidence(detail, activeEdge, titles);
      }
      else {
        const [relation] = entries;
        endpoint(panel, relation.from, 'From', titles);
        endpoint(panel, relation.to, 'To', titles);
        if (relation.change) changes(section('Comparison'), relation.change, 'relation');
        evidence(section(relation.kind === 'inferred' ? 'Analysis relation' :
          relation.kind === 'calls' ? { renders: 'Render sites', references: 'References' }[edgeKind(relation)] ?? 'Call sites' :
            'Runtime evidence'), relation);
      }
      return;
    }
    // Fan-in and fan-out of a box over the arrows of the current view, with the transitive reach each way.
    function connections(node) {
      const hops = [];
      for (const edge of graph.edges ?? []) {
        for (const direction of edge.directions ?? [edge]) {
          if (direction.from === direction.to) continue;
          const kinds = new Set((direction.relations ?? [direction]).map(relation => isRuntimeEdge(relation) ?
            kindName(relation.kind) : { calls: 'call', renders: 'render', references: 'reference' }[edgeKind(relation)] ?? edgeKind(relation)));
          hops.push({ from: direction.from, to: direction.to, kinds: [...kinds] });
        }
      }
      const reach = side => {
        const [near, far] = side === 'up' ? ['to', 'from'] : ['from', 'to'];
        const seen = new Set([node.id]);
        for (const queue = [node.id]; queue.length;) {
          const current = queue.pop();
          for (const hop of hops) if (hop[near] === current && !seen.has(hop[far])) { seen.add(hop[far]); queue.push(hop[far]); }
        }
        return seen.size - 1;
      };
      const part = add(panel, 'section', 'unified-panel-section unified-connections');
      heading(part, 'Connections');
      const lists = [['Called by', 'to', 'from'], ['Calls', 'from', 'to']].map(([title, near, far]) => {
        const rows = new Map();
        for (const hop of hops) if (hop[near] === node.id) {
          rows.set(hop[far], [...new Set([...(rows.get(hop[far]) ?? []), ...hop.kinds])]);
        }
        return [title, rows];
      });
      if (!lists.some(([, rows]) => rows.size)) {
        note(part, 'No recorded calls in or out at this level.');
        return;
      }
      const titles = boxTitles([...visible, ...lists.flatMap(([, rows]) => [...rows.keys()].map(id => nodes.get(id)).filter(Boolean))], nodes);
      for (const [title, rows] of lists) {
        const list = group(part, `${title} (${rows.size})`);
        if (!rows.size) note(list, 'None');
        for (const [id, kinds] of rows) {
          const row = add(list, 'div', 'unified-connection');
          row.append(button(titles.get(id) ?? id, () => select(id), 'unified-panel-link'));
          add(row, 'span', 'unified-connection-kind', kinds.join(' · '));
        }
      }
      note(part, `Reach: ${reach('up')} upstream · ${reach('down')} downstream`);
    }
    // The body of a box: heading, explain bar, the Intent / Code / Proof summary and the three sections.
    // `scoped` is true for the overview of a box the user opened as root (nothing selected inside it).
    function boxBody(node, scoped) {
      const crumb = add(panel, 'nav', 'unified-panel-breadcrumb');
      crumb.setAttribute('aria-label', 'Component breadcrumb');
      const go = scoped ? id => (openScope ?? select)(id) : id => select(id);
      crumb.append(button('Repository', () => go(undefined), 'unified-panel-link'));
      const ancestors = path(node.id);
      const breadcrumbTitles = boxTitles([...visible, ...ancestors], nodes);
      for (const ancestor of ancestors) {
        add(crumb, 'span', '', ' / ');
        crumb.append(button(breadcrumbTitles.get(ancestor.id), () => go(ancestor.id), 'unified-panel-link'));
      }
      const boxTitle = scoped ? `Inside ${breadcrumbTitles.get(node.id)}` : breadcrumbTitles.get(node.id);
      const boxHealth = healthBox(health, node.id);
      if (boxHealth && boxHealth.score !== 100) {
        const titleRow = add(panel, 'div', 'unified-box-title-row');
        heading(titleRow, boxTitle);
        const ringWrap = add(titleRow, 'span', 'unified-box-health-ring');
        ringWrap.title = HEALTH_HELP;
        ringWrap.append(healthRing(boxHealth.score, 32));
      } else {
        heading(panel, boxTitle);
      }
      if (roleNames.has(node.id)) {
        const role = note(panel, `AI · ${roleNames.get(node.id)}`);
        role.className += ' unified-role';
        role.title = 'Written by an AI from the cited facts. The title above comes from the code.';
      }
      if (scoped) {
        const shown = visible.filter(item => item.id !== node.id).length;
        const arrows = (graph.edges ?? []).length;
        note(panel, `Level ${boxLevel(nodes, node.id)} inside ${ancestors.map(item => breadcrumbTitles.get(item.id)).join(' › ')}: ` +
          `${shown} ${shown === 1 ? 'box' : 'boxes'} and ${arrows} ${arrows === 1 ? 'arrow' : 'arrows'} shown.`);
      }
      if (explain) {
        const actions = add(panel, 'div', 'unified-explain-bar');
        const busy = explainBusy(explain.state);
        // Once a current summary is shown, the button has done its job; only the status stays.
        if (!busy && !(explain.result && !explain.stale)) {
          const run = button(scoped ? 'Explain this level' : 'Explain this box', explain.run, 'button unified-explain-run');
          run.disabled = !!explain.disabled;
          if (explain.disabled) run.title = explain.disabled;
          actions.append(run);
        }
        appendExplainStatus(actions, explain);
      }
      const boxFileSet = new Set(node.files ?? []);
      if (boxFileSet.size && Array.isArray(features) && features.length && onOpenFeature) {
        const boxFeatures = features.filter(f => (f.files ?? [f.file]).some(file => boxFileSet.has(file)));
        if (boxFeatures.length) {
          const holder = add(panel, 'div', 'unified-panel-group unified-part-of-features');
          add(holder, 'h4', 'unified-doc-heading', 'Part of these features');
          const ul = add(holder, 'ul', 'unified-doc-list unified-feature-links');
          capped(ul, boxFeatures, (feat, host) => {
            const li = add(host, 'li', '');
            const hitFile = (feat.files ?? [feat.file]).find(file => boxFileSet.has(file));
            const link = button(feat.name, () => onOpenFeature(feat, { highlightFile: hitFile }), 'unified-panel-link unified-feature-link');
            link.title = `${feat.qualifiedName} · touches ${feat.filesTouched} ${feat.filesTouched === 1 ? 'file' : 'files'}`;
            li.append(link);
          }, 10);
        }
      }
      const summary = add(panel, 'div', 'unified-panel-summary');
      if (!scoped) connections(node);
      healthSection(node);
      newOnHeadSection(node);
      const intentSection = section('Intent · documents');
      const structure = docStructure?.byBox[node.id];
      if (!(structure?.catalog || structure?.readme || structure?.steps?.length || structure?.mentions?.length ||
          intent?.byBox[node.id]?.length)) {
        note(intentSection, 'No document describes this box.');
      }
      const intentGroup = strongestFirst(group);
      structureForBox(intentSection, structure, intentGroup);
      documents(intentSection, node, intentGroup);
      // Summary first: the heading and the strongest document stay open, the rest waits behind one click.
      const rest = [...intentSection.children].slice(2);
      if (rest.length) {
        const more = add(intentSection, 'details', 'unified-intent-more');
        add(more, 'summary', 'unified-panel-link', `More from the documents (${rest.length})`);
        more.append(...rest);
      }

      const code = section('Code · source of truth');
      if (node.source === 'runtime') note(code, `Runtime ${node.kind}`);
      if (node.id === outside) note(code, outsideCaption);
      if (node.sharedBy === 'manifest' && node.declaredBy?.length) {
        note(code, `Shared because it is declared as a dependency by ${node.declaredBy.map(item => item.title).join(', ')} ` +
          '(package.json). No calls into it were resolved in this analysis.');
      }
      const fallback = structure?.readme?.text || structure?.catalog?.responsibility;
      const analysisDescription = node.source === 'runtime' ? node.componentDescription : node.description;
      if (node.source === 'runtime' && node.description) note(code, node.description);
      if (analysisDescription) longNote(code, analysisDescription);
      // The Intent section already quotes this text, so Code only points to it.
      if (!analysisDescription && fallback) {
        note(code, structure.readme?.text ? 'Described in Intent (README).' : 'Described in Intent (module catalog).');
      } else if (!node.description && !analysisDescription) note(code, 'No description was recorded for this box.');
      if (node.change) {
        const comparison = group(code, 'Comparison');
        changes(comparison, node.change, 'box');
        const renames = node.change.renames ?? (node.change.renamedFrom === undefined ? [] :
          [{ base: node.change.renamedFrom, head: node.title }]);
        if (model.comparison) for (const { base, head } of renames) {
          note(comparison, head === node.title ? `Named ${base} in ${model.comparison.base}` :
            `Analysis component ${head} was named ${base} in ${model.comparison.base}`);
        }
      }
      const folderOf = file => file.split('/').slice(-2, -1)[0] ?? '';
      for (const moved of node.movedIn ?? []) {
        note(code, `Moved here: ${moved.file.split('/').at(-1)} (the analysis grouped it with ${moved.fromTitle}; ` +
          `it sits in ${folderOf(moved.file)}/).`);
      }
      for (const moved of node.movedOut ?? []) {
        note(code, `${moved.file.split('/').at(-1)} is shown in ${moved.toTitle} (it sits outside this folder).`);
      }
      if (node.strays?.length) note(code, `Outside this folder: ${node.strays.map(file => file.split('/').at(-1)).join(', ')}.`);
      if (node.split) note(code, 'This component contains files owned by more than one runtime box.');
      if (structure?.undescribedCalls?.length) {
        undescribed(fold(code, 'Calls no use case describes', structure.undescribedCalls.length), structure.undescribedCalls);
      }
      // Runtime boxes can flatten an analysis component; collect surviving descendant key entities too.
      const seenEntities = new Set();
      const entities = [...nodes.values()].filter(n => within(n.id, node.id))
        .flatMap(n => (n.keyEntities ?? []).map(entity => ({ ...entity, revisionSide: n.revisionSide })))
        .filter(entity => {
          const key = JSON.stringify([entity.qualifiedName, entity.file, entity.line, entity.revisionSide]);
          return !seenEntities.has(key) && seenEntities.add(key);
        });
      const ranked = !entities.length && node.mostCalledFiles?.length;
      const files = group(code, ranked ? 'Most-called files' : 'Key files');
      capped(files, entities, (entity, host) => {
        const item = add(host, 'div', 'unified-panel-key-file');
        note(item, entity.qualifiedName);
        location(item, '', entity.file, entity.line, entity.revisionSide);
      }, 3);
      if (ranked) {
        files.children[0].title = 'Derived from the call graph. Ranked by incoming calls from outside this box, then by method count.';
        capped(files, node.mostCalledFiles, (file, host) =>
          host.append(button(file, () => openCode(file, 1, node.revisionSide), 'unified-panel-location')), 3);
      } else if (!seenEntities.size) note(files, 'The analysis recorded no key entities for this box.');
      const allFiles = add(files, 'details', 'unified-panel-details');
      add(allFiles, 'summary', '', node.files?.length === 1 ? 'The 1 file' : `All ${node.files?.length || 0} files`);
      allFiles.addEventListener('toggle', () => {
        for (const file of node.files || []) location(allFiles, '', file, 1, node.revisionSide);
        if (!node.files?.length) note(allFiles, 'No source files are associated with this box.');
      }, { once: true });
      if (node.unanalysedFiles?.length) {
        const missing = fold(code, 'Not analysed', countOf(node.unanalysedFiles.length, 'file'));
        note(missing, 'No functions or classes found, so calls to and from these files are not recorded.');
        capped(missing, node.unanalysedFiles, (file, host) => location(host, '', file, 1, node.revisionSide));
      }
      const methodOrder = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 };
      const handles = (Array.isArray(journeyData?.byBox?.[node.id]?.handles) ? journeyData.byBox[node.id].handles : [])
        .filter(id => endpointsById.has(id))
        .sort((a, b) => {
          const x = endpointsById.get(a), y = endpointsById.get(b);
          return (y.clients?.length ? 1 : 0) - (x.clients?.length ? 1 : 0) || String(x.path).localeCompare(String(y.path)) ||
            (methodOrder[x.method] ?? 9) - (methodOrder[y.method] ?? 9);
        });
      if (handles.length && openJourney) {
        const data = fold(code, 'Data journeys', handles.length);
        capped(data, handles, (id, host) => host.append(button(id, () => openJourney(id), 'unified-panel-link unified-journey-open')), 3);
      } else if (journeys?.error && openJourney) {
        note(fold(code, 'Data journeys'), journeys.error);
      }
      if (scoped) note(code, 'Select a box inside to list its arrows with their evidence.');
      else renderRelations(code, node);

      const proof = section('Proof · tests');
      const tests = node.testFiles ?? [];
      const primaryOf = n => (n.testFiles ?? []).filter(test => test.primary).length;
      const own = primaryOf(node);
      const subtree = [...nodes.values()].filter(n => within(n.id, node.id)).reduce((sum, n) => sum + primaryOf(n), 0);
      const parts = subtree - own;
      if (!own && parts) {
        // The summary row counts the parts, so the section names them: the top three as buttons, the rest folded.
        const perPart = (node.children ?? []).map(child => nodes.get(child?.id ?? child)).filter(Boolean)
          .map(child => ({ child, count: [...nodes.values()].filter(n => within(n.id, child.id)).reduce((sum, n) => sum + primaryOf(n), 0) }))
          .filter(entry => entry.count).sort((a, b) => b.count - a.count);
        const partTitles = boxTitles(perPart.map(entry => entry.child), nodes);
        note(proof, `${subtree} primary test ${subtree === 1 ? 'file' : 'files'} target its parts:`);
        const partList = add(proof, 'ul', 'unified-doc-list');
        capped(partList, perPart, (entry, host) => {
          const item = host.tag === 'ul' ? add(host, 'li') : host;
          item.append(button(`${partTitles.get(entry.child.id) ?? entry.child.title} · ${entry.count}`, () => go(entry.child.id), 'unified-panel-link'));
        }, 3);
      } else if (!tests.length && !parts) note(proof, 'No test file targets this box.');
      for (const [primary, title] of [[true, 'Primary tests'], [false, 'Additional tests']]) {
        const entries = tests.filter(test => Boolean(test.primary) === primary);
        if (!entries.length) continue;
        const list = add(primary ? group(proof, title) : fold(proof, title, entries.length), 'ul', 'unified-doc-list');
        capped(list, entries, (test, host) => {
          const item = add(host, 'li', 'unified-proof-file');
          location(item, '', test.file, test.line, 'head');
          const chip = add(item, 'span', 'unified-doc-status', testMatchLabels[test.method] ?? test.method);
          if (testMatchHelp[test.method]) chip.title = testMatchHelp[test.method];
        }, 3);
      }
      if (node.supportFiles?.length) {
        const support = fold(proof, 'Test support', node.supportFiles.length);
        support.children[0].title = 'Setup and helpers, not tests';
        capped(support, node.supportFiles, (file, host) => location(host, '', file, 1, 'head'));
      }
      proof.children[0].title = 'Test files show what is exercised, not that it passes.';
      const reportCount = model.testFiles?.reportCount || model.testFiles?.reports?.length;
      if (reportCount) testReports(fold(proof, 'Test reports', reportCount));
      if (explain) renderExplanation(panel, explain, { openCode, openDocStructure });

      // Intent / Code / Proof in one line each, with the same glyphs and counts as the card marks.
      const claims = intent?.byBox[node.id]?.length ?? 0;
      const marks = cardMarks({ ...node, documented: Boolean(structure?.catalog || structure?.readme || structure?.mentions?.length),
        documentCounts: documentCounts(intent)[node.id], outsideRunning: within(node.id, outside), subtreeTests: subtree }).marks;
      const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
      const documentParts = [structure?.catalog && ((structure.catalog.id ?? structure.catalog.name) ?
        `module ${structure.catalog.id ?? structure.catalog.name}` : 'module catalog'), structure?.readme && 'README',
        structure?.steps?.length && plural(structure.steps.length, 'use-case step'),
        structure?.mentions?.length && plural(structure.mentions.length, 'document mention'), claims && plural(claims, 'doc claim')]
        .filter(Boolean);
      const arrows = scoped ? (graph.edges ?? []).length : touchingEdges(node).length;
      const codeText = [`${plural(node.files?.length || 0, 'file')} · ${plural(node.methods?.length || 0, 'method')}`,
        node.unanalysedFiles?.length && `${node.unanalysedFiles.length} not analysed`,
        node.children?.length && `${node.children.length} ${node.children.length === 1 ? 'box' : 'boxes'} inside`,
        `${plural(arrows, 'arrow')} at this level`].filter(Boolean).join(' · ');
      const proofText = [own ? plural(own, 'primary test file') + (parts ? ` · ${parts} more in its parts` : '') :
        parts ? plural(parts, 'primary test file') + ' in its parts' : 'No test file targets this box.', node.supportFiles?.length && plural(node.supportFiles.length, 'test support file')]
        .filter(Boolean).join(' · ');
      const dataInfo = journeyData?.byBox?.[node.id];
      // A few type names say more than a count; many names say less (they read like a random alphabetical sample).
      const names = list => {
        const all = Array.isArray(list) ? list : [];
        return all.length <= 3 ? all.join(', ') : `${all.length} types`;
      };
      const dataParts = dataInfo ? [dataInfo.inTypes?.length && `in ${names(dataInfo.inTypes)}`,
        dataInfo.outTypes?.length && `out ${names(dataInfo.outTypes)}`, dataInfo.writes && `writes ${dataInfo.writes}`,
        dataInfo.reads && `reads ${dataInfo.reads}`].filter(Boolean) : [];
      if (dataInfo?.handles?.length > 3 || (!dataParts.length && dataInfo?.handles?.length)) {
        dataParts.unshift(plural(dataInfo.handles.length, 'endpoint'));
      }
      const rows = [['Intent', documentParts.length ? documentParts.join(' · ') : 'No document describes this box.', intentSection],
        ['Code', codeText, code], ['Proof', proofText, proof]];
      rows.forEach(([label, text, target], index) => {
        const row = button('', () => {
          for (const folded of target.querySelectorAll?.('.unified-panel-fold') ?? []) folded.open = true;
          target.scrollIntoView?.({ block: 'start' });
        }, 'unified-summary-row');
        const glyph = element('span', `unified-mark unified-mark-${label.toLowerCase()} is-${marks[index][1]}`);
        glyph.setAttribute('aria-hidden', 'true');
        row.append(glyph, element('strong', '', label), element('span', '', ' ' + text));
        if (label === 'Code' && dataParts.length) row.append(element('span', 'unified-summary-data', 'Data · ' + dataParts.join(' · ')));
        summary.append(row);
      });
    }

    const boxInsights = box => {
      const files = new Set(box.files ?? []);
      renderInsightsCard(panel, insightsIn(insights, file => files.has(file)), openCode);
    };
    const node = nodes.get(selected);
    if (node) {
      boxBody(node, false);
      boxInsights(node);
      return;
    }
    const scopeNode = scope && nodes.get(scope);
    if (scopeNode) {
      boxBody(scopeNode, true);
      boxInsights(scopeNode);
      return;
    }
    renderGlanceCard(panel, { health, delta: model.comparison && compareScores(compareHealth), readiness });
    renderInsightsCard(panel, insightsIn(model.comparison ? [] : insights), openCode);
    const descText = model.description || 'The analysis recorded no repository description. Analyze the repository again to refresh it.';
    const descWrap = add(panel, 'div', 'unified-repo-desc');
    const descEl = add(descWrap, 'p', 'unified-panel-note unified-desc-text', descText);
    if (descText.length > 140) {
      descEl.classList.add('is-clamped');
      let expanded = false;
      const toggle = button('More', () => {
        expanded = !expanded;
        descEl.classList.toggle('is-clamped', !expanded);
        toggle.textContent = expanded ? 'Less' : 'More';
      }, 'unified-panel-link unified-desc-toggle');
      descWrap.append(toggle);
    }
    if (model.fromDocs && model.descriptionSource) {
      const { file, line } = model.descriptionSource;
      docLink(descWrap, { doc: file, line }, line, `From docs: ${file}:${line}`);
    }
    healthSection();
    newOnHeadSection();
    if (explain) renderExplanation(panel, explain, { openCode, openDocStructure });
    const runtime = (model.nodes || []).filter(n => n.source === 'runtime');
    const runtimeTotal = runtime.length + (model.flows || []).length;
    const running = fold(panel, 'Running system', runtimeTotal || '0');
    if (runtimeBuild) running.append(runtimeBuildNotice(runtimeBuild));
    else note(running, `${runtime.length} runtime boxes · ${(model.flows || []).length} runtime flows`);
    const documented = docStructure ? docStructure.matchedCount + (docStructure.withoutCode?.length ?? 0) : 0;
    const docsFold = fold(panel, 'Documents', documented || '0');
    documents(structureOverview(docsFold));
    const proofTotal = model.testFiles ? (model.testFiles.attachedCount ?? 0) + (model.testFiles.unattachedCount ?? 0) : 0;
    const proof = fold(panel, 'Proof', proofTotal || '0');
    if (!model.testFiles) note(proof, 'Test file inventory unavailable.');
    else {
      const { attachedCount, unattachedCount, unattachedReasons, reportCount, partial } = model.testFiles;
      note(proof, `${countOf(attachedCount, 'test file')} attached · ${unattachedCount} not`);
      const reasons = Object.entries(unattachedReasons ?? {});
      const more = fold(proof, 'Test file details', reasons.length + (reportCount ? 1 : 0));
      for (const [reason, count] of reasons) note(more, `${count} · ${reason}`);
      if (partial) note(more, 'The test file inventory is partial.');
      if (!reportCount) note(more, 'No test reports were found.');
      else testReports(more);
    }
    notAttached();
    const components = (model.nodes || []).filter(n => n.kind === 'component')
      .sort((a, b) => (b.files?.length || 0) - (a.files?.length || 0) || (b.methods?.length || 0) - (a.methods?.length || 0) || a.title.localeCompare(b.title)).slice(0, 8);
    const largest = fold(panel, 'Largest components', components.length);
    const titles = boxTitles(components, nodes);
    for (const component of components) {
      largest.append(button(titles.get(component.id), () => select(component.id), 'unified-panel-link'));
      counts(largest, component);
    }
    if (!components.length) note(largest, 'No analysis components were recorded. Analyze the repository again.');
    const c = model.coverage || {};
    const coverageCount = Number.isFinite(c.analyzed) && Number.isFinite(c.total_files)
      ? `${c.analyzed}/${c.total_files}`
      : (Number.isFinite(c.total_files) ? c.total_files : '0');
    const coverage = fold(panel, 'File coverage', coverageCount);
    if (!Object.keys(c).length) note(coverage, 'Coverage was not reported. Analyze the repository again to refresh the analysis.');
    else note(coverage, Number.isFinite(c.analyzed) && Number.isFinite(c.total_files) ?
      `${c.analyzed} of ${countOf(c.total_files, 'file')} analysed` : 'Coverage was only partly reported.');
    const detail = fold(coverage, 'Coverage details');
    const metric = (label, value) => note(detail, `${label}: ${Number.isFinite(value) ? value : 'not reported'}`);
    metric('Total files', c.total_files);
    metric('Analysed', c.analyzed);
    metric('Not analysed', c.not_analyzed);
    for (const [reason, value] of Object.entries(c.not_analyzed_by_reason || {})) metric('Not analysed · ' + reason, value);
    if (model.coverageNote?.text) note(detail, model.coverageNote.text);
  }

  if (typeof module === 'object' && module.exports) module.exports = {
    measureCard, measuredCardSize, cardMarks, edgeLabels, agentFocusTarget, agentFocusNodes, groupDocumentClaims, documentCounts, evidencePayload,
    renderUnifiedInspector, boxTitles, arrangeGraph, hasIndependentRoots, graphStyle, routeEdges, elkRoutes, routeStyle,
    mapGraph, canvasLabel, labelFits, edgeKind, edgeWidth, anatomyLayout, storyLevel, structuralEdgeWidth, structuralRenderWidth, badgePoint, renderedRoute
  };
  else globalThis.createUnifiedView = createUnifiedView;
})();
