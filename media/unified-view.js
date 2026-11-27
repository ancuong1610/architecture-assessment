/* global cytoscape, ELK, UnifiedModel */
'use strict';

(function () {
  const layoutOptions = {
    'elk.algorithm': 'layered',
    'elk.direction': 'DOWN',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    'elk.layered.crossingMinimization.forceNodeModelOrder': 'true',
    'elk.spacing.nodeNode': '36',
    'elk.layered.spacing.nodeNodeBetweenLayers': '56',
    'elk.spacing.edgeNode': '18',
    'elk.spacing.edgeEdge': '12'
  };
  const outside = 'box:@cb-outside';
  const kindOnly = new Set(['actor', 'external', 'store']);
  const flowKinds = { runs: 'uses', http: 'HTTP', db: 'DB', llm: 'LLM', queue: 'queue', storage: 'storage' };
  const modes = [['same-level', 'Same level'], ['focused', 'Focused'], ['all', 'All']];
  const changeLabels = { added: 'Added', modified: 'Modified', deleted: 'Deleted', regrouped: 'Regrouped',
    unchanged: 'Unchanged', 'runtime-unavailable': 'Runtime unavailable', 'content-unknown': 'Content unknown' };
  const runtimeLabels = { available: 'Runtime available', detected: 'Runtime available', unavailable: 'Runtime unavailable',
    'runtime-unavailable': 'Runtime unavailable', 'not-detected': 'Runtime not detected' };
  const inferredRelation = edge => edge.siteCount || edge.sites?.length ?
    'Inferred relation' : 'Inferred relation (no call sites recorded)';
  const intentGroups = [['decision', 'Why'], ['requirement', 'Requires'], ['agent-rules', 'Rules'],
    ['plan/spec', 'Plans'], ['other', 'Described']];
  const statusIcons = { holds: '✓', contradicted: '!', 'not built': '○', unchecked: '?', pending: '…' };

  function groupDocumentClaims(entries) {
    const groups = new Map(intentGroups.map(([kind, label]) => [kind, { label, entries: [] }]));
    for (const entry of entries) (groups.get(entry.docKind) ?? groups.get('other')).entries.push(entry);
    return [...groups.values()].filter(group => group.entries.length);
  }

  function documentCounts(intent) {
    return Object.fromEntries(Object.entries(intent?.byBox ?? {}).map(([id, entries]) =>
      [id, { total: entries.length, contradicted: entries.filter(entry =>
        !entry.unanchored && (entry.verdicts ?? [entry]).some(verdict => verdict.status === 'contradicted')).length }]));
  }

  function documentBadges(counts) {
    if (!counts?.total) return [];
    const badges = [[`docs ${counts.total}`, 'unified-doc-count']];
    if (counts.contradicted) badges.push([`${counts.contradicted} contradicted`, 'unified-doc-count unified-doc-contradicted']);
    return badges;
  }

  const tour = [
    ['Map', 'Read the map from top to bottom. Scroll to zoom and drag the canvas to pan.'],
    ['Relations', 'Hover over a line to see its label and endpoints. Select a box to number its relations.'],
    ['Inspector', 'Open a numbered relation to see its evidence, then select a file and line to open the source.'],
    ['Edge modes', 'Use Edge mode to switch between sibling relations, focused relations and all visible relations.'],
    ['Expand', 'Double-click a box or select its plus button to expand it. Use the frame controls to fit or open its subtree.']
  ];

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function button(text, action, className = 'button') {
    const control = element('button', className, text);
    control.type = 'button';
    control.addEventListener('click', action);
    return control;
  }

  function icon(text, label, action, className = 'unified-icon') {
    const control = button(text, action, className);
    control.setAttribute('aria-label', label);
    control.title = label;
    return control;
  }

  function countLabel(node) {
    const change = node.change && changeLabels[node.change.status];
    if (node.source === 'runtime' && kindOnly.has(node.kind)) return change ?? '';
    const children = node.children.length;
    const files = node.files.length;
    return (change ? change + ' · ' : '') + (children ? `${children} component${children === 1 ? '' : 's'} · ` : '') +
      `${files} file${files === 1 ? '' : 's'}`;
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
    const countText = [counts, ...badges.map(([label]) => label)].filter(Boolean).join(' · ');
    const countWidth = measure(countText, 'counts') + badges.length * 10;
    const contentWidth = Math.max(...lines.map(measureTitle)) + headingSpace;
    const width = Math.max(200, Math.ceil(horizontalSpace + Math.max(contentWidth, countWidth)));
    const height = (node.expanded ? 54 : 64) + (lines.length - 1) * 18;
    return { kind, counts, badges, lines, width, height };
  }

  function measuredCardSize(card, bounds) {
    return { ...card, width: Math.max(200, Math.ceil(bounds.width)),
      height: Math.max(card.height, Math.ceil(bounds.height)) };
  }

  function edgeLabels(edge, hovered) {
    if (edge.kind === 'inferred') return { short: 'Inferred',
      full: hovered ? [inferredRelation(edge), edge.label].filter(Boolean).join(' · ') : '' };
    return {
      short: edge.kind === 'calls' ? '' : (Object.hasOwn(flowKinds, edge.kind) ? flowKinds[edge.kind] : edge.kind),
      full: hovered ? edge.label || edge.kind : ''
    };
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

  function evidencePayload(file, line, side = 'head', comparisonId) {
    return { file, line, side, ...(comparisonId !== undefined && { comparisonId }) };
  }

  function elkGraph(graph, sizes, extraWidth = new Map()) {
    const boxes = new Map(graph.nodes.map(node => {
      const { width, height } = sizes.get(node.id);
      const box = { id: node.id, width, height };
      if (node.expanded) {
        box.children = [];
        box.layoutOptions = {
          'elk.padding': `[top=${height + 8},left=18,bottom=18,right=${18 + (extraWidth.get(node.id) ?? 0)}]`,
          'elk.nodeSize.constraints': 'MINIMUM_SIZE',
          'elk.nodeSize.minimum': `(${width}, ${height})`
        };
      }
      return [node.id, box];
    }));
    const children = [];
    for (const node of graph.nodes) {
      const siblings = node.parent ? boxes.get(node.parent).children : children;
      siblings.push(boxes.get(node.id));
    }
    return { id: 'unified-root', layoutOptions, children,
      edges: graph.edges.map(edge => ({ id: edge.id, sources: [edge.from], targets: [edge.to] })) };
  }

  function graphPositions(layout) {
    const result = new Map();
    function visit(parent, x, y, depth) {
      for (const node of parent.children ?? []) {
        const left = x + node.x;
        const top = y + node.y;
        result.set(node.id, { x: left + node.width / 2, y: top + node.height / 2,
          width: node.width, height: node.height, depth });
        visit(node, left, top, depth + 1);
      }
    }
    visit(layout, 0, 0, 0);
    return result;
  }

  async function arrangeGraph(elk, graph, sizes) {
    const positions = graphPositions(await elk.layout(elkGraph(graph, sizes)));
    const extraWidth = new Map();
    for (const node of graph.nodes) {
      if (!node.expanded) continue;
      const missing = Math.ceil(sizes.get(node.id).width - positions.get(node.id).width);
      if (missing > 0) extraWidth.set(node.id, missing);
    }
    if (!extraWidth.size) return positions;
    // The layered algorithm can ignore a compound minimum when it lays out the hierarchy together.
    return graphPositions(await elk.layout(elkGraph(graph, sizes, extraWidth)));
  }

  function graphStyle(view) {
    const computed = getComputedStyle(view);
    const color = name => computed.getPropertyValue('--unified-' + name).trim();
    return [
      { selector: 'node', style: { shape: 'round-rectangle', 'background-color': color('card'),
        'border-width': 1.4, 'border-color': color('border'), width: 'data(width)', height: 'data(height)' } },
      { selector: 'node.unified-outside', style: { 'border-style': 'dotted', 'border-width': 2,
        'background-color': color('outside') } },
      { selector: 'node.unified-frame', style: { 'background-color': color('frame'), 'background-opacity': 0.74,
        'border-style': 'dashed', 'z-compound-depth': 'bottom', 'z-index': 'data(depth)' } },
      { selector: 'edge', style: { width: 1.5, 'curve-style': 'taxi', 'taxi-direction': 'vertical',
        'line-color': color('edge'), 'target-arrow-color': color('edge'), 'target-arrow-shape': 'triangle',
        'arrow-scale': 0.9 } },
      { selector: 'edge.unified-call', style: { 'line-style': 'dashed' } },
      { selector: 'edge.unified-active', style: { width: 2.6, 'line-color': color('accent'),
        'target-arrow-color': color('accent'), 'z-index': 1 } },
      { selector: 'node.unified-active', style: { 'border-color': color('accent'), 'border-width': 3 } },
      { selector: 'node.unified-dim', style: { 'background-opacity': 0.35, 'border-opacity': 0.42 } },
      { selector: 'edge.unified-dim', style: { opacity: 0.22 } },
      { selector: 'node.change-unchanged', style: { 'border-style': 'solid' } },
      { selector: 'node.change-added', style: { 'border-style': 'solid', 'border-color': color('added'), 'border-width': 2.5 } },
      { selector: 'node.change-modified', style: { 'border-style': 'dashed', 'border-color': color('modified'), 'border-width': 2.5 } },
      { selector: 'node.change-regrouped', style: { 'border-style': 'dashed', 'border-width': 2.5 } },
      { selector: 'node.change-deleted', style: { 'border-style': 'dotted', 'border-color': color('deleted'), 'border-width': 2.5,
        'background-opacity': 0.42 } },
      { selector: 'node.unified-active.change-added, node.unified-active.change-modified, node.unified-active.change-deleted',
        style: { 'border-width': 4 } },
      ...['added', 'modified', 'deleted'].map(status => ({ selector: 'edge.change-' + status, style: {
        'line-style': { added: 'solid', modified: 'dashed', deleted: 'dotted' }[status],
        'line-color': color(status), 'target-arrow-color': color(status), width: 2
      } })),
      { selector: 'edge.unified-inferred', style: { 'line-style': 'dotted' } },
      { selector: 'edge.unified-faint', style: { opacity: 0.27 } }
    ];
  }

  function createUnifiedView({ send, redraw, tourSeen = false, rememberTour = () => {}, onSelection = () => {} }) {
    let model, scoped, status, compareStatus, activeEdge, hoveredEdge, scope, elk, cy;
    let nodes = new Map();
    let intent, intentError, intentNote, comparisonId, comparisonKind, focusBinding, boxDocumentCounts = {};
    let imported, runtimeBuild;
    let graph = { nodes: [], edges: [] };
    const expanded = new Set();
    const picked = new Set();
    let mode = 'focused';
    let step = -1;
    let layoutKey, layoutPending, placedKey, frameRequest, focusBox, centreBox;
    let positions = new Map(), cardSizes = new Map();
    let measuringKey, measuringCards = new Map();
    let cardsDirty = true;
    const cards = new Map();
    const badges = new Map();

    const root = element('section', 'unified-view');
    root.setAttribute('aria-label', 'Unified architecture map');
    const toolbar = element('div', 'unified-toolbar');
    const crumbs = element('nav', 'unified-breadcrumb');
    crumbs.setAttribute('aria-label', 'Map scope');
    const controls = element('div', 'unified-tools');
    const modeLabel = element('label', 'unified-mode', 'Edge mode');
    const menu = element('select');
    for (const [value, label] of modes) {
      const option = element('option', '', label);
      option.value = value;
      menu.append(option);
    }
    menu.value = mode;
    menu.addEventListener('change', () => { mode = menu.value; refresh(); });
    const changesOption = element('option', '', 'Changes');
    changesOption.value = 'changes';
    const compare = button('Compare with…', () => send('unified-compare'));
    const swap = button('Swap', () => send('unified-swap'));
    const stop = button('Stop comparing', () => send('unified-stop'));
    const legend = element('div', 'unified-compare-legend');
    legend.setAttribute('aria-label', 'Architecture comparison');
    const runtimeLegend = element('div');
    runtimeLegend.setAttribute('role', 'group');
    runtimeLegend.setAttribute('aria-label', 'Running-system layer');
    const compareNotice = element('p', 'unified-compare-notice');
    modeLabel.append(menu);
    controls.append(compare, swap, stop, modeLabel, icon('−', 'Zoom out', () => zoom(1 / 1.25)),
      icon('+', 'Zoom in', () => zoom(1.25)), button('Fit', () => fit()), button('Take a tour', startTour));
    toolbar.append(crumbs, controls);
    const workspace = element('div', 'unified-workspace');
    const board = element('div', 'unified-board');
    const canvas = element('div', 'unified-canvas');
    const overlay = element('div', 'unified-overlay');
    const measuringArea = element('div', 'unified-measuring');
    measuringArea.setAttribute('aria-hidden', 'true');
    const state = element('p', 'unified-state');
    state.setAttribute('role', 'status');
    const panel = element('aside', 'unified-panel');
    panel.setAttribute('aria-label', 'Map inspector');
    const help = element('div', 'unified-help');
    help.hidden = true;
    help.append(element('h3', '', 'Map controls'));
    const shortcuts = element('dl');
    for (const [action, keys] of [['Select a box', 'Click or Enter'], ['Add to selection', 'Ctrl or Cmd + click'],
      ['Expand a box', 'Double-click or +'], ['Pan', 'Drag canvas'], ['Zoom', 'Scroll or toolbar'],
      ['Clear selection', 'Escape or click canvas'], ['Show controls', 'Hold H']]) {
      shortcuts.append(element('dt', '', action), element('dd', '', keys));
    }
    help.append(shortcuts);
    const guide = element('section', 'unified-tour');
    guide.hidden = true;
    guide.setAttribute('aria-label', 'Map tour');
    board.append(canvas, overlay, measuringArea, state, help, guide);
    overlay.addEventListener('wheel', event => {
      if (!cy) return;
      event.preventDefault();
      const { left, top } = canvas.getBoundingClientRect();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoom(factor, { x: event.clientX - left, y: event.clientY - top });
    }, { passive: false });
    workspace.append(board, panel);
    root.append(toolbar, legend, runtimeLegend, compareNotice, workspace);

    const measure = document.createElement('canvas').getContext('2d');
    const resize = new ResizeObserver(() => {
      if (cy && root.isConnected) { cy.resize(); placeOverlays(); }
    });
    resize.observe(canvas);
    const measureResize = new ResizeObserver(() => refresh(false));
    new MutationObserver(() => {
      if (cy && root.isConnected) cy.style().fromJson(graphStyle(root)).update();
    }).observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-vscode-theme-id'] });

    const editable = event => event.target instanceof Element && !!event.target.closest('input, select, textarea, [contenteditable]');
    window.addEventListener('keydown', event => {
      if (!root.isConnected || editable(event)) return;
      if (event.key.toLowerCase() === 'h' && !event.ctrlKey && !event.metaKey && !event.altKey) help.hidden = false;
      if (event.key === 'Escape' && !guide.hidden) { step = -1; renderTour(); }
      else if (event.key === 'Escape') select();
    });
    window.addEventListener('keyup', event => { if (event.key.toLowerCase() === 'h') help.hidden = true; });
    window.addEventListener('blur', () => { help.hidden = true; });

    function startTour(event) {
      if (!tourSeen) { tourSeen = true; rememberTour(); }
      step = 0;
      renderTour();
      if (event) guide.querySelector('.unified-tour-next')?.focus();
    }

    function renderTour() {
      guide.hidden = step < 0;
      for (const el of [board, panel, modeLabel]) el.classList.remove('unified-tour-target');
      root.classList.toggle('unified-tour-expand', step === 4);
      if (step < 0) return;
      [board, board, panel, modeLabel, board][step].classList.add('unified-tour-target');
      const [title, copy] = tour[step];
      const actions = element('div', 'unified-tour-actions');
      const back = button('Back', () => { step--; renderTour(); guide.querySelector('button:not(:disabled)')?.focus(); });
      back.disabled = step === 0;
      const next = button(step === tour.length - 1 ? 'Done' : 'Next', () => {
        step = step === tour.length - 1 ? -1 : step + 1;
        renderTour();
        if (step >= 0) guide.querySelector('.unified-tour-next')?.focus();
        else controls.lastElementChild.focus();
      }, 'button unified-tour-next');
      actions.append(back, next);
      const dismiss = icon('×', 'Close tour', () => { step = -1; renderTour(); controls.lastElementChild.focus(); });
      guide.replaceChildren(dismiss, element('p', 'unified-tour-progress', `${step + 1} of ${tour.length}`),
        element('h3', '', title), element('p', '', copy), actions);
    }

    function isWithin(id, ancestor) {
      for (let node = nodes.get(id); node; node = nodes.get(node.parent)) if (node.id === ancestor) return true;
      return false;
    }

    function setScoped() {
      scoped = scope ? { ...model, nodes: model.nodes.filter(node => node.id !== scope && isWithin(node.id, scope))
        .map(node => node.parent === scope ? { ...node, parent: null } : node) } : model;
      crumbs.replaceChildren(button('Repository', () => openScope(), 'unified-crumb'));
      const path = [];
      for (let node = nodes.get(scope); node; node = nodes.get(node.parent)) path.unshift(node);
      for (const node of path) {
        crumbs.append(element('span', 'unified-crumb-divider', '/'), button(node.title, () => openScope(node.id), 'unified-crumb'));
      }
      crumbs.lastElementChild.setAttribute('aria-current', 'location');
    }

    function openScope(id) {
      if (scope === id) return;
      scope = id;
      activeEdge = hoveredEdge = undefined;
      const hadSelection = picked.size > 0;
      picked.clear();
      setScoped();
      refresh();
      if (hadSelection) onSelection([]);
    }

    function select(id, additive = false) {
      if (id && !nodes.has(id)) return;
      const wasPicked = picked.has(id);
      if (!additive || !id) picked.clear();
      if (id && additive && wasPicked) picked.delete(id);
      else if (id) {
        if (scope && (id === scope || !isWithin(id, scope))) {
          scope = undefined;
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

    function selectEdge(id) {
      activeEdge = id;
      hoveredEdge = undefined;
      refresh();
    }

    function toggle(id) {
      if (!expanded.delete(id)) expanded.add(id);
      hoveredEdge = undefined;
      focusBox = id;
      refresh();
    }

    function initGraph() {
      cy = cytoscape({ container: canvas, elements: [], style: graphStyle(root),
        layout: { name: 'preset', fit: false }, minZoom: 0.15, maxZoom: 3,
        autoungrabify: true, autounselectify: true, boxSelectionEnabled: false });
      cy.on('render', () => {
        if (!frameRequest) frameRequest = requestAnimationFrame(() => { frameRequest = undefined; placeOverlays(); });
      });
      cy.on('tap', event => { if (event.target === cy) select(); });
      cy.on('tap', 'node', event => select(event.target.id(), event.originalEvent?.ctrlKey || event.originalEvent?.metaKey));
      cy.on('dbltap', 'node', event => {
        const node = nodes.get(event.target.id());
        if (node?.canExpand && !expanded.has(node.id)) toggle(node.id);
      });
      cy.on('tap', 'edge', event => selectEdge(event.target.id()));
      cy.on('mouseover mouseout', 'edge', event => {
        hoveredEdge = event.type === 'mouseover' ? event.target.id() : undefined;
        highlight();
      });
    }

    function zoom(factor, renderedPosition = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }) {
      if (cy) cy.zoom({ level: cy.zoom() * factor, renderedPosition });
    }

    function fit(id) {
      if (!cy?.nodes().length) return;
      const frame = id && cy.getElementById(id);
      cy.fit(frame ?? cy.elements(), 38);
    }

    function card(node, cardSize, measuring = false) {
      const entry = element('div', `unified-card${node.expanded ? ' unified-frame' : ''}`);
      entry.dataset.node = node.id;
      const { kind, counts, badges, lines, height } = cardSize;
      if (!measuring) entry.style.height = `${height}px`;
      const text = element('div', 'unified-card-copy');
      const heading = element('div', 'unified-card-heading');
      const title = button(lines.join('\n'), event => select(node.id, event.ctrlKey || event.metaKey), 'unified-box-title');
      title.title = node.title;
      if (node.change || badges.length) title.setAttribute('aria-label',
        [node.title, changeLabels[node.change?.status], ...badges.map(([label]) => label)].filter(Boolean).join(' · '));
      title.addEventListener('dblclick', () => { if (node.canExpand && !node.expanded) toggle(node.id); });
      heading.append(title);
      if (kind) heading.append(element('span', 'unified-kind', kind));
      text.append(heading);
      if (counts || badges.length) {
        const summary = element('span', 'unified-count', counts);
        for (const [label, className] of badges) {
          if (summary.childNodes.length) summary.append(' · ');
          summary.append(element('span', className, label));
        }
        text.append(summary);
      }
      entry.append(text);
      if (node.canExpand) {
        const buttons = element('div', 'unified-card-tools');
        if (node.expanded) {
          buttons.append(icon('i', `Inspect ${node.title}`, () => select(node.id)),
            icon('⌖', `Fit to ${node.title}`, () => fit(node.id)),
            icon('↗', `Open ${node.title} as root`, () => openScope(node.id)));
        }
        const expand = icon(node.expanded ? '−' : '+', `${node.expanded ? 'Collapse' : 'Expand'} ${node.title}`,
          event => { event.stopPropagation(); toggle(node.id); }, 'unified-icon unified-expand');
        expand.setAttribute('aria-expanded', String(node.expanded));
        buttons.append(expand);
        entry.append(buttons);
      }
      return entry;
    }

    function placeOverlays() {
      if (!cy) return;
      const scale = cy.zoom();
      overlay.style.setProperty('--unified-badge-scale', Math.min(1, scale));
      for (const [id, el] of cards) {
        const box = cy.getElementById(id).renderedBoundingBox({ includeLabels: false, includeOverlays: false });
        el.style.transform = `translate(${box.x1}px, ${box.y1}px) scale(${scale})`;
        el.style.width = `${box.w / scale}px`;
      }
      for (const [id, el] of badges) {
        const p = cy.getElementById(id).renderedMidpoint();
        if (Number.isFinite(p?.x) && Number.isFinite(p.y)) {
          el.style.left = p.x + 'px';
          el.style.top = p.y + 'px';
          el.hidden = false;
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
      cy.batch(() => {
        cy.nodes().forEach(node => {
          const id = node.id();
          const dimmed = highlightBoxes && !focus(id);
          node.toggleClass('unified-active', emphasized ? ends.includes(id) : picked.has(id));
          node.toggleClass('unified-dim', dimmed);
          cards.get(id)?.classList.toggle('unified-dim', dimmed);
          cards.get(id)?.querySelector('.unified-box-title')?.setAttribute('aria-pressed', String(picked.has(id)));
        });
        overlay.querySelectorAll('.unified-edge-badge').forEach(el => el.remove());
        badges.clear();
        for (const edge of graph.edges) {
          const active = emphasized ? emphasized.id === edge.id : edge.number !== undefined;
          const line = cy.getElementById(edge.id);
          const faint = mode === 'changes' && edge.change?.status === 'unchanged';
          line.toggleClass('unified-active', active);
          line.toggleClass('unified-faint', faint);
          line.toggleClass('unified-dim', mode !== 'changes' && highlightBoxes && !active);
          const hover = edge.id === hoveredEdge;
          const { short, full } = edgeLabels(edge, hover);
          if (!line.length || (edge.number === undefined && !short && !full)) continue;
          const badge = element('div', 'unified-edge-badge');
          const marker = element('div', 'unified-edge-marker');
          if (edge.number !== undefined) marker.append(element('span', 'unified-edge-number', edge.number));
          if (short) marker.append(element('span', 'unified-edge-kind', short));
          badge.append(marker);
          badge.classList.toggle('unified-dim', faint || mode !== 'changes' && highlightBoxes && !active);
          badge.classList.toggle('unified-hovered', hover);
          if (full) badge.append(element('span', 'unified-edge-label', full));
          badge.setAttribute('aria-hidden', 'true');
          overlay.append(badge);
          badges.set(edge.id, badge);
        }
      });
      placeOverlays();
    }

    function routeParallelEdges() {
      const tracks = new Map();
      const all = UnifiedModel.visibleGraph(scoped, { expanded, mode: 'all', separateInferred: true });
      for (const edge of all.edges) {
        const pair = JSON.stringify([edge.from, edge.to].sort());
        if (!tracks.has(pair)) tracks.set(pair, []);
        tracks.get(pair).push(edge.id);
      }
      cy.edges().removeStyle('curve-style taxi-direction taxi-turn taxi-turn-min-distance source-endpoint target-endpoint');
      for (const ids of tracks.values()) {
        if (ids.length < 2) continue;
        ids.forEach((id, index) => {
          const line = cy.getElementById(id);
          if (line.empty()) return;
          const [source, target] = [line.source(), line.target()];
          const a = source.position();
          const b = target.position();
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const horizontalGap = Math.abs(dx) - (source.outerWidth() + target.outerWidth()) / 2;
          const verticalGap = Math.abs(dy) - (source.outerHeight() + target.outerHeight()) / 2;
          const vertical = verticalGap >= horizontalGap;
          const lane = (index + 0.5) / ids.length;
          if (vertical ? dx === 0 && verticalGap > 0 : dy === 0 && horizontalGap > 0) {
            // Aligned boxes can use separate straight, orthogonal tracks with distinct attachment points.
            const offset = ((lane - 0.5) * 72) + 'px';
            const sign = Math.sign(vertical ? dy : dx);
            line.style({ 'curve-style': 'straight',
              'source-endpoint': vertical ? `${offset} ${sign * 50}%` : `${sign * 50}% ${offset}`,
              'target-endpoint': vertical ? `${offset} ${-sign * 50}%` : `${-sign * 50}% ${offset}` });
          } else {
            const forward = vertical ? dy >= 0 : dx >= 0;
            line.style({ 'taxi-direction': vertical ? 'vertical' : 'horizontal',
              'taxi-turn': `${20 + 60 * (forward ? lane : 1 - lane)}%`, 'taxi-turn-min-distance': 1 });
          }
        });
      }
    }

    function mount() {
      if (!root.isConnected || layoutKey !== placedKey) return;
      if (!cy) initGraph();
      const geometryChanged = canvas.dataset.layout !== placedKey;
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
        const edges = new Set(graph.edges.map(edge => edge.id));
        cy.edges().filter(edge => !edges.has(edge.id())).remove();
        cy.add(graph.edges.filter(edge => cy.getElementById(edge.id).empty()).map(edge => ({
          group: 'edges', data: { id: edge.id, source: edge.from, target: edge.to },
          classes: edge.kind === 'calls' ? 'unified-call' : edge.kind === 'inferred' ? 'unified-inferred' : ''
        })));
        for (const status of Object.keys(changeLabels)) {
          for (const node of graph.nodes) cy.getElementById(node.id).toggleClass('change-' + status, node.change?.status === status);
          for (const edge of graph.edges) cy.getElementById(edge.id).toggleClass('change-' + status, edge.change?.status === status);
        }
      });
      if (geometryChanged) {
        cy.layout({ name: 'preset', fit: false, positions: node => positions.get(node.id()) }).run();
        canvas.dataset.layout = placedKey;
      }
      cy.batch(routeParallelEdges);
      const target = centreBox && cy.getElementById(centreBox);
      if (target && !target.empty()) cy.center(target);
      else if (geometryChanged) fit();
      centreBox = undefined;
      highlight();
      if (focusBox) {
        cards.get(focusBox)?.querySelector('.unified-expand')?.focus({ preventScroll: true });
        focusBox = undefined;
      }
    }

    function refresh(updateInspector = true) {
      if (!root.isConnected || !scoped) return;
      const primary = [...picked].at(-1);
      graph = UnifiedModel.visibleGraph(scoped, { expanded, selected: primary, selectedIds: [...picked], mode,
        separateInferred: true });
      if (!graph.edges.some(edge => edge.id === activeEdge)) activeEdge = undefined;
      if (!graph.edges.some(edge => edge.id === hoveredEdge)) hoveredEdge = undefined;
      const currentComparisonId = model.comparison ? comparisonId : undefined;
      if (updateInspector) renderUnifiedInspector(panel, { model, intent, intentError, intentNote, nodes, graph, selected: primary,
        edgeSelection: activeEdge, select, selectEdge,
        runtimeBuild,
        openCode: (file, line, side) => send('unified-open-code', evidencePayload(file, line, side, currentComparisonId)),
        openDocument: claimId => send('unified-open-doc', { claimId }), extractClaims: () => send('extract-claims') });
      if (!graph.nodes.length) {
        layoutKey = placedKey = undefined;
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
        state.textContent = 'The analysis contains no boxes for this scope. Return to the repository or run Analyze with CodeBoarding engine.';
        return;
      }
      const style = getComputedStyle(root);
      const mono = style.getPropertyValue('--mono').trim();
      const fonts = { title: `600 14px ${style.fontFamily}`, kind: `10px ${mono}`, counts: `11px ${mono}` };
      const formatKey = JSON.stringify([fonts, graph.nodes.map(node =>
        [node.id, node.parent, node.title, node.source, node.kind, node.canExpand, node.expanded,
          node.files.length, node.children.length, node.change?.status, boxDocumentCounts[node.id]])]);
      if (measuringKey !== formatKey) {
        measuringKey = formatKey;
        measureResize.disconnect();
        measuringCards = new Map(graph.nodes.map(node => {
          const format = measureCard({ ...node, documentCounts: boxDocumentCounts[node.id] }, (text, part) => {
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
      const key = JSON.stringify([formatKey, [...sizes.values()].map(({ width, height }) => [width, height])]);
      if (layoutKey === key && layoutPending) return;
      if (placedKey === key) {
        layoutKey = key;
        state.hidden = true;
        if (updateInspector) mount();
        return;
      }
      layoutKey = key;
      state.hidden = false;
      state.textContent = 'Arranging the architecture map…';
      if (typeof ELK !== 'function' || typeof cytoscape !== 'function') {
        state.textContent = 'Map layout libraries could not load. Reload the map or reinstall the extension.';
        return;
      }
      // Use every visible connection for layout so edge mode and selection leave the positions alone.
      const layoutGraph = UnifiedModel.visibleGraph(scoped, { expanded, mode: 'all', separateInferred: true });
      const pending = Promise.resolve().then(() => {
        elk ??= new ELK();
        return arrangeGraph(elk, layoutGraph, sizes);
      });
      layoutPending = pending;
      pending.then(nextPositions => {
        if (layoutPending !== pending) return;
        layoutPending = undefined;
        if (layoutKey !== key) return;
        positions = nextPositions;
        cardSizes = sizes;
        placedKey = key;
        state.hidden = true;
        mount();
      }).catch(() => {
        if (layoutKey !== key || layoutPending && layoutPending !== pending) return;
        layoutPending = placedKey = undefined;
        state.hidden = false;
        state.textContent = 'Could not arrange this graph. Collapse a frame, switch scope, or refresh the analysis and try again.';
      });
    }

    function renderCompareControls() {
      const sides = model?.comparison;
      swap.hidden = stop.hidden = legend.hidden = !sides;
      compare.disabled = swap.disabled = compareStatus?.state === 'running';
      compareNotice.hidden = !compareStatus?.message;
      compareNotice.textContent = compareStatus?.message ?? '';
      compareNotice.setAttribute('role', compareStatus?.state === 'error' ? 'alert' : 'status');
      if (sides) {
        menu.append(changesOption);
        const names = element('div', 'unified-compare-sides');
        for (const role of ['base', 'head']) {
          const runtime = runtimeLabels[model.runtimeComparison?.[role]];
          names.append(element('span', '', [role === 'base' ? 'Base' : 'Head', sides[role], runtime].filter(Boolean).join(' · ')));
        }
        const key = element('ul', 'unified-compare-key');
        for (const [status, label] of Object.entries(changeLabels)) {
          key.append(element('li', 'change-' + status, status === 'regrouped' ?
            'Regrouped: same code, different grouping' : label));
        }
        legend.replaceChildren(names, key);
        if (comparisonKind === 'git') {
          legend.append(element('p', 'unified-compare-safe-mode',
            'Branch analyses use safe mode: project tooling is not run, so fewer TypeScript calls are resolved.'));
        }
      } else {
        changesOption.remove();
      }
      menu.value = mode;
    }

    function render(container, { building = false } = {}) {
      renderCompareControls();
      if (!model) {
        if (status) {
          const notice = element('div', 'unified-fallback');
          const message = element('p', '', status.reason);
          message.setAttribute('role', 'status');
          notice.append(message);
          if (status.missing) {
            notice.append(button('Analyze with CodeBoarding engine', () => send('unified-analyze'), 'button primary'),
              element('p', 'unified-fallback-detail', 'Analysis runs locally without AI by default.'));
          }
          notice.append(compare, compareNotice);
          container.append(notice);
        }
        return false;
      }
      runtimeBuild = !imported && !model.comparison && !model.nodes.some(node => node.source === 'runtime') ? {
        build: () => send('build-system'), building, modelBuilt: !!focusBinding?.modelFingerprint
      } : undefined;
      runtimeLegend.hidden = !runtimeBuild;
      runtimeLegend.replaceChildren(...(runtimeBuild ? [runtimeBuildNotice(runtimeBuild)] : []));
      if (compare.parentElement !== controls) controls.prepend(compare);
      if (compareNotice.parentElement !== root) root.insertBefore(compareNotice, workspace);
      const reattached = root.parentElement !== container;
      if (reattached) container.append(root);
      if (reattached && cy) {
        cy.resize();
        cy.style().fromJson(graphStyle(root)).update();
      }
      setScoped();
      refresh();
      if (!tourSeen) startTour();
      return true;
    }

    function receive(message) {
      if (message.type === 'agent-focus') {
        const target = agentFocusTarget(message, nodes, focusBinding);
        if (!model || !target) return false;
        for (const id of target.ancestors) expanded.add(id);
        centreBox = target.id;
        select(target.id);
        redraw();
        return true;
      }
      if (message.type === 'unified-compare-status') {
        compareStatus = message;
      } else if (message.type === 'unified') {
        if ((message.model.comparison || model?.comparison) &&
            (message.comparisonId === undefined || message.comparisonId !== comparisonId)) {
          if (picked.size) onSelection([]);
          picked.clear();
          expanded.clear();
          scope = activeEdge = hoveredEdge = undefined;
        }
        if (message.model.comparison && !model?.comparison) mode = 'changes';
        if (!message.model.comparison && mode === 'changes') mode = 'focused';
        model = message.model;
        ({ intent, intentError, intentNote, comparisonId, comparisonKind, imported } = message);
        focusBinding = model.comparison ? undefined : {
          analysisFingerprint: message.analysisFingerprint, modelFingerprint: message.modelFingerprint
        };
        boxDocumentCounts = documentCounts(intent);
        status = undefined;
        nodes = new Map(model.nodes.map(node => [node.id, node]));
        if (!nodes.get(scope)?.canExpand) scope = undefined;
        for (const id of expanded) if (!nodes.get(id)?.canExpand) expanded.delete(id);
        const lastCount = picked.size;
        for (const id of picked) if (!nodes.has(id) || scope && (id === scope || !isWithin(id, scope))) picked.delete(id);
        if (picked.size !== lastCount) onSelection([...picked]);
        cardsDirty = true;
      } else if (message.type === 'unified-missing' || message.type === 'unified-error') {
        model = undefined;
        focusBinding = undefined;
        mode = 'focused';
        const missing = message.type === 'unified-missing';
        const reason = message.reason || 'CodeBoarding analysis is unavailable.';
        status = { missing, reason: missing ? reason.replace(/ Run Analyze with CodeBoarding engine(?: again)?\.$/, '') : reason };
        if (picked.size) { picked.clear(); onSelection([]); }
        expanded.clear();
        scope = activeEdge = hoveredEdge = placedKey = layoutKey = layoutPending = centreBox = undefined;
        nodes.clear();
        canvas.removeAttribute('data-layout');
      } else return;
      redraw();
    }

    return { render, receive, selection: () => model?.comparison ? [] : [...picked],
      hasModel: () => !!model, isComparing: () => !!model?.comparison };
  }

  function runtimeBuildNotice({ build, building, modelBuilt }) {
    const notice = element('div', 'unified-runtime-notice');
    const text = modelBuilt ? 'The running-system layer has no detected runtime boxes.' :
      'The running-system layer has not been built for this workspace.';
    const action = button(building ? 'Building architecture map…' : 'Build architecture map', build);
    action.disabled = building;
    notice.append(element('p', '', text), action);
    return notice;
  }

  function renderUnifiedInspector(panel, { model, intent, intentError, intentNote, nodes, graph, selected, edgeSelection, select,
    selectEdge, openCode, openDocument, extractClaims, runtimeBuild }) {
    panel.replaceChildren();
    const add = (parent, tag, cls, text) => { const el = element(tag, cls, text); parent.append(el); return el; };
    const heading = (parent, title) => add(parent, 'h3', 'unified-panel-heading', title);
    const note = (parent, text) => add(parent, 'p', 'unified-panel-note', text);
    const section = title => { const el = add(panel, 'section', 'unified-panel-section'); heading(el, title); return el; };
    const path = id => {
      const result = [], seen = new Set();
      for (let n = nodes.get(id); n && !seen.has(n.id); n = nodes.get(n.parent)) { seen.add(n.id); result.unshift(n); }
      return result;
    };
    const within = (id, ancestor) => path(id).some(n => n.id === ancestor);
    const title = id => nodes.get(id)?.title || id;
    const location = (parent, label, file, line, side) => {
      if (file && Number.isSafeInteger(line) && line >= 1) {
        parent.append(button(`${label}${file}:${line}`, () => openCode(file, line, side), 'unified-panel-location'));
      } else note(parent, `${label}${file || 'Location unavailable'}${line ? ':' + line : ''}`);
    };
    const counts = (parent, node) => note(parent, `${node.files?.length || 0} files · ${node.methods?.length || 0} methods`);
    const endpoint = (parent, id, label) => {
      const row = add(parent, 'div', 'unified-panel-endpoint');
      add(row, 'span', 'unified-panel-label', label + ' ');
      row.append(button(title(id), () => select(id), 'unified-panel-link'));
    };
    function statusChip(parent, status, reason, suffix = '') {
      const chip = add(parent, 'span', 'unified-doc-status');
      if (status === 'contradicted') chip.classList.add('unified-doc-contradicted');
      add(chip, 'span', '', statusIcons[status] ?? '?').setAttribute('aria-hidden', 'true');
      chip.append(status + suffix);
      if (reason) chip.title = reason;
    }
    function claimRow(list, entry) {
      const item = add(list, 'li', 'unified-doc-claim');
      if (!entry.unanchored && !entry.verdicts) statusChip(item, entry.status, entry.reason);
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
        for (const { predicate, status, reason } of entry.verdicts) {
          const verdict = add(item, 'div', 'unified-panel-evidence');
          if (predicate) note(verdict, `${predicate.op}(${predicate.args.join(', ')})`);
          statusChip(verdict, status, reason);
          if (reason) note(verdict, reason);
        }
      } else if (entry.reason && !entry.unanchored) {
        const details = add(item, 'details', 'unified-panel-details');
        add(details, 'summary', '', 'Status reason');
        note(details, entry.reason);
      }
    }
    function documents(node) {
      if (intentNote) {
        note(panel, intentNote);
        return;
      }
      const section = add(panel, 'section', 'unified-panel-section');
      heading(section, 'What the documents say');
      if (intentError) {
        note(section, intentError);
        return;
      }
      if (!intent) {
        note(section, 'Extract claims from project documents to see them on the map.');
        section.append(button('Extract Intent Claims from Docs', extractClaims));
        return;
      }
      if (model.comparison) note(section, 'Document claims are checked against the current workspace.');
      if (!node) {
        const totals = add(section, 'div', 'unified-doc-totals');
        for (const [status, count] of Object.entries(intent.totals)) statusChip(totals, status, undefined, ` ${count}`);
        add(section, 'h4', 'unified-doc-heading', 'Not linked to the map');
        if (!intent.unlinkedCount) note(section, 'All claims are linked to map boxes.');
        else {
          const list = add(section, 'ul', 'unified-doc-list');
          for (const entry of intent.unlinked) claimRow(list, entry);
          if (intent.unlinked.length < intent.unlinkedCount) {
            note(section, `Showing ${intent.unlinked.length} of ${intent.unlinkedCount} unlinked claims.`);
          }
        }
        return;
      }
      const groups = groupDocumentClaims(intent.byBox[node.id] ?? []);
      if (!groups.length) note(section, 'No document claims link to this box.');
      for (const { label, entries } of groups) {
        add(section, 'h4', 'unified-doc-heading', label);
        const list = add(section, 'ul', 'unified-doc-list');
        for (const entry of entries) claimRow(list, entry);
      }
    }
    function changes(parent, change, subject) {
      note(parent, change.status === 'regrouped' ? 'Regrouped: same code, different grouping' : changeLabels[change.status]);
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
      if (change.renamedFrom) note(parent, 'Renamed from ' + change.renamedFrom);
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
      note(parent, inferred ? inferredRelation(edge) : calls ? 'Static calls' : `Runtime flow · ${edge.kind}`);
      const rows = calls ? (edge.sites || []) : (edge.evidence || []);
      if (!rows.length && !inferred) note(parent, calls ? 'The analysis recorded no call lines for it.' : 'The runtime model recorded no evidence locations for this flow.');
      for (const row of rows) {
        const item = add(parent, 'div', 'unified-panel-evidence');
        if (row.from?.qualifiedName) note(item, 'Caller · ' + row.from.qualifiedName);
        location(item, calls ? 'Call site · ' : 'Evidence · ', row.file, row.line, row.revisionSide);
        if (row.column !== undefined) note(item, 'Column ' + row.column);
        if (row.to) {
          if (row.to.qualifiedName) note(item, 'Callee · ' + row.to.qualifiedName);
          location(item, 'Definition · ', row.to.file, row.to.line, row.revisionSide);
        }
        for (const key of ['reason', 'snippet', 'description', 'detail', 'kind']) if (typeof row[key] === 'string' && row[key]) note(item, row[key]);
      }
      const total = calls ? edge.siteCount : edge.evidenceCount;
      if (total > rows.length) note(parent, `Showing ${rows.length} of ${total} ${calls ? 'call sites' : 'evidence locations'}.`);
    }
    const activeEdge = (graph.edges || []).find(edge => edge.id === edgeSelection);
    if (activeEdge) {
      const label = activeEdge.kind === 'inferred' ? 'Inferred relation' : activeEdge.kind === 'calls' ? 'Calls' : activeEdge.kind;
      heading(panel, activeEdge.label || label);
      endpoint(panel, activeEdge.from, 'From');
      endpoint(panel, activeEdge.to, 'To');
      if (activeEdge.change) changes(section('Comparison'), activeEdge.change, 'relation');
      evidence(section(activeEdge.kind === 'inferred' ? 'Analysis relation' :
        activeEdge.kind === 'calls' ? 'Call sites' : 'Runtime evidence'), activeEdge);
      return;
    }
    const node = nodes.get(selected);
    if (node) {
      const crumb = add(panel, 'nav', 'unified-panel-breadcrumb');
      crumb.setAttribute('aria-label', 'Component breadcrumb');
      crumb.append(button('Repository', () => select(undefined), 'unified-panel-link'));
      for (const ancestor of path(node.id)) {
        add(crumb, 'span', '', ' / ');
        crumb.append(button(ancestor.title, () => select(ancestor.id), 'unified-panel-link'));
      }
      heading(panel, node.title);
      if (node.source === 'runtime') note(panel, `Runtime ${node.kind}`);
      counts(panel, node);
      note(panel, node.description || 'No description was recorded for this box.');
      if (node.change) changes(section('Comparison'), node.change, 'box');
      if (node.componentDescription) { heading(panel, 'Analysis description'); note(panel, node.componentDescription); }
      if (node.split) note(panel, 'This component contains files owned by more than one runtime box.');
      documents(node);
      const files = section('Key files');
      // Runtime boxes can flatten an analysis component; collect surviving descendant key entities too.
      const entities = [...nodes.values()].filter(n => within(n.id, node.id))
        .flatMap(n => (n.keyEntities ?? []).map(entity => ({ ...entity, revisionSide: n.revisionSide })));
      const seenEntities = new Set();
      for (const entity of entities) {
        const key = JSON.stringify([entity.qualifiedName, entity.file, entity.line, entity.revisionSide]);
        if (seenEntities.has(key)) continue;
        seenEntities.add(key);
        const item = add(files, 'div', 'unified-panel-key-file');
        note(item, entity.qualifiedName);
        location(item, '', entity.file, entity.line, entity.revisionSide);
      }
      if (!seenEntities.size) note(files, 'The analysis recorded no key entities for this box.');
      const allFiles = add(files, 'details', 'unified-panel-details');
      add(allFiles, 'summary', '', `All ${node.files?.length || 0} files`);
      allFiles.addEventListener('toggle', () => {
        for (const file of node.files || []) location(allFiles, '', file, 1, node.revisionSide);
        if (!node.files?.length) note(allFiles, 'No source files are associated with this box.');
      }, { once: true });
      const relations = section('Relations');
      const related = (graph.edges || []).filter(edge => edge.number !== undefined &&
        (edge.from === node.id || edge.to === node.id || within(edge.from, node.id) !== within(edge.to, node.id)))
        .sort((a, b) => a.number - b.number);
      for (const [outgoing, label] of [[true, 'Outgoing'], [false, 'Incoming']]) {
        heading(relations, label);
        const items = related.filter(edge => (edge.from === node.id || (edge.to !== node.id && within(edge.from, node.id))) === outgoing);
        if (!items.length) note(relations, 'No visible relations in this direction. Change the edge mode or expand the map to inspect more.');
        for (const edge of items) {
          const details = add(relations, 'details', 'unified-panel-relation');
          const label = edge.kind === 'inferred' ? edgeLabels(edge, true).full : edge.label || edge.kind;
          const summary = add(details, 'summary', 'unified-panel-relation-summary', `${edge.number}. ${title(outgoing ? edge.to : edge.from)} · ${label}`);
          summary.title = 'Expand relation evidence';
          details.addEventListener('toggle', () => {
            details.append(button('Select relation', () => selectEdge(edge.id), 'unified-panel-link'));
            if (outgoing && edge.from !== node.id) endpoint(details, edge.from, 'From within box');
            if (!outgoing && edge.to !== node.id) endpoint(details, edge.to, 'To within box');
            if (edge.change) changes(details, edge.change, 'relation');
            evidence(details, edge);
          }, { once: true });
        }
      }
      return;
    }
    heading(panel, 'Repository overview');
    note(panel, model.description || 'The analysis recorded no repository description. Run Analyze with CodeBoarding engine to refresh it.');
    const runtime = (model.nodes || []).filter(n => n.source === 'runtime');
    if (runtimeBuild) panel.append(runtimeBuildNotice(runtimeBuild));
    else note(panel, `${runtime.length} runtime boxes · ${(model.flows || []).length} runtime flows`);
    documents();
    const largest = section('Largest components');
    const components = (model.nodes || []).filter(n => n.kind === 'component')
      .sort((a, b) => (b.files?.length || 0) - (a.files?.length || 0) || (b.methods?.length || 0) - (a.methods?.length || 0) || a.title.localeCompare(b.title)).slice(0, 8);
    for (const component of components) {
      largest.append(button(component.title, () => select(component.id), 'unified-panel-link'));
      counts(largest, component);
    }
    if (!components.length) note(largest, 'No analysis components were recorded. Run Analyze with CodeBoarding engine.');
    const coverage = section('File coverage');
    const c = model.coverage || {};
    const metric = (label, value) => note(coverage, `${label}: ${Number.isFinite(value) ? value : 'not reported'}`);
    metric('Total files', c.total_files);
    metric('Analysed', c.analyzed);
    metric('Not analysed', c.not_analyzed);
    for (const [reason, value] of Object.entries(c.not_analyzed_by_reason || {})) metric('Not analysed · ' + reason, value);
    if (!Object.keys(c).length) note(coverage, 'Coverage was not reported. Run Analyze with CodeBoarding engine to refresh the analysis.');
  }

  if (typeof module === 'object' && module.exports) module.exports = {
    measureCard, measuredCardSize, edgeLabels, agentFocusTarget, groupDocumentClaims, documentCounts, evidencePayload,
    renderUnifiedInspector
  };
  else globalThis.createUnifiedView = createUnifiedView;
})();
