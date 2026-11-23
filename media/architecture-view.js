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
const systemColumnGap = 180
const rowGap = 24
const inset = 20
const labelLimit = 28
const badgeCount = 3
const badgeLimit = 12

const architectureEdgeId = ({ from, to, kind }) => JSON.stringify([from, to, kind])
const fullEdgeLabel = edge => edge.detail || edge.label || edge.kind
const evidenceLocation = ({ file, line }) => line ? `${file}:${line}` : file

function abbreviate(text, limit) {
  const characters = Array.from(text)
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : text
}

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

function layoutArchitecture(nodes, edges, gap) {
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
      x: inset + column * (cardWidth + gap),
      y: inset + (row + (rows - group.length) / 2) * (cardHeight + rowGap),
      row, column
    }))
  }
  return { positions, gap, width: columns.length * (cardWidth + gap) - gap + inset * 2,
    height: rows * (cardHeight + rowGap) - rowGap + inset * 2 }
}

function architectureEdges(stage, edges, { positions, gap, width, height }, nodes, onSelect) {
  const svg = svgElement('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'architecture-connections',
    role: 'group', 'aria-label': edges.length ? 'Connections' : 'No connections' })
  stage.append(svg)
  const defs = svgElement('defs')
  const arrow = svgElement('marker', { id: 'architecture-arrow', markerWidth: 8, markerHeight: 8,
    refX: 7, refY: 4, orient: 'auto', viewBox: '0 0 8 8' })
  arrow.append(svgElement('path', { d: 'M0,0 L8,4 L0,8 L2,4 Z', class: 'architecture-arrow' }))
  const labelBackground = svgElement('filter', { id: 'architecture-label-background', x: '-4%', y: '-16%',
    width: '108%', height: '132%' })
  const layers = svgElement('feMerge')
  layers.append(svgElement('feMergeNode'), svgElement('feMergeNode', { in: 'SourceGraphic' }))
  labelBackground.append(svgElement('feFlood', { class: 'architecture-label-background' }), layers)
  defs.append(arrow, labelBackground)
  svg.append(defs)
  const groups = Map.groupBy(edges, ({ from, to }) => [from, to].sort().join('\0'))
  const outgoing = Map.groupBy(edges, edge => edge.from)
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
      const d = `M ${startX} ${startY} C ${bend} ${startY} ${bend} ${endY} ${endX} ${endY}`
      const route = svgElement('path', { d, class: 'architecture-edge', 'marker-end': 'url(#architecture-arrow)', 'aria-hidden': 'true' })
      const hit = svgElement('path', { d, class: 'architecture-edge-hit', 'aria-hidden': 'true' })
      const tooltip = [fullEdgeLabel(edge), ...(edge.evidence || []).map(evidenceLocation)].join('\n')
      const labelTitle = svgElement('title')
      const pathTitle = svgElement('title')
      labelTitle.textContent = pathTitle.textContent = tooltip
      hit.append(pathTitle)
      hit.addEventListener('click', () => onSelect(edge))
      svg.append(route, hit)
      // Stagger labels from a shared source and keep them in the first gap of long routes.
      const peers = outgoing.get(edge.from)
      const fraction = peers.length === 1 ? 0.5 : 0.35 + 0.3 * peers.indexOf(edge) / (peers.length - 1)
      const t = fraction * Math.min(1, gap / (Math.abs(endX - startX) || gap))
      const u = 1 - t
      const x = u ** 3 * startX + 3 * u * t * bend + t ** 3 * endX
      const y = startY + (endY - startY) * t ** 2 * (3 - 2 * t)
      const label = svgElement('text', { 'text-anchor': 'middle',
        class: 'architecture-edge-label', filter: 'url(#architecture-label-background)' })
      const control = svgElement('g', { class: 'architecture-edge-control', tabindex: 0, role: 'button',
        'aria-label': `${nodes.get(edge.from).title} to ${nodes.get(edge.to).title}: ${fullEdgeLabel(edge)}` })
      control.append(labelTitle, label)
      control.addEventListener('click', () => onSelect(edge))
      control.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(edge)
      })
      const gapStart = forward || sameColumn ? startX : startX - gap
      labels.push({ edge, label, control, route, gapStart, x, y: y - 7 })
    }
  }
  for (const peers of Map.groupBy(labels, placement => placement.edge.from).values()) {
    if (peers.length < 2) continue
    peers.sort((a, b) => a.y - b.y)
    // Long routes can still cluster in the first gap. Leave room for each label's background.
    const spacing = Math.min(20, (height - 32) / (peers.length - 1))
    let next = 20
    for (const [index, placement] of peers.entries()) {
      const last = height - 12 - (peers.length - 1 - index) * spacing
      placement.y = Math.max(next, Math.min(placement.y, last))
      next = placement.y + spacing
    }
  }
  for (const { edge, control, label, gapStart, x, y } of labels) {
    svg.append(control)
    const text = edge.label || edge.kind
    let limit = Math.min(Array.from(text).length, labelLimit)
    label.textContent = abbreviate(text, limit)
    const padding = 8
    let textWidth = label.getComputedTextLength()
    while (limit > 1 && textWidth > gap - 2 * padding) {
      label.textContent = abbreviate(text, --limit)
      textWidth = label.getComputedTextLength()
    }
    const left = gapStart + padding + textWidth / 2
    const right = gapStart + gap - padding - textWidth / 2
    label.setAttribute('x', Math.max(left, Math.min(right, x)))
    label.setAttribute('y', y)
  }
  return labels
}

function createArchitectureView({ send, redraw, rememberTurn }) {
  let snapshot
  let sourceNodes
  let sourceChildren
  let nodes = new Map()
  let mergedIds = new Map()
  let parents = new Map()
  let path = [null]
  let historyIndex = 0
  let selected
  let selectedEdge
  let lastTurnVisible = false
  let fitCanvas
  let heading

  function setSnapshot(next, graphNodes, graphChildren) {
    if (snapshot && snapshot.project !== next.project) {
      path = [null]
      historyIndex = 0
      selected = undefined
      selectedEdge = undefined
    }
    snapshot = next
    sourceNodes = graphNodes
    sourceChildren = graphChildren
    nodes = new Map((next.system?.nodes || []).map(node => [node.id, node]))
    mergedIds = new Map([...nodes.values()].flatMap(node =>
      Array.isArray(node.merged) ? node.merged.map(id => [id, node.id]) : []))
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
    selectedEdge = undefined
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
    selectedEdge = undefined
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
    const componentId = 'box:' + componentPath
    const component = componentPath && (nodes.get(mergedIds.get(componentId) || componentId) || nodes.get('box:@runtime/' + componentPath))
    const candidates = legacy?.file
      ? [...nodes.values()].filter(box => box.code.includes(legacy.file))
      : []
    const node = nodes.get(mergedIds.get(id) || id) || component || candidates.sort((a, b) => b.level - a.level)[0]
    if (!node) return false
    const parent = parents.get(node.id) ?? null
    if (parent !== scope()) {
      path = [...path.slice(0, historyIndex + 1), parent]
      historyIndex++
    }
    selected = node.id
    selectedEdge = undefined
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
      for (const known of nodes.get(mergedIds.get(id) || id)?.code || []) paths.add(known)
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
      panel.replaceChildren(element('h3', '', 'Architecture details'),
        element('p', 'muted', 'Select a box or connection to inspect its details.'))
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

  function renderEdgeDetails(panel, edge) {
    panel.replaceChildren(element('h3', '', fullEdgeLabel(edge)),
      element('p', 'muted', `${nodes.get(edge.from).title} → ${nodes.get(edge.to).title}`))
    section(panel, 'Evidence', (edge.evidence || []).map(site =>
      button(evidenceLocation(site), () => openCode(site.file, site.line), 'source')))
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
      for (const tech of node.tech.slice(0, badgeCount)) {
        const badge = element('span', 'architecture-badge', abbreviate(tech, badgeLimit))
        badge.title = tech
        badges.append(badge)
      }
      if (node.tech.length > badgeCount) {
        badges.append(element('span', 'architecture-badge architecture-badge-overflow', '+' + (node.tech.length - badgeCount)))
      }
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
    const fit = button('Fit', () => fitCanvas?.('toggle'))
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
    panel.setAttribute('aria-label', 'Architecture details')
    layout.append(viewport, panel)
    view.append(layout)

    function sizeViewport() {
      const top = viewport.getBoundingClientRect().top + window.scrollY
      const bottomPadding = parseFloat(window.getComputedStyle(container).paddingBottom) || 0
      viewport.style.height = Math.max(420, Math.floor(window.innerHeight - top - bottomPadding)) + 'px'
    }

    const boxes = visible()
    fit.disabled = !boxes.length
    if (!boxes.length) {
      selectedEdge = undefined
      renderDetails(panel, undefined)
      viewport.append(element('p', 'empty', 'No boxes in this view.'))
      fitCanvas = sizeViewport
      fitCanvas()
      return
    }
    const ids = new Set(boxes.map(node => node.id))
    const edges = snapshot.system.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to)
    const geometry = layoutArchitecture(boxes, edges, scope() === null ? systemColumnGap : columnGap)
    const frame = element('div', 'architecture-frame')
    const stage = element('div', 'architecture-stage')
    stage.style.width = geometry.width + 'px'
    stage.style.height = geometry.height + 'px'
    viewport.append(frame)
    frame.append(stage)
    const connections = architectureEdges(stage, edges, geometry, nodes, selectEdge)

    const highlights = new Set(focus?.nodes || [])
    const files = highlightFiles(highlights)
    const changes = new Map()
    const changedBoxes = new Map()
    if (lastTurnVisible) {
      for (const entry of snapshot.lastTurn?.nodes || []) {
        if (entry.node?.file) changes.set(entry.node.file, entry)
        const boxId = mergedIds.get(entry.node?.id) || entry.node?.id
        if (nodes.has(boxId)) changedBoxes.set(boxId, entry)
      }
      for (const entry of snapshot.lastTurn?.files || []) {
        if (entry.file && !changes.has(entry.file)) changes.set(entry.file, { ...entry, change: 'changed' })
      }
    }

    const cards = new Map()
    function updateDetails() {
      let activeEdge
      for (const { edge, control, route } of connections) {
        const active = architectureEdgeId(edge) === selectedEdge
        control.setAttribute('aria-pressed', String(active))
        route.classList.toggle('is-selected', active)
        if (active) activeEdge = edge
      }
      for (const [id, card] of cards) card.setAttribute('aria-pressed', String(id === selected))
      if (activeEdge) renderEdgeDetails(panel, activeEdge)
      else {
        selectedEdge = undefined
        renderDetails(panel, nodes.get(selected))
      }
    }

    function selectEdge(edge) {
      const hadBox = selected !== undefined
      selected = undefined
      selectedEdge = architectureEdgeId(edge)
      updateDetails()
      if (hadBox) publish()
    }

    function select(node) {
      selected = node.id
      selectedEdge = undefined
      updateDetails()
      publish()
    }
    for (const box of boxes) {
      const highlight = highlights.has(box.id) || box.code.some(file => files.has(file))
      const change = changedBoxes.get(box.id) || changes.get(box.code.find(file => changes.has(file)))
      const card = makeCard(box, geometry.positions.get(box.id), highlight, change, select)
      cards.set(box.id, card)
      stage.append(card)
    }
    updateDetails()
    let fitted = false
    fitCanvas = mode => {
      if (viewport.isConnected === false) return
      sizeViewport()
      const naturalZoom = Math.min(1, viewport.clientWidth / geometry.width, viewport.clientHeight / geometry.height)
      if (mode === 'resize') fitted = true
      // Open fitted when the whole level stays readable, so Level 0 fits on one screen.
      if (mode === 'initial') fitted = naturalZoom >= 0.55
      if (mode === 'toggle' && naturalZoom < 0.78) fitted = !fitted
      fit.textContent = fitted && naturalZoom < 0.78 ? 'Actual size' : 'Fit'
      const zoom = fitted ? naturalZoom : Math.max(0.78, naturalZoom)
      stage.style.transform = `scale(${zoom})`
      frame.style.width = Math.round(geometry.width * zoom) + 'px'
      frame.style.height = Math.round(geometry.height * zoom) + 'px'
      if (mode === 'toggle') viewport.scrollTo?.(0, 0)
    }
    fitCanvas('initial')
  }

  function key(event) {
    const target = event.target
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable) return
    if (event.key === 'Backspace' || (event.altKey && event.key === 'ArrowLeft')) {
      if (step(-1)) event.preventDefault()
    } else if (event.altKey && event.key === 'ArrowRight' && step(1)) event.preventDefault()
  }

  return { setSnapshot, render, reveal, key, fit: () => fitCanvas?.('resize'), selection: () => selected }
}
