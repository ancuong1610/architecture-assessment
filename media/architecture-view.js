'use strict'

const svgNamespace = 'http://www.w3.org/2000/svg'
const iconPaths = {
  actor: 'M9 7a3 3 0 1 0 6 0 3 3 0 0 0-6 0M5 21v-3a7 7 0 0 1 14 0v3',
  app: 'M3 5h18v14H3zM3 9h18M6 7h1m2 0h1',
  service: 'M4 4h16v6H4zM4 14h16v6H4zM7 7h1m-1 10h1m3-10h6m-6 10h6',
  store: 'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0M4 6v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
  external: 'M12 5H5v14h14v-7M14 4h6v6m0-6-9 9',
  package: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4m-9 4v10m-4-16 9 4',
  folder: 'M3 6h7l2 2h9v12H3z',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6'
}
const cardWidth = 158
const cardHeight = 96
const columnGap = 78
const rowGap = 24
const inset = 20
const labelLimit = 24

function svgElement(tag, attributes = {}) {
  const node = document.createElementNS(svgNamespace, tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

function kindIcon(kind) {
  const icon = svgElement('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' })
  icon.append(svgElement('path', { d: iconPaths[kind] || iconPaths.folder }))
  return icon
}

function layoutArchitecture(nodes, edges) {
  const incoming = new Map(nodes.map(node => [node.id, new Set()]))
  for (const { from, to } of edges) incoming.get(to).add(from)
  const positions = new Map()
  const columns = []
  let pending = nodes
  while (pending.length) {
    let column = pending.filter(node => [...incoming.get(node.id)].every(id => positions.has(id)))
    // When dependencies form a cycle, use model order to break it for layout only.
    if (!column.length) column = [pending[0]]
    if (!edges.length) column = column.slice(0, Math.ceil(nodes.length / 3))
    column.forEach(node => positions.set(node.id, { column: columns.length }))
    columns.push(column)
    pending = pending.filter(node => !positions.has(node.id))
  }
  const rows = Math.max(1, ...columns.map(column => column.length))
  for (const [column, group] of columns.entries()) {
    group.forEach((node, row) => positions.set(node.id, {
      x: inset + column * (cardWidth + columnGap),
      y: inset + (row + (rows - group.length) / 2) * (cardHeight + rowGap),
      row, column
    }))
  }
  return { positions, width: columns.length * (cardWidth + columnGap) - columnGap + inset * 2,
    height: rows * (cardHeight + rowGap) - rowGap + inset * 2 }
}

function architectureEdges(edges, { positions, width, height }, nodes) {
  const svg = svgElement('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'architecture-connections',
    role: 'img', 'aria-label': edges.map(edge => `${nodes.get(edge.from).title} to ${nodes.get(edge.to).title}: ${edge.label || edge.kind}`).join('; ') || 'No connections' })
  const defs = svgElement('defs')
  const arrow = svgElement('marker', { id: 'architecture-arrow', markerWidth: 8, markerHeight: 8,
    refX: 7, refY: 4, orient: 'auto', viewBox: '0 0 8 8' })
  arrow.append(svgElement('path', { d: 'M0,0 L8,4 L0,8 L2,4 Z', class: 'architecture-arrow' }))
  defs.append(arrow)
  svg.append(defs)
  const groups = Map.groupBy(edges, ({ from, to }) => [from, to].sort().join('\0'))
  const labels = []
  for (const group of groups.values()) {
    for (const [index, edge] of group.entries()) {
      const from = positions.get(edge.from)
      const to = positions.get(edge.to)
      const offset = Math.max(-24, Math.min(24, (index - (group.length - 1) / 2) * 16))
      const sameColumn = from.column === to.column
      const forward = from.column < to.column
      const startX = from.x + (sameColumn || forward ? cardWidth : 0)
      const endX = to.x + (sameColumn || !forward ? cardWidth : 0)
      const startY = from.y + cardHeight / 2 + offset
      const endY = to.y + cardHeight / 2 + offset
      const bend = sameColumn ? Math.min(width - 2, startX + 24 + index * 8) : startX + (endX - startX) / 2
      const route = svgElement('path', { d: `M ${startX} ${startY} C ${bend} ${startY} ${bend} ${endY} ${endX} ${endY}`,
        class: 'architecture-edge', 'marker-end': 'url(#architecture-arrow)' })
      const title = svgElement('title')
      title.textContent = [edge.label || edge.kind, ...(edge.evidence || []).map(({ file, line }) => `${file}:${line}`)].join('\n')
      route.append(title)
      svg.append(route)
      // Place the label in the first gap for a connection spanning several columns.
      const direction = forward ? 1 : -1
      const x = sameColumn ? startX + 9 : startX + direction * columnGap / 2
      const y = Math.abs(from.column - to.column) > 1 ? startY : (startY + endY) / 2
      const label = svgElement('text', { x, y: y - 7, 'text-anchor': sameColumn ? 'end' : 'middle',
        class: 'architecture-edge-label' })
      const text = edge.label || edge.kind
      label.textContent = text.length > labelLimit ? text.slice(0, labelLimit - 1) + '…' : text
      labels.push(label)
    }
  }
  svg.append(...labels)
  return svg
}

function createArchitectureView({ send, redraw, rememberTurn }) {
  let snapshot
  let sourceNodes
  let sourceChildren
  let nodes = new Map()
  let parents = new Map()
  let path = [null]
  let historyIndex = 0
  let selected
  let lastTurnVisible = false
  let fitCanvas
  let heading

  function setSnapshot(next, graphNodes, graphChildren) {
    if (snapshot && snapshot.project !== next.project) {
      path = [null]
      historyIndex = 0
      selected = undefined
    }
    snapshot = next
    sourceNodes = graphNodes
    sourceChildren = graphChildren
    nodes = new Map((next.system?.nodes || []).map(node => [node.id, node]))
    parents = new Map()
    for (const node of nodes.values()) {
      for (const child of node.children) if (!parents.has(child)) parents.set(child, node.id)
    }
    const valid = id => id === null || nodes.get(id)?.children.length
    historyIndex = path.slice(0, historyIndex + 1).filter(valid).length - 1
    path = path.filter(valid)
    if (!visible().some(node => node.id === selected)) selected = undefined
  }

  function scope() { return path[historyIndex] }

  function visible() {
    return scope() === null ? [...nodes.values()].filter(node => node.level === 0)
      : nodes.get(scope()).children.map(id => nodes.get(id)).filter(Boolean)
  }

  function publish() {
    send('map-selection', { fingerprint: snapshot.fingerprint, ids: selected ? [selected] : [] })
  }

  function go(id) {
    if (scope() === id) return
    path = [...path.slice(0, historyIndex + 1), id]
    historyIndex++
    if (selected) {
      selected = undefined
      publish()
    }
    redraw()
    heading?.focus()
  }

  function step(offset) {
    const index = historyIndex + offset
    if (index < 0 || index >= path.length) return false
    historyIndex = index
    if (selected) {
      selected = undefined
      publish()
    }
    redraw()
    heading?.focus()
    return true
  }

  function openCode(path, line) {
    if (path) send('open-code', line ? { path, line } : { path })
  }

  function openBoxCode(node) {
    const files = new Set(node.code)
    const site = snapshot.system.edges.filter(edge => edge.from === node.id || edge.to === node.id)
      .flatMap(edge => edge.evidence || []).find(({ file }) => files.has(file))
    const source = node.code.find(file => /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|php|cs|cpp|kt|swift)$/.test(file) &&
      !/\.(?:test|spec|config)\./.test(file))
    openCode(site?.file || source || node.code[0], site?.line)
  }

  function activate(node) {
    if (node.children.length) go(node.id)
    else if (node.kind === 'file') openCode(node.code[0])
  }

  function trail() {
    const items = []
    const visited = new Set()
    let id = scope()
    while (id && !visited.has(id) && nodes.has(id)) {
      visited.add(id)
      items.unshift(nodes.get(id))
      id = parents.get(id)
    }
    return [{ id: null, title: 'System' }, ...items]
  }

  function reveal(id, publishSelection = false) {
    const legacy = sourceNodes.get(id)
    const prefix = 'component:'
    const componentPath = legacy?.kind === 'component' && id.startsWith(prefix) ? id.slice(prefix.length) : null
    const component = componentPath && (nodes.get('box:' + componentPath) || nodes.get('box:@runtime/' + componentPath))
    const candidates = legacy?.file
      ? [...nodes.values()].filter(box => box.code.includes(legacy.file))
      : []
    const node = nodes.get(id) || component || candidates.sort((a, b) => b.level - a.level)[0]
    if (!node) return false
    const parent = parents.get(node.id) ?? null
    if (parent !== scope()) {
      path = [...path.slice(0, historyIndex + 1), parent]
      historyIndex++
    }
    selected = node.id
    if (publishSelection) publish()
    return true
  }

  function highlightFiles(ids) {
    const paths = new Set()
    const seen = new Set()
    const pending = [...ids]
    for (let index = 0; index < pending.length; index++) {
      const id = pending[index]
      if (seen.has(id)) continue
      seen.add(id)
      const file = sourceNodes.get(id)?.file
      if (file) paths.add(file)
      for (const known of nodes.get(id)?.code || []) paths.add(known)
      for (const child of sourceChildren.get(id) || []) pending.push(child.id)
    }
    return paths
  }

  function section(panel, title, children) {
    if (!children.length) return
    const group = element('section', 'architecture-detail-group')
    group.append(element('h4', '', title))
    const list = element('ul')
    for (const child of children) {
      const item = element('li')
      item.append(child)
      list.append(item)
    }
    group.append(list)
    panel.append(group)
  }

  function renderDetails(panel, node) {
    if (!node) {
      panel.replaceChildren(element('h3', '', 'Box details'), element('p', 'muted', 'Select a box to inspect its role and code.'))
      return
    }
    const header = element('div', 'architecture-detail-heading')
    header.append(kindIcon(node.kind), element('h3', '', node.title))
    panel.replaceChildren(header)
    if (node.role) panel.append(element('p', '', node.role))
    const actions = element('div', 'actions architecture-detail-actions')
    const open = button('Open code', () => node.kind === 'file' ? openCode(node.code[0]) : openBoxCode(node))
    open.disabled = !node.code.length
    actions.append(open, button('Explain', () => send('explain', { id: node.id })))
    panel.append(actions)
    section(panel, 'Responsibilities', node.responsibilities.map(text => element('span', '', text)))
    section(panel, 'Technology', node.tech.map(text => element('span', 'architecture-badge', text)))
    section(panel, 'Behaviours from tests', node.behaviours.map(({ text, test }) => {
      const item = element('div', 'architecture-behaviour')
      item.append(element('span', '', text), button(test, () => openCode(test.split('::', 1)[0]), 'source'))
      return item
    }))
    section(panel, 'Docs', node.docs.map(doc => button(doc, () => openCode(doc), 'source')))
    section(panel, 'Children', node.children.map(id => nodes.get(id)).filter(Boolean).map(child =>
      button(child.title, () => { if (reveal(child.id, true)) { redraw(); heading?.focus() } }, 'relation-target')))
  }

  function makeCard(node, { x, y }, highlight, turn, select) {
    const card = button('', () => select(node), 'architecture-card')
    card.dataset.node = node.id
    card.dataset.kind = node.kind
    card.style.left = x + 'px'
    card.style.top = y + 'px'
    card.style.width = cardWidth + 'px'
    card.style.height = cardHeight + 'px'
    card.setAttribute('aria-pressed', String(selected === node.id))
    card.setAttribute('aria-label', [node.title, node.kind, node.role, highlight && 'Agent highlight',
      turn && 'Last turn ' + turn.change].filter(Boolean).join(', '))
    card.title = [node.title, node.role, node.children.length ? 'Double-click to drill in' : node.kind === 'file' && 'Double-click to open code']
      .filter(Boolean).join('\n')
    if (highlight) card.classList.add('is-highlighted')
    if (turn) card.classList.add('turn-change-' + turn.change)
    const kind = element('span', 'architecture-kind')
    kind.append(kindIcon(node.kind), element('span', '', node.kind))
    const flags = element('span', 'architecture-card-flags')
    if (highlight) flags.append(element('span', 'architecture-highlight-mark', 'Agent'))
    if (turn) flags.append(element('span', 'architecture-turn-mark', 'Turn'))
    card.append(kind, flags, element('span', 'architecture-card-title', node.title))
    if (node.role) card.append(element('span', 'architecture-card-role', node.role))
    if (node.tech.length) {
      const badges = element('span', 'architecture-badges')
      for (const tech of node.tech.slice(0, 3)) badges.append(element('span', 'architecture-badge', tech))
      card.append(badges)
    }
    card.addEventListener('dblclick', () => activate(node))
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' && selected === node.id) {
        event.preventDefault()
        activate(node)
      }
    })
    return card
  }

  function render(container, { showLastTurn, building }) {
    fitCanvas = undefined
    lastTurnVisible = showLastTurn
    const view = element('section', 'architecture-view')
    container.append(view)
    const focus = snapshot.focus
    const notes = [...new Set([focus?.summary, ...(focus?.notes || [])].filter(Boolean))]
    if (notes.length) {
      const annotation = element('section', 'architecture-note')
      annotation.append(element('h3', '', focus.title || 'Agent focus'))
      for (const note of notes) annotation.append(element('p', '', note))
      view.append(annotation)
    }
    if (!snapshot.system) {
      const empty = element('div', 'empty architecture-empty')
      const build = button('Build architecture map', () => send('build-system'), 'button primary')
      build.disabled = building
      empty.append(element('h2', '', 'Architecture map'), build)
      view.append(empty)
      return
    }

    const bar = element('div', 'architecture-toolbar')
    const navigation = element('div', 'architecture-navigation')
    const back = button('Back', () => step(-1))
    const forward = button('Forward', () => step(1))
    back.disabled = historyIndex === 0
    forward.disabled = historyIndex === path.length - 1
    const fit = button('Fit', () => fitCanvas?.(true))
    const trailNav = element('nav', 'breadcrumbs')
    trailNav.setAttribute('aria-label', 'Architecture location')
    const items = trail()
    for (const [index, { id, title }] of items.entries()) {
      if (index) {
        const divider = element('span', 'crumb-divider', '/')
        divider.setAttribute('aria-hidden', 'true')
        trailNav.append(divider)
      }
      const crumb = button(title, () => go(id), 'crumb')
      if (index === items.length - 1) crumb.setAttribute('aria-current', 'location')
      trailNav.append(crumb)
    }
    const toggle = button('Last turn', () => {
      rememberTurn(!lastTurnVisible)
      redraw()
      heading?.focus()
    })
    toggle.setAttribute('aria-pressed', String(lastTurnVisible))
    navigation.append(back, forward, fit)
    bar.append(navigation, trailNav, toggle)
    view.append(bar)
    heading = bar
    heading.tabIndex = -1

    const count = snapshot.systemStale
    if (count > 0) {
      const banner = element('div', 'architecture-banner')
      const update = button('Update', () => send('build-system'))
      update.disabled = building
      const status = element('p', '', `Code changed: update ${count} ${count === 1 ? 'box' : 'boxes'}`)
      status.setAttribute('role', 'status')
      banner.append(status, update)
      view.append(banner)
    }
    if (snapshot.system.meta?.runtimeDetected === false) {
      view.append(element('p', 'muted architecture-note', 'runtime flows not detected; showing structure'))
    }
    if (lastTurnVisible) {
      const turn = snapshot.lastTurn
      view.append(element('p', 'muted architecture-note', turn?.error || (turn ? 'Last turn · ' + turn.index : 'No completed agent turn yet.')))
    }

    const layout = element('div', 'architecture-layout')
    const viewport = element('div', 'architecture-viewport')
    viewport.tabIndex = 0
    viewport.setAttribute('aria-label', 'Architecture diagram')
    viewport.setAttribute('role', 'region')
    const panel = element('aside', 'inspector architecture-details')
    panel.setAttribute('aria-label', 'Box details')
    layout.append(viewport, panel)
    view.append(layout)

    const boxes = visible()
    renderDetails(panel, nodes.get(selected))
    fit.disabled = !boxes.length
    if (!boxes.length) {
      viewport.append(element('p', 'empty', 'No boxes in this view.'))
      return
    }
    const ids = new Set(boxes.map(node => node.id))
    const edges = snapshot.system.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to)
    const geometry = layoutArchitecture(boxes, edges)
    const frame = element('div', 'architecture-frame')
    const stage = element('div', 'architecture-stage')
    stage.style.width = geometry.width + 'px'
    stage.style.height = geometry.height + 'px'
    stage.append(architectureEdges(edges, geometry, nodes))
    viewport.append(frame)
    frame.append(stage)

    const highlights = new Set(focus?.nodes || [])
    const files = highlightFiles(highlights)
    const changes = new Map()
    const changedBoxes = new Map()
    if (lastTurnVisible) {
      for (const entry of snapshot.lastTurn?.nodes || []) {
        if (entry.node?.file) changes.set(entry.node.file, entry)
        if (nodes.has(entry.node?.id)) changedBoxes.set(entry.node.id, entry)
      }
      for (const entry of snapshot.lastTurn?.files || []) {
        if (entry.file && !changes.has(entry.file)) changes.set(entry.file, { ...entry, change: 'changed' })
      }
    }

    const cards = new Map()
    function select(node) {
      selected = node.id
      for (const [id, card] of cards) card.setAttribute('aria-pressed', String(id === selected))
      renderDetails(panel, node)
      publish()
    }
    for (const box of boxes) {
      const highlight = highlights.has(box.id) || box.code.some(file => files.has(file))
      const change = changedBoxes.get(box.id) || changes.get(box.code.find(file => changes.has(file)))
      const card = makeCard(box, geometry.positions.get(box.id), highlight, change, select)
      cards.set(box.id, card)
      stage.append(card)
    }
    let fitToWidth = false
    fitCanvas = (reset = false) => {
      if (viewport.isConnected === false) return
      const available = viewport.clientWidth - 2 || geometry.width
      const naturalZoom = Math.min(1, available / geometry.width)
      if (reset && naturalZoom < 0.78) fitToWidth = !fitToWidth
      fit.textContent = fitToWidth && naturalZoom < 0.78 ? 'Actual size' : 'Fit'
      const zoom = fitToWidth ? naturalZoom : Math.max(0.78, naturalZoom)
      stage.style.transform = `scale(${zoom})`
      frame.style.width = Math.ceil(geometry.width * zoom) + 'px'
      frame.style.height = Math.ceil(geometry.height * zoom) + 'px'
      if (reset) viewport.scrollTo?.(0, 0)
    }
    fitCanvas()
  }

  function key(event) {
    const target = event.target
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable) return
    if (event.key === 'Backspace' || (event.altKey && event.key === 'ArrowLeft')) {
      if (step(-1)) event.preventDefault()
    } else if (event.altKey && event.key === 'ArrowRight' && step(1)) event.preventDefault()
  }

  return { setSnapshot, render, reveal, key, fit: () => fitCanvas?.(), selection: () => selected }
}
