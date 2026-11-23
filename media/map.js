/* global acquireVsCodeApi, cytoscape */
'use strict'

const vscode = acquireVsCodeApi()
const app = document.querySelector('#app')
const remembered = vscode.getState() || {}
const state = {
  tab: remembered.tab || app?.dataset.startView || 'architecture',
  scope: remembered.scope || null,
  selected: remembered.selected || null,
  selectedIds: new Set(remembered.selectedIds || [remembered.selected].filter(Boolean)),
  multiple: false,
  lastTurnVisible: remembered.lastTurnVisible || false,
  turnNodes: new Map(),
  inspectedRemoval: null,
  query: '',
  graph: null,
  graphObserver: null,
  snapshot: null,
  nodes: new Map(),
  children: new Map(),
  edgeIndex: new Map(),
  error: null,
  notice: null,
  refreshing: true,
  graphFrame: null,
  fitGraph: null,
}

function element(tag, className, label) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (label !== undefined) node.textContent = String(label)
  return node
}

function button(label, action, className = 'button') {
  const control = element('button', className, label)
  control.type = 'button'
  control.addEventListener('click', action)
  return control
}

function send(type, data = {}) {
  vscode.postMessage({ type, ...data })
}

function persist() {
  vscode.setState({ tab: state.tab, scope: state.scope, selected: state.selected,
    selectedIds: [...state.selectedIds], lastTurnVisible: state.lastTurnVisible })
}

function updateSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges)) return
  const firstLoad = state.snapshot === null
  const priorProject = state.snapshot?.project
  if (priorProject && priorProject !== snapshot.project) {
    state.scope = null
    state.selected = null
    state.selectedIds.clear()
    state.query = ''
  }
  state.snapshot = snapshot
  state.nodes = new Map(snapshot.nodes.map(node => [node.id, node]))
  state.turnNodes = new Map((snapshot.lastTurn?.nodes || []).map(entry => [entry.node.id, entry]))
  if (state.turnNodes.get(state.inspectedRemoval)?.change !== 'removed') state.inspectedRemoval = null
  state.children = new Map()
  state.edgeIndex = new Map()
  for (const node of state.nodes.values()) {
    const parent = parentOf(node)
    if (!state.children.has(parent)) state.children.set(parent, [])
    state.children.get(parent).push(node)
  }
  for (const edge of snapshot.edges) {
    if (!state.nodes.has(edge.source) || !state.nodes.has(edge.target)) continue
    for (const id of new Set([edge.source, edge.target])) {
      if (!state.edgeIndex.has(id)) state.edgeIndex.set(id, [])
      state.edgeIndex.get(id).push(edge)
    }
  }
  if (!state.nodes.has(state.scope)) state.scope = null
  for (const id of state.selectedIds) if (!state.nodes.has(id)) state.selectedIds.delete(id)
  if (!state.nodes.has(state.selected)) state.selected = [...state.selectedIds].at(-1) || null
  if (state.tab === 'focus' && !snapshot.focus) state.tab = 'architecture'
  if (state.tab === 'intent' && !snapshot.intent) state.tab = 'architecture'
  const focusKey = snapshot.focus ? JSON.stringify(snapshot.focus) : null
  const explicitEntry = ['overview', 'assessment', 'review', 'agent'].includes(app.dataset.startView)
  if (focusKey && focusKey !== state.previousFocus && (!firstLoad || !explicitEntry)) state.tab = 'focus'
  state.previousFocus = focusKey
  render()
}

function parentOf(node) {
  return node.parent !== node.id && state.nodes.has(node.parent) ? node.parent : null
}

function ancestors(id) {
  const path = []
  const seen = new Set()
  while (state.nodes.has(id) && !seen.has(id)) {
    seen.add(id)
    const node = state.nodes.get(id)
    path.unshift(node)
    id = parentOf(node)
  }
  return path
}

function chooseNode(id, navigate = false) {
  const node = state.nodes.get(id)
  if (!node) return
  state.inspectedRemoval = null
  if (navigate) {
    state.scope = parentOf(node)
    state.query = ''
    state.tab = 'architecture'
  }
  if (navigate || !state.multiple) {
    state.selectedIds = new Set([id])
  } else if (!state.selectedIds.delete(id)) {
    if (state.selectedIds.size >= 50) {
      state.selectionStatus.textContent = 'Select up to 50 nodes.'
      return
    }
    state.selectedIds.add(id)
  }
  state.selected = state.selectedIds.has(id) ? id : [...state.selectedIds].at(-1) || null
  publishSelection()
  if (navigate) render()
  else updateSelection()
}

function publishSelection() {
  if (!state.snapshot.intent) return
  send('map-selection', { fingerprint: state.snapshot.fingerprint, ids: [...state.selectedIds] })
}

function clearSelection() {
  const hadSelection = state.selectedIds.size > 0
  state.selectedIds.clear()
  state.selected = null
  state.inspectedRemoval = null
  if (hadSelection) publishSelection()
}

function drill(id = null) {
  state.scope = id
  clearSelection()
  state.query = ''
  state.tab = 'architecture'
  render()
  document.querySelector('#scope-heading')?.focus()
}

function openPosition(position) {
  if (typeof position?.file !== 'string' || !position.file) return
  const line = Number.isInteger(position.line) && position.line > 0 ? position.line : 1
  send('open', { file: position.file, line })
}

function locationLabel(position) {
  return position.line ? `${position.file}:${position.line}` : position.file
}

function locationButton(position) {
  return button(locationLabel(position), () => openPosition(position), 'source')
}

function diffButton(position) {
  const control = button('Open diff', () => send('diff', { file: position.file, line: position.line }))
  control.setAttribute('aria-label', `Open diff for ${position.file}`)
  return control
}

function showNode(id) {
  chooseNode(id, true)
  document.querySelector('#scope-heading')?.focus()
}

function destroyGraph() {
  if (state.graphFrame !== null) cancelAnimationFrame(state.graphFrame)
  state.graphFrame = null
  state.fitGraph = null
  state.graphObserver?.disconnect()
  state.graphObserver = null
  state.graph?.destroy()
  state.graph = null
}

function render() {
  destroyGraph()
  app.replaceChildren()
  persist()
  const snapshot = state.snapshot
  const header = element('header', 'masthead')
  const title = element('div', 'masthead-title')
  const projectTitle = state.tab === 'overview' && snapshot?.overview?.title
  title.append(element('h1', '', projectTitle || snapshot?.project || 'Architecture Assessment'))
  const meta = element('div', 'snapshot-meta')
  if (snapshot) {
    if (projectTitle && projectTitle !== snapshot.project) meta.append(element('span', '', snapshot.project))
    meta.append(element('span', 'origin', snapshot.origin || 'Workspace analysis'))
    if (snapshot.revision) {
      const revision = element('code', '', snapshot.revision.slice(0, 12))
      revision.title = snapshot.revision
      meta.append(revision)
    }
  }
  title.append(meta)
  const actions = element('div', 'actions')
  const refresh = button('Refresh', () => send('refresh'))
  const importMap = button('Import map', () => send('import'))
  const copy = button(snapshot?.origin === 'CodeBoarding provider analysis' ? 'Copy map context' : 'Copy agent prompt', () => send('copy'))
  copy.disabled = !snapshot
  actions.append(refresh, importMap)
  if (app.dataset.startView !== 'review') actions.append(button('Review changes', () => send('open-review')))
  actions.append(button('Architecture history', () => send('open-history')))
  if (snapshot?.origin?.startsWith('CodeBoarding')) {
    actions.append(button('Use local map', () => send('local')))
  }
  if (state.tab !== 'review') actions.append(copy)
  header.append(title, actions)
  app.append(header)

  if (state.refreshing || state.error || state.notice) {
    const banner = element('p', `notice ${state.error ? 'error' : ''}`, state.error || state.notice || 'Analyzing workspace…')
    banner.setAttribute('role', state.error ? 'alert' : 'status')
    app.append(banner)
  }

  if (!snapshot) return
  const nav = element('nav', 'perspectives')
  nav.setAttribute('aria-label', 'Architecture perspectives')
  const tabs = [
    ['overview', 'Project'],
    ['architecture', 'Map'],
    ['changes', 'Git paths'],
    ['assessment', 'Assessment'],
    ['agent', 'Ask Codex'],
  ]
  if (snapshot.intent) tabs.splice(3, 0, ['intent', 'Intent'])
  if (snapshot.review || app.dataset.startView === 'review') tabs.splice(2, 0, ['review', 'Review'])
  if (snapshot.focus) tabs.push(['focus', 'Agent view'])
  for (const [id, name] of tabs) {
    const tab = button(name, () => {
      state.tab = id
      state.query = ''
      render()
      document.querySelector('.tab[aria-current]')?.focus()
    }, 'tab')
    if (state.tab === id) tab.setAttribute('aria-current', 'page')
    nav.append(tab)
  }
  app.append(nav)

  switch (state.tab) {
    case 'overview':
      renderProject()
      break
    case 'architecture':
    case 'focus':
      renderMap()
      break
    case 'changes':
      renderChanges()
      break
    case 'review':
      renderReview()
      break
    case 'assessment':
      renderAssessment()
      break
    case 'intent':
      renderIntent()
      break
    case 'agent':
      renderAgent()
      break
  }
}

function renderAgent() {
  const actions = element('div', 'actions')
  actions.append(button('Enter a question', () => send('ask-codex'), 'button primary'),
    button('Continue Codex chat', () => send('continue-codex')),
    button('Draft for coding agent', () => send('draft-in-harness', {
      nodeIds: state.selectedIds.size ? [...state.selectedIds] : [state.scope].filter(Boolean)
    })),
    button('Codex sidebar', () => send('open-codex-sidebar')))
  app.append(panelHeading('Ask Codex', 'Ask a question about the current architecture. Codex returns an explanation alongside a focused map.', actions))
  if (state.snapshot.focus) app.append(button('Open agent view', () => {
    state.tab = 'focus'
    render()
  }))
}

function renderProject() {
  const snapshot = state.snapshot
  const overview = snapshot.overview
  if (overview) {
    const introduction = element('div', 'project-intro')
    introduction.append(element('p', 'view-summary', overview.summary), locationButton(overview.source))
    app.append(introduction)
  }

  const cited = new Set((snapshot.requirements || []).flatMap(requirement => requirement.evidence.map(locationLabel)))
  const facts = new Map()
  const runtime = new Set()
  for (const edge of snapshot.edges) {
    if (edge.kind !== 'http' || !edge.method || !edge.route || !state.nodes.has(edge.source) || !state.nodes.has(edge.target)) continue
    const caller = ancestors(edge.source).find(node => node.kind === 'component')
    const handler = ancestors(edge.target).find(node => node.kind === 'component')
    for (const node of [caller, handler]) if (node) runtime.add(node.id)
    const key = JSON.stringify([edge.method, edge.route, caller?.id, handler?.id])
    if (!facts.has(key) || cited.has(locationLabel(edge))) facts.set(key, { edge, caller, handler })
  }

  const components = (state.children.get(null) || []).filter(node => node.overview)
  function componentCards(items) {
    const list = element('ul', 'guide-grid')
    for (const component of items) {
      const card = element('li', 'guide-card')
      card.append(
        element('h3', '', component.overview.title),
        element('p', '', component.overview.summary)
      )
      const highlights = (component.overview.highlights || []).filter(line => !/^(?:npm |pnpm |yarn |pip |uv |python )/.test(line))
      if (highlights.length) {
        const topics = element('ul', 'guide-topics')
        for (const highlight of highlights) topics.append(element('li', '', highlight))
        card.append(topics)
      }
      card.append(
        locationButton(component.overview.source),
        button('Explore ' + component.overview.title, () => showNode(component.id)),
      )
      list.append(card)
    }
    return list
  }

  if (components.length) {
    const section = element('section', 'guide-section')
    section.append(element('h2', '', 'Component responsibilities'))
    const primary = component => !runtime.size || runtime.has(component.id) || component.file?.endsWith('/package.json')
    section.append(componentCards(components.filter(primary)))
    const supporting = components.filter(component => !primary(component))
    if (supporting.length) {
      const details = element('details', 'guide-support')
      details.append(element('summary', '', 'Supporting components'), componentCards(supporting))
      section.append(details)
    }
    app.append(section)
  }
  if (!facts.size) return

  const flows = [...facts.values()].sort((a, b) => Number(cited.has(locationLabel(b.edge))) - Number(cited.has(locationLabel(a.edge))))
  const section = element('section', 'guide-section')
  section.append(element('h2', '', 'HTTP workflows'))
  const search = element('input', 'search')
  search.type = 'search'
  search.placeholder = 'Filter HTTP paths'
  search.setAttribute('aria-label', 'Filter HTTP paths')
  const results = element('div', 'guide-flows')
  section.append(search, results)
  app.append(section)

  function showFlows() {
    results.replaceChildren()
    const query = search.value.trim().toLowerCase()
    const found = flows.filter(({ edge }) => (edge.method + ' ' + edge.route).toLowerCase().includes(query))
    for (const { edge, caller, handler } of found.slice(0, 12)) {
      const item = element('details', 'guide-card')
      const source = state.nodes.get(edge.source)
      const target = state.nodes.get(edge.target)
      item.append(
        element('summary', '', edge.method + ' ' + edge.route),
        element('p', '', (caller?.overview?.title || caller?.label || source.label) + ' → ' +
          (handler?.overview?.title || handler?.label || target.label)),
        element('p', 'muted', 'Static HTTP match · runtime destination needs verification'),
      )
      for (const [label, node, position] of [
        ['Caller', source, edge], ['Handler', target, { file: edge.targetFile, line: edge.targetLine }]
      ]) {
        const row = element('div', 'evidence')
        row.append(element('span', 'muted', label), button(node.label, () => showNode(node.id)))
        if (position.file) row.append(locationButton(position))
        item.append(row)
      }
      if (edge.registrationFile) {
        const row = element('div', 'evidence')
        row.append(element('span', 'muted', 'Router registration'),
          locationButton({ file: edge.registrationFile, line: edge.registrationLine }))
        item.append(row)
      }
      results.append(item)
    }
    if (found.length > 12) results.append(element('p', 'muted', `Showing 12 of ${found.length}. Filter by HTTP path to find more.`))
    else if (!found.length) results.append(element('p', 'muted', 'No matching HTTP paths.'))
  }
  search.addEventListener('input', showFlows)
  showFlows()
}

function renderBreadcrumb() {
  const nav = element('nav', 'breadcrumbs')
  nav.setAttribute('aria-label', 'Map location')
  const trail = [{ id: null, label: state.snapshot.project }, ...ancestors(state.scope)]
  trail.forEach(({ id, label }, index) => {
    if (index) nav.append(element('span', 'crumb-divider', '/'))
    const crumb = button(label, () => drill(id), 'crumb')
    if (index === trail.length - 1) crumb.setAttribute('aria-current', 'location')
    nav.append(crumb)
  })
  return nav
}

const turnChanges = { added: 'Added', changed: 'Changed', removed: 'Removed' }
const turnSources = { agent: 'Agent', human: 'Human', mixed: 'Mixed', unconfirmed: 'Unconfirmed' }

function nodeOverlay(id) {
  const entry = state.lastTurnVisible && state.turnNodes.get(id)
  return entry?.change === 'removed' && state.nodes.has(id) ? undefined : entry
}

function turnSourceLabel({ source, ambiguous }) {
  return turnSources[source] + (ambiguous ? ' · session ambiguous' : '')
}

function inspectRemoval(id) {
  state.inspectedRemoval = id
  updateSelection()
}

function renderLastTurn(turn) {
  const panel = element('section', 'last-turn')
  panel.setAttribute('aria-label', 'Last turn')
  if (!turn || turn.error) {
    panel.append(element('p', 'muted', turn?.error ? 'Could not read the last turn. ' + turn.error : 'No completed agent turn yet.'))
    return panel
  }
  const removedNodes = turn.nodes.filter(entry => entry.change === 'removed')
  const counts = { added: 0, changed: 0, removed: removedNodes.length }
  for (const { change } of turn.nodes) if (change !== 'removed') counts[change]++
  panel.append(element('h3', '', 'Turn ' + turn.index))
  if (turn.fingerprint !== state.snapshot.fingerprint) {
    panel.append(element('p', 'muted', 'The map has changed since this turn.'))
  }
  const changes = element('ul', 'turn-legend')
  changes.setAttribute('aria-label', 'Node changes')
  for (const [change, label] of Object.entries(turnChanges)) {
    changes.append(element('li', 'turn-change-' + change, label + ' · ' + counts[change]))
  }
  const sources = element('ul', 'turn-legend')
  sources.setAttribute('aria-label', 'Attribution')
  for (const [source, label] of Object.entries(turnSources)) {
    sources.append(element('li', 'turn-source-' + source, label))
  }
  panel.append(changes, sources)
  if (removedNodes.length) {
    const removed = element('details', 'turn-details')
    removed.append(element('summary', '', 'Removed nodes · ' + removedNodes.length))
    const list = element('ul')
    for (const entry of removedNodes) {
      const { node } = entry
      const row = element('li')
      row.append(button(node.label, () => {
        inspectRemoval(node.id)
        state.inspector.querySelector('h3')?.focus()
      }, 'source'))
      row.append(element('span', 'muted', [node.file && locationLabel(node), turnSourceLabel(entry)].filter(Boolean).join(' · ')))
      list.append(row)
    }
    removed.append(list)
    panel.append(removed)
  }
  if (turn.files.length) {
    const files = element('details', 'turn-details')
    files.append(element('summary', '', 'Attributed files · ' + turn.files.length))
    const list = element('ul')
    for (const entry of turn.files) {
      const row = element('li')
      row.append(element('code', '', entry.file), element('span', 'muted', turnSourceLabel(entry)))
      list.append(row)
    }
    files.append(list)
    panel.append(files)
  }
  return panel
}

function renderMap() {
  const focus = state.tab === 'focus' ? state.snapshot.focus : null
  const scope = state.nodes.get(state.scope)
  const heading = element('div', 'view-header')
  if (!focus) heading.append(renderBreadcrumb())
  const name = element('h2', '', focus?.title || scope?.label || 'Project map')
  name.id = 'scope-heading'
  name.tabIndex = -1
  heading.append(name)
  if (focus?.summary) heading.append(element('p', 'view-summary', focus.summary))
  const notes = [...new Set(focus?.notes || [])].filter(note => note.trim() && note !== focus.summary)
  if (notes.length) {
    const list = element('ul', 'focus-notes')
    for (const note of notes) list.append(element('li', '', note))
    heading.append(list)
  }
  app.append(heading)

  const grid = element('div', 'map-layout')
  const map = element('section', 'map')
  map.setAttribute('aria-labelledby', name.id)
  const tools = element('div', 'map-tools')
  const search = element('input', 'search')
  search.type = 'search'
  search.placeholder = 'Filter nodes'
  search.setAttribute('aria-label', 'Filter nodes')
  search.value = state.query
  const zoom = factor => {
    const graph = state.graph
    if (graph) graph.zoom({ level: graph.zoom() * factor, renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 } })
  }
  const zoomOut = button('−', () => zoom(1 / 1.25))
  const zoomIn = button('+', () => zoom(1.25))
  zoomOut.setAttribute('aria-label', 'Zoom out')
  zoomIn.setAttribute('aria-label', 'Zoom in')
  const fit = button('Fit map', () => state.fitGraph?.())
  const navigation = element('div', 'map-navigation')
  navigation.append(zoomOut, zoomIn, fit)
  const selection = element('div', 'map-selection')
  const multiple = button('Select multiple', () => {
    state.multiple = !state.multiple
    multiple.setAttribute('aria-pressed', String(state.multiple))
  })
  multiple.setAttribute('aria-pressed', String(state.multiple))
  state.clearSelection = button('Clear selection', () => {
    clearSelection()
    updateSelection()
    multiple.focus()
  })
  state.selectionStatus = element('span', 'muted')
  state.selectionStatus.setAttribute('role', 'status')
  const lastTurn = button('Last turn', () => {
    state.lastTurnVisible = !state.lastTurnVisible
    if (!state.lastTurnVisible) state.inspectedRemoval = null
    lastTurn.setAttribute('aria-pressed', String(state.lastTurnVisible))
    turnPanel.hidden = !state.lastTurnVisible
    refreshMap()
  }, 'button last-turn-toggle')
  lastTurn.setAttribute('aria-pressed', String(state.lastTurnVisible))
  selection.append(multiple, state.clearSelection, state.selectionStatus)
  if (state.snapshot.intent) selection.append(lastTurn)
  tools.append(search, navigation, selection)
  const turnPanel = renderLastTurn(state.snapshot.lastTurn)
  turnPanel.hidden = !state.lastTurnVisible || !state.snapshot.intent
  const graphArea = element('div', 'canvas')
  graphArea.setAttribute('aria-hidden', 'true')
  const nodeList = element('div', 'node-list')
  const gallery = element('details', 'node-index')
  gallery.open = true
  const gallerySummary = element('summary')
  gallery.append(gallerySummary, nodeList)
  map.append(tools, turnPanel, graphArea, gallery)
  const inspector = element('aside', 'inspector')
  inspector.setAttribute('aria-label', 'Node details')
  grid.append(map, inspector)
  app.append(grid)
  state.inspector = inspector
  state.nodeList = nodeList

  const currentNodes = focus
    ? [...new Set(focus.nodes || [])].map(id => state.nodes.get(id)).filter(Boolean)
    : state.children.get(state.scope) || []
  const highlights = new Set(focus?.nodes)
  const removed = focus ? [] : [...state.turnNodes.values()].filter(({ node, change }) => (
    change === 'removed' && !state.nodes.has(node.id) && (node.parent || null) === state.scope
  )).map(entry => entry.node)
  const limit = 65
  state.scopeRelations = focus ? focusEdges(currentNodes) : projectEdges(currentNodes)

  function refreshMap() {
    destroyGraph()
    graphArea.replaceChildren()
    nodeList.replaceChildren()
    const query = search.value.toLocaleLowerCase().trim()
    const allNodes = state.lastTurnVisible ? [...currentNodes, ...removed] : currentNodes
    const matches = allNodes.filter(node => (
      `${node.label} ${node.kind} ${node.file || ''}`.toLocaleLowerCase().includes(query)
    ))
    const visible = matches.slice(0, limit)
    gallerySummary.textContent = `Nodes · ${matches.length} of ${allNodes.length}`
    for (const control of [fit, zoomIn, zoomOut]) control.disabled = !visible.length
    for (const node of visible) {
      const entry = nodeOverlay(node.id)
      const item = button(node.label, () => chooseDisplayedNode(node.id), 'node-button')
      item.dataset.node = node.id
      if (entry) item.classList.add('turn-change-' + entry.change, 'turn-source-' + entry.source)
      if (highlights.has(node.id)) item.classList.add('is-highlighted')
      const detail = [kindLabel(node), highlights.has(node.id) && 'Agent highlight',
        entry && turnChanges[entry.change], entry && turnSourceLabel(entry)].filter(Boolean).join(' · ')
      item.setAttribute('aria-label', node.label + ', ' + detail)
      item.append(element('small', '', detail))
      nodeList.append(item)
    }
    if (matches.length > limit) {
      nodeList.append(element('p', 'muted', `Showing the first ${limit}. Filter by name to find other nodes.`))
    }
    if (!matches.length) {
      const empty = query ? 'No matching nodes' : 'No nodes in this view'
      nodeList.append(element('p', 'muted', empty))
      graphArea.append(element('p', 'canvas-empty', empty))
    } else {
      const visibleIds = new Set(visible.map(node => node.id))
      const edges = state.scopeRelations.filter(edge => visibleIds.has(edge.source) && visibleIds.has(edge.target))
      state.graphFrame = requestAnimationFrame(() => {
        state.graphFrame = null
        if (!graphArea.isConnected) return
        try {
          mountGraph(graphArea, visible, edges, highlights)
          updateGraphSelection()
        } catch {
          graphArea.replaceChildren(element('p', 'canvas-empty', 'Graph unavailable. Explore the node list below.'))
          fit.disabled = true
        }
      })
    }
    updateSelection()
  }

  search.addEventListener('input', () => {
    state.query = search.value
    refreshMap()
  })
  refreshMap()
}

function chooseDisplayedNode(id) {
  if (nodeOverlay(id)?.change === 'removed') inspectRemoval(id)
  else chooseNode(id)
}

function focusEdges(visible) {
  const ids = new Set(visible.map(node => node.id))
  return groupEdges(edge => [ids.has(edge.source) && edge.source, ids.has(edge.target) && edge.target])
}

function projectEdges(visible) {
  const ids = new Set(visible.map(node => node.id))
  const memo = new Map()
  function project(id) {
    if (!memo.has(id)) {
      const path = ancestors(id)
      const child = path.find(node => parentOf(node) === state.scope)
      memo.set(id, child && ids.has(child.id) ? child.id : null)
    }
    return memo.get(id)
  }
  return groupEdges(edge => [project(edge.source), project(edge.target)])
}

function groupEdges(endpoints) {
  const groups = new Map()
  for (const edge of state.snapshot.edges) {
    const [source, target] = endpoints(edge)
    if (!source || !target || source === target) continue
    const pair = JSON.stringify([source, target])
    const entry = groups.get(pair) || { source, target, count: 0, kinds: new Set() }
    entry.count++
    entry.kinds.add(edge.kind)
    if (!entry.file && edge.file) {
      entry.file = edge.file
      entry.line = edge.line
    }
    groups.set(pair, entry)
  }
  return [...groups.values()].map(({ kinds, ...edge }) => ({
    ...edge,
    kind: [...kinds].filter(Boolean).join(' · '),
  }))
}

function kindLabel(node) {
  return String(node.kind || 'element').replace(/[_-]/g, ' ')
}

function mountGraph(container, nodes, edges, highlights) {
  const css = getComputedStyle(container)
  const color = token => css.getPropertyValue(token).trim()
  const elements = nodes.map((node, index) => {
    const entry = nodeOverlay(node.id)
    return { data: { id: `node-${index}`, nodeId: node.id, label: node.label },
      classes: [highlights.has(node.id) && 'is-highlighted',
        entry && 'turn-change-' + entry.change, entry && 'turn-source-' + entry.source].filter(Boolean) }
  })
  const graphIds = new Map(elements.map(({ data }) => [data.nodeId, data.id]))
  edges.forEach((edge, index) => {
    elements.push({
      data: {
        id: `edge-${index}`,
        source: graphIds.get(edge.source),
        target: graphIds.get(edge.target),
      },
    })
  })
  const layout = elements.length > nodes.length && nodes.length <= 30
    ? { name: 'breadthfirst', directed: true, spacingFactor: 1.25, avoidOverlap: true }
    : { name: 'grid', avoidOverlap: true, spacingFactor: 1.5 }
  const graph = cytoscape({
    container,
    elements,
    layout: { ...layout, padding: 26, animate: false },
    autounselectify: true,
    autoungrabify: true,
    boxSelectionEnabled: false,
    minZoom: 0.12,
    maxZoom: 2.6,
    style: [
      { selector: 'node', style: {
        shape: 'round-rectangle',
        'background-color': color('--surface'),
        'border-color': color('--node-border'),
        'border-width': 1.4,
        width: 136,
        height: 48,
        'text-valign': 'center',
        'text-halign': 'center',
        label: 'data(label)',
        color: color('--ink'),
        'font-size': 13,
        'font-weight': 600,
        'text-wrap': 'ellipsis',
        'text-max-width': 119,
      } },
      { selector: 'node.is-selected', style: {
        'background-color': color('--selected'),
        'border-color': color('--accent'),
        'border-width': 2.4,
      } },
      { selector: 'node.is-highlighted', style: {
        'border-color': color('--accent'),
        'border-width': 3,
        'border-style': 'double',
      } },
      ...[['added', '--added', 'solid'], ['changed', '--modified', 'dashed'], ['removed', '--deleted', 'dotted']]
        .map(([change, token, style]) => ({ selector: 'node.turn-change-' + change, style: {
          'border-color': color(token), 'border-width': 3, 'border-style': style,
        } })),
      ...Object.keys(turnSources).map(source => ({ selector: 'node.turn-source-' + source, style: {
        'underlay-color': color('--turn-' + source), 'underlay-opacity': 0.28,
        'underlay-padding': 5, 'underlay-shape': 'round-rectangle',
      } })),
      { selector: 'edge', style: {
        width: 1.4,
        'curve-style': 'bezier',
        'line-color': color('--edge'),
        'target-arrow-color': color('--edge'),
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.8,
      } },
      { selector: 'edge.is-selected', style: {
        width: 2.2,
        'line-color': color('--accent'),
        'target-arrow-color': color('--accent'),
      } },
    ],
  })
  state.graph = graph
  state.fitGraph = () => graph.fit(graph.elements(), 26)
  state.graphObserver = new ResizeObserver(() => graph.resize())
  state.graphObserver.observe(container)
  graph.on('tap', 'node', event => chooseDisplayedNode(event.target.data('nodeId')))
}

function updateGraphSelection() {
  if (!state.graph) return
  state.graph.elements().removeClass('is-selected')
  const selected = state.graph.nodes().filter(node => state.selectedIds.has(node.data('nodeId')))
  selected.connectedEdges().addClass('is-selected')
  selected.addClass('is-selected')
  state.graph.nodes().filter(node => node.data('nodeId') === state.inspectedRemoval).addClass('is-selected')
}

function updateSelection() {
  persist()
  for (const item of state.nodeList.querySelectorAll('[data-node]')) item.setAttribute('aria-pressed',
    String(state.selectedIds.has(item.dataset.node) || item.dataset.node === state.inspectedRemoval))
  const count = state.selectedIds.size
  state.clearSelection.disabled = !count && !state.inspectedRemoval
  state.selectionStatus.textContent = count ? `${count} selected` : ''
  updateGraphSelection()
  renderInspector()
}

function renderInspector() {
  const panel = state.inspector
  panel.replaceChildren()
  const removal = state.turnNodes.get(state.inspectedRemoval)
  if (removal) {
    const name = element('h3', '', removal.node.label)
    name.tabIndex = -1
    panel.append(element('p', 'eyebrow', 'REMOVED'), name, element('p', 'muted', turnSourceLabel(removal)))
    if (removal.node.file) panel.append(element('p', 'muted', 'Previous location · ' + locationLabel(removal.node)))
    return
  }
  const selected = state.nodes.get(state.selected)
  if (!selected) {
    panel.append(
      element('p', 'eyebrow', 'NODE DETAILS'),
      element('h3', '', 'Select a node'),
      element('p', 'muted', 'Explore its children, relationships and source locations.'),
    )
    const coverage = state.snapshot.coverage || {}
    if (typeof coverage.filesAnalyzed === 'number') {
      const results = [`${coverage.filesAnalyzed} files analyzed`]
      if (coverage.filesSkipped) results.push(`${coverage.filesSkipped} skipped`)
      if (coverage.unresolvedImports) results.push(`${coverage.unresolvedImports} unresolved imports`)
      if (coverage.unresolvedCalls) results.push(`${coverage.unresolvedCalls} unresolved calls`)
      panel.append(element('p', 'coverage', results.join(' · ')))
    }
    const warnings = state.snapshot.warnings || []
    if (warnings.length) {
      const details = element('details', 'analysis-notes')
      details.append(element('summary', '', `Analysis notes · ${warnings.length}`))
      for (const warning of warnings) details.append(element('p', '', warning))
      panel.append(details)
    }
    return
  }
  panel.append(element('p', 'eyebrow', kindLabel(selected).toUpperCase()), element('h3', '', selected.label))
  const entry = nodeOverlay(selected.id)
  if (entry) panel.append(element('p', 'muted', turnChanges[entry.change] + ' · ' + turnSourceLabel(entry)))
  if (selected.description) panel.append(element('p', 'description', selected.description))
  if (selected.signature) panel.append(element('pre', 'signature', selected.signature))
  const controls = element('div', 'inspector-actions')
  const childCount = state.children.get(selected.id)?.length || 0
  if (childCount) controls.append(button(`Explore ${childCount} ${childCount === 1 ? 'child' : 'children'}`, () => drill(selected.id), 'button primary'))
  if (selected.file) controls.append(locationButton(selected))
  panel.append(controls)

  const relations = state.edgeIndex.get(selected.id) || []
  if (childCount) {
    const projected = state.scopeRelations.filter(edge => edge.source === selected.id || edge.target === selected.id)
    panel.append(
      renderRelations('Outgoing in this view', projected.filter(edge => edge.source === selected.id), 'target'),
      renderRelations('Incoming in this view', projected.filter(edge => edge.target === selected.id), 'source'),
    )
    if (!relations.length) return
  }
  const outgoing = relations.filter(edge => edge.source === selected.id)
  const incoming = relations.filter(edge => edge.target === selected.id)
  panel.append(renderRelations('Outgoing', outgoing, 'target'), renderRelations('Incoming', incoming, 'source'))
}

function renderRelations(heading, edges, property) {
  const details = element('details', 'relations')
  details.open = edges.length > 0
  details.append(element('summary', '', `${heading} · ${edges.length}`))
  if (!edges.length) details.append(element('p', 'muted', 'No relationships in this snapshot.'))
  const limit = 100
  for (const edge of edges.slice(0, limit)) {
    const target = state.nodes.get(edge[property])
    const row = element('div', 'relation-row')
    row.append(
      element('span', 'relation-kind', edge.count > 1 ? `${edge.kind} · ${edge.count} links` : edge.kind),
      button(target.label, () => showNode(target.id), 'relation-target'),
    )
    if (edge.file) row.append(locationButton(edge))
    if (edge.description) row.append(element('p', 'relation-description', edge.description))
    details.append(row)
  }
  if (edges.length > limit) details.append(element('p', 'muted', `Showing the first ${limit} relationships.`))
  return details
}

function panelHeading(title, description, action) {
  const header = element('div', 'view-header')
  const text = element('div')
  text.append(element('h2', '', title))
  if (description) text.append(element('p', 'view-summary', description))
  header.append(text)
  if (action) header.append(action)
  return header
}

const intentSections = [
  ['mismatch', 'Mismatch', 'mismatch', 'intent-mismatch', true],
  ['outdated', 'Document out of date', 'outdated', 'intent-attention', true],
  ['open-plans', 'Open plans', 'open plans', 'intent-unchecked', false],
  ['re-read', 'Re-read: code changed after the document', 'to re-read', 'intent-attention', false],
  ['holds', 'Holds', 'hold', 'intent-holds', false],
  ['unchecked', 'Unchecked', 'not checkable', 'intent-unchecked', false]
]

function renderIntent() {
  const intent = state.snapshot.intent
  const extract = () => send('extract-claims')
  app.append(panelHeading('Intent'))
  if (intent?.error) {
    app.append(element('p', 'empty', 'Could not check intent. ' + intent.error))
    return
  }
  if (!intent?.available) {
    const empty = element('div', 'empty intent-banner')
    empty.append(element('p', '', 'No document claims yet.'), button('Extract claims from docs', extract, 'button primary'))
    app.append(empty)
    return
  }

  const claimsByGroup = new Map(intent.groups.map(({ value, claims }) => [value, claims]))
  const summary = element('p', 'intent-summary')
  for (const [value, , label, color] of intentSections) {
    const count = claimsByGroup.get(value)?.length || 0
    if (!count && value !== 'mismatch') continue
    if (value !== 'mismatch') summary.append(element('span', 'muted', ' · '))
    summary.append(element('span', 'status ' + (count ? color : 'intent-zero'), `${count} ${label}`))
  }
  app.append(summary)

  if (intent.documentsChanged > 0) {
    const banner = element('div', 'notice intent-banner')
    banner.append(element('p', '', `${intent.documentsChanged} ${intent.documentsChanged === 1 ? 'document changed' : 'documents changed'} since claims were extracted`),
      button('Re-extract', extract))
    app.append(banner)
  }
  if (!intent.groups.length) app.append(element('p', 'empty', 'The claims file contains no claims.'))
  for (const [value, title, , color, open] of intentSections) {
    const claims = claimsByGroup.get(value)
    if (!claims?.length) continue
    const group = element('details', 'intent-group')
    group.open = open
    group.append(element('summary', '', title))
    if (value === 'unchecked') {
      const unchecked = claims.filter(claim => claim.value !== 'pending' && claim.reason !== 'not structural')
      const descriptive = claims.filter(claim => claim.value !== 'pending' && claim.reason === 'not structural')
      const pending = claims.filter(claim => claim.value === 'pending')
      if (unchecked.length) group.append(intentClaimList(unchecked, color))
      if (descriptive.length) group.append(element('h4', '', 'Not checkable by static analysis (descriptive)'), intentClaimList(descriptive, color, true))
      if (pending.length) group.append(element('h4', '', 'Pending'), intentClaimList(pending, color))
    } else {
      group.append(intentClaimList(claims, color))
    }
    app.append(group)
  }
}

function intentClaimList(claims, color, descriptive = false) {
  const list = element('ul', 'requirement-list')
  for (const claim of claims) {
    const item = element('li', 'requirement intent-claim')
    const open = () => send('open-claim', { id: claim.id })
    if (!descriptive) {
      const labels = element('div', 'intent-labels')
      if (claim.stale) labels.append(element('span', 'status intent-attention', 'STALE DOCUMENT'))
      labels.append(element('span', 'status ' + color, claim.label))
      item.append(labels)
    }
    if (claim.doc) {
      const source = claim.needsAttention ? element('p', 'intent-source', claim.quote || claim.doc)
        : button(claim.quote || claim.doc, open, 'source intent-source')
      if (claim.quote) source.append(element('code', '', locationLabel({ file: claim.doc, line: claim.line })))
      item.append(source)
      if (claim.unanchored) item.append(element('p', 'muted', 'Quote not found in the document.'))
    } else if (claim.quote) item.append(element('p', '', claim.quote))
    const { op, args } = claim.predicate || {}
    if (op && Array.isArray(args)) item.append(element('code', 'intent-predicate', op + '(' + args.join(', ') + ')'))
    if (claim.reason && !descriptive) item.append(element('p', 'muted', claim.reason))
    const checked = (claim.evidence || []).filter(evidence => evidence.startsWith('checked: ')).map(evidence => evidence.slice('checked: '.length))
    if (checked.length) item.append(element('p', '', 'Checked · ' + checked.join(', ')))
    for (const evidence of claim.evidence || []) if (!evidence.startsWith('checked: ')) item.append(element('p', '', 'Evidence · ' + evidence))
    for (const hint of claim.hints || []) item.append(element('p', 'muted', hint))
    if (claim.stale) {
      const { section, element: newest } = claim.staleEvidence || {}
      const revision = commit => commit ? commit.slice(0, 12) : 'working tree'
      if (section) item.append(element('p', 'muted',
        `Document section · ${section.doc}${claim.unanchored ? '' : ':' + section.start + '–' + section.end} · ${revision(section.commit)}`))
      if (newest) item.append(element('p', 'muted', `Newer element · ${newest.path} · ${revision(newest.commit)}`))
    }
    const canShowOnMap = state.nodes.has(claim.mapNode)
    if (claim.needsAttention || canShowOnMap) {
      const actions = element('div', 'actions intent-actions')
      if (claim.doc && claim.needsAttention) actions.append(button('Open in document', open))
      if (canShowOnMap) actions.append(button('Show on map', () => showNode(claim.mapNode)))
      if (claim.needsAttention) actions.append(button('Copy fix prompt', () => send('copy-fix-prompt', { id: claim.id })))
      item.append(actions)
    }
    list.append(item)
  }
  return list
}

function renderChanges() {
  const changes = state.snapshot.changes
  const files = changes?.files || []
  const title = panelHeading('Git paths', changes?.base && `Working tree compared with ${changes.base}`, button('Choose baseline', () => send('compare'), 'button primary'))
  app.append(title)
  if (!changes || !files.length) {
    app.append(element('p', 'empty', changes ? 'No changed files in this comparison.' : 'Choose a Git baseline to inspect the affected files.'))
    return
  }

  const list = element('ul', 'change-list')
  const statusLabels = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged', '?': 'Untracked' }
  const fileNodes = new Map()
  for (const node of state.nodes.values()) {
    if (!node.file || fileNodes.has(node.file)) continue
    fileNodes.set(node.file, node)
  }
  for (const change of files) {
    const item = element('li', 'change')
    const code = String(change.status || '')
    item.append(element('span', 'status', statusLabels[code[0]] || code || 'Changed'))
    const path = element('div', 'change-path')
    path.append(code[0] === 'D' ? element('code', '', change.file) : locationButton(change))
    if (change.oldFile) path.append(element('small', '', `From ${change.oldFile}`))
    item.append(path)
    const actions = element('div', 'change-actions')
    if (changes.commit) actions.append(diffButton(change))
    const fileNode = fileNodes.get(change.file)
    if (fileNode) actions.append(button('Show on map', () => showNode(fileNode.id)))
    if (actions.childElementCount) item.append(actions)
    list.append(item)
  }
  app.append(list)
}

const changeLabels = {
  A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged', '?': 'Untracked'
}

function reviewPath(change, canDiff) {
  const row = element('li', 'review-path')
  const status = String(change.status || '')
  const marker = element('span', 'status', changeLabels[status[0]] || status || 'Changed')
  marker.dataset.change = status[0] || ''
  row.append(
    marker,
    element('code', '', locationLabel(change)),
  )
  const role = { requirement: 'Requirement', implementation: 'Implementation', test: 'Test source', verification: 'Verification artifact' }[change.role]
  if (role) row.append(element('span', 'muted', role))
  if (change.evidenceUnavailable) row.append(element('span', 'muted', 'Configured location unavailable'))
  if (canDiff) row.append(diffButton(change))
  return row
}

function renderReview() {
  const review = state.snapshot.review
  const canDiff = !!review?.baseCommit && !state.refreshing && !state.error
  const actions = element('div', 'review-actions')
  actions.append(button('Choose baseline', () => send('compare'), 'button primary'))
  if (review?.baseCommit) {
    const copy = button('Copy Markdown report', () => send('copy-review'))
    copy.disabled = !canDiff
    actions.append(copy)
  }
  const scope = review?.baseCommit ? `Working tree against ${review.base || review.baseCommit.slice(0, 12)}` : ''
  app.append(panelHeading('Change Review', scope, actions))
  if (!review) {
    app.append(element('p', 'empty', 'Open a Git workspace to review changes.'))
    return
  }
  if (state.error) app.append(element('p', 'muted', 'Showing the last successful comparison. Choose a baseline to update it.'))

  const summary = element('dl', 'review-metrics')
  for (const [label, value] of [
    ['Changed paths', review.counts.files], ['Mapped to components', review.counts.mapped],
    ['Top-level dependency changes', review.topologyCompared ? review.dependencyChanges.length : 'Unavailable'],
  ]) {
    const metric = element('div')
    metric.append(element('dt', '', label), element('dd', '', String(value)))
    summary.append(metric)
  }
  app.append(summary)

  const grid = element('div', 'review-grid')
  const impact = element('section', 'review-section')
  impact.append(element('h3', '', 'Affected components'))
  if (!review.components.length) impact.append(element('p', 'muted', 'No changed paths mapped to components.'))
  for (const component of review.components) {
    const details = element('details', 'review-card')
    const status = { added: 'Added', removed: 'Removed', modified: 'Modified' }[component.status]
    details.append(element('summary', '', `${component.label} · ${status} · ${component.files.length} changed paths`))
    if (state.nodes.has(component.id)) details.append(button('Explore ' + component.label + ' on map', () => showNode(component.id)))
    const paths = element('ul', 'review-paths')
    for (const change of component.files) paths.append(reviewPath(change, canDiff))
    details.append(paths)
    impact.append(details)
  }
  if (review.unmapped.length) {
    const details = element('details', 'review-card')
    details.append(element('summary', '', `Paths outside mapped components · ${review.unmapped.length}`))
    details.append(element('p', 'muted', 'The map could not assign these changed paths to a component. You can still inspect each Git diff.'))
    const paths = element('ul', 'review-paths')
    for (const change of review.unmapped) paths.append(reviewPath(change, canDiff))
    details.append(paths)
    impact.append(details)
  }

  const checks = element('section', 'review-section')
  checks.append(element('h3', '', 'Dependency changes'))
  if (!review.dependencyChanges.length) {
    checks.append(element('p', 'muted', review.topologyCompared
      ? 'No top-level dependency pairs changed in the analyzed graphs.'
      : review.topologyNotice || 'The baseline architecture could not be compared.'))
  }
  if (review.coverage) checks.append(element('p', 'muted',
    `${review.coverage.mapped} of ${review.coverage.inventory} Git inventory paths appear in the working-tree map.` +
    (review.topologyCompared ? ' Dependency results cover the analyzed source.' : '')))
  const changedFiles = new Set((state.snapshot.changes?.files || []).map(change => change.file))
  for (const edge of review.dependencyChanges) {
    const card = element('div', 'review-card')
    card.append(element('p', 'status', edge.status === 'added' ? 'Added dependency' : 'Removed dependency'),
      element('p', '', edge.sourceLabel + ' → ' + edge.targetLabel))
    if (edge.kind || edge.confidence === 'inferred') card.append(element('p', 'muted',
      [edge.kind, edge.confidence === 'inferred' ? 'Inferred from static source' : ''].filter(Boolean).join(' · ')))
    if (edge.evidence?.file) {
      if (edge.status === 'added') card.append(locationButton(edge.evidence))
      else {
        card.append(element('code', '', locationLabel(edge.evidence) + ' · baseline'))
        if (canDiff) card.append(button('Open baseline source', () => send('open-baseline', edge.evidence)))
      }
      if (canDiff && changedFiles.has(edge.evidence.file)) card.append(diffButton({ file: edge.evidence.file }))
    }
    checks.append(card)
  }
  checks.append(element('h3', '', 'Requirements to review'))
  const relevant = review.requirements.filter(requirement => requirement.linkedChanges.length)
  if (!relevant.length) checks.append(element('p', 'muted', review.requirementsStatus === 'unavailable'
    ? 'The configured requirement mapping could not be read.'
    : review.requirementsStatus === 'absent' ? 'No requirement mapping configured.' : 'No changed paths match the configured links.'))
  for (const requirement of relevant) {
    const card = element('div', 'review-card')
    card.append(element('p', 'status', requirement.id), element('h4', '', requirement.title),
      element('p', 'muted', requirement.status))
    if (requirement.reviewNotes) card.append(element('p', '', requirement.reviewNotes))
    const paths = element('ul', 'review-paths')
    for (const change of requirement.linkedChanges) paths.append(reviewPath(change, canDiff))
    card.append(paths)
    checks.append(card)
  }
  grid.append(impact, checks)
  app.append(grid)
}

function renderAssessment() {
  const requirements = state.snapshot.requirements || []
  app.append(panelHeading('Assessment', 'Review requirement links and open their code evidence.'))
  if (!requirements.length) {
    app.append(element('p', 'empty', 'No requirements were found for this snapshot.'))
    return
  }
  const list = element('ul', 'requirement-list')
  const changes = state.snapshot.changes
  const changedFiles = new Set(changes?.commit ? changes.files.map(change => change.file) : [])
  const files = new Map()
  const symbols = new Map()
  const callers = new Map()
  for (const node of state.nodes.values()) {
    if (!node.file) continue
    if (node.kind === 'file' && !files.has(node.file)) files.set(node.file, node.id)
    else if (node.kind !== 'file' && node.line !== undefined) symbols.set(locationLabel(node), node.id)
  }
  for (const edge of state.snapshot.edges) {
    if (edge.kind === 'http' && edge.file && edge.line) callers.set(locationLabel(edge), edge.source)
  }
  for (const requirement of requirements) {
    const item = element('li', 'requirement')
    const heading = element('header')
    heading.append(
      element('p', 'eyebrow', [requirement.id, requirement.kind].filter(Boolean).join(' · ')),
      element('h3', '', requirement.title),
    )
    const status = element('p', 'status', String(requirement.status || 'Unknown').replace(/[_-]/g, ' '))
    heading.append(status)
    if (requirement.reviewNotes) heading.append(element('p', 'muted', requirement.reviewNotes))
    item.append(heading)
    if (requirement.source?.file) {
      const source = element('div', 'evidence')
      source.append(element('span', 'muted', 'Requirement'), requirement.source.exists === false
        ? element('p', 'muted', `Missing requirement source · ${locationLabel(requirement.source)}`)
        : locationButton(requirement.source))
      if (changedFiles.has(requirement.source.file)) source.append(diffButton(requirement.source))
      item.append(source)
    }
    const evidence = requirement.evidence || []
    if (!evidence.length) item.append(element('p', 'muted', 'No evidence links'))
    for (const position of evidence) {
      const row = element('div', 'evidence')
      const label = { implementation: 'Implementation', test: 'Test source · result pending', verification: 'Verification artifact' }[position.role]
      row.append(
        element('span', 'muted', position.exists ? label || 'Evidence' : 'Missing evidence'),
        position.exists ? locationButton(position) : element('code', '', locationLabel(position) || 'Unknown path'),
      )
      const node = callers.get(locationLabel(position)) || symbols.get(locationLabel(position)) || files.get(position.file)
      if (position.exists && node) row.append(button('Show on map', () => showNode(node)))
      if (changedFiles.has(position.file)) {
        row.append(element('span', 'muted', 'Changed against baseline'), diffButton(position))
      }
      item.append(row)
    }
    list.append(item)
  }
  app.append(list)
}

window.addEventListener('message', ({ data }) => {
  if (data?.type === 'snapshot') {
    state.refreshing = false
    state.error = null
    state.notice = null
    updateSnapshot(data.snapshot)
  } else if (data?.type === 'agent-focus' && state.snapshot && data.focus) {
    state.tab = 'focus'
    updateSnapshot({ ...state.snapshot, focus: data.focus })
  } else if (data?.type === 'error') {
    state.refreshing = false
    state.error = data.message || 'The analysis could not be completed.'
    render()
  } else if (data?.type === 'loading') {
    state.refreshing = true
    state.error = null
    state.notice = null
    render()
  } else if (data?.type === 'notice') {
    state.notice = data.message
    render()
  }
})

render()
send('ready')
