/* global cytoscape, ELK */
'use strict'

// The Git tab's two maps: the left branch's architecture and the right branch's, as boxes and arrows, side by side.
// ONE layout is computed on the union of both sides (media/map-layout.js, the same ELK layout as the Architecture tab), so a box
// that exists on both sides sits at the same place in both maps. A box only one side has leaves the other map empty there.
// The two maps pan and zoom together. Boxes are HTML cards over a Cytoscape canvas that draws the frames and the arrows.

;(function () {
  const layout = typeof require === 'function' ? require('./map-layout.js') : globalThis.mapLayout
  const CARD = { width: 200, height: 84 }
  const PADDING = 28
  const MIN_ZOOM = 0.2
  const MAX_ZOOM = 2.5
  const FALLBACK = { card: '#0f172a', border: '#334155', edge: '#64748b', added: '#34d399', removed: '#f87171',
    changed: '#fbbf24', moved: '#38bdf8', affected: '#94a3b8', accent: '#38bdf8' }
  const STATUS_WORDS = { added: 'added', removed: 'removed', changed: 'changed', moved: 'moved',
    affected: 'depends on a changed box', unanalysed: 'changed, not analysed' }
  const BOX_KINDS = ['app', 'service', 'store', 'external', 'actor']

  const arrowId = ({ from, to, kind }) => JSON.stringify([from, to, kind])

  // The graph both maps are laid out from: every box and every arrow of either side.
  function unionGraph(rows, arrows) {
    return { nodes: rows.map(row => ({ id: row.id })), edges: arrows.map(arrow => ({ id: arrowId(arrow), from: arrow.from, to: arrow.to })) }
  }

  // Boxes with no arrows between them are packed into a block that fits the pane instead of one long row.
  async function layoutMaps(elk, rows, arrows) {
    const sizes = new Map(rows.map(row => [row.id, CARD]))
    const graph = unionGraph(rows, arrows)
    const linked = new Set(graph.edges.flatMap(edge => [edge.from, edge.to]))
    const lone = graph.nodes.filter(node => !linked.has(node.id))
    if (lone.length < 5) return layout.arrangeGraph(elk, graph, sizes)
    if (!linked.size) return layout.arrangeGraph(elk, graph, sizes, 1.6)
    // Boxes without arrows would sit in one long row and shrink the whole map, so they wrap under the linked ones.
    const placed = await layout.arrangeGraph(elk, { ...graph, nodes: graph.nodes.filter(node => linked.has(node.id)) }, sizes)
    const above = [...placed.positions.values()]
    const left = Math.min(...above.map(box => box.x))
    const top = Math.max(...above.map(box => box.y + box.height)) + 56
    lone.forEach((node, index) => placed.positions.set(node.id, { x: left + (index % 4) * (CARD.width + 28),
      y: top + Math.floor(index / 4) * (CARD.height + 28), width: CARD.width, height: CARD.height }))
    return placed
  }

  function mapStyle(node) {
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : undefined
    const colour = name => style?.getPropertyValue?.('--git-' + name)?.trim() || FALLBACK[name]
    const arrow = name => ({ 'line-color': colour(name), 'target-arrow-color': colour(name) })
    return [
      { selector: 'node', style: { shape: 'round-rectangle', 'corner-radius': 6, 'background-color': colour('card'),
        'border-width': 1, 'border-color': colour('border'), width: 'data(width)', height: 'data(height)' } },
      { selector: 'node.chg-added', style: { 'border-color': colour('added'), 'border-width': 2.5 } },
      { selector: 'node.chg-removed', style: { 'border-color': colour('removed'), 'border-width': 2.5, 'border-style': 'dashed',
        'background-opacity': 0.5 } },
      { selector: 'node.chg-changed', style: { 'border-color': colour('changed'), 'border-width': 2.5 } },
      { selector: 'node.chg-unanalysed', style: { 'border-color': colour('changed'), 'border-width': 2.5, 'border-style': 'dotted' } },
      { selector: 'node.chg-moved', style: { 'border-color': colour('moved'), 'border-width': 2.5 } },
      { selector: 'node.chg-affected', style: { 'border-color': colour('affected'), 'border-width': 1.5, 'border-style': 'dashed' } },
      { selector: 'node.git-selected', style: { 'overlay-color': colour('accent'), 'overlay-opacity': 0.2, 'overlay-padding': 5 } },
      { selector: 'node.git-focus', style: { 'overlay-color': colour('accent'), 'overlay-opacity': 0.3, 'overlay-padding': 8 } },
      { selector: 'node.forecast', style: { 'border-style': 'dashed' } },
      { selector: 'edge', style: { width: 1.5, 'curve-style': 'taxi', 'taxi-direction': 'vertical', ...arrow('edge'),
        'target-arrow-shape': 'triangle', 'arrow-scale': 0.9 } },
      { selector: 'edge.chg-flow-added', style: { width: 2.6, ...arrow('added') } },
      { selector: 'edge.chg-flow-removed', style: { width: 2.6, 'line-style': 'dashed', ...arrow('removed') } },
      { selector: 'edge.chg-flow-relabelled', style: { width: 2.6, ...arrow('changed') } },
      { selector: 'edge.forecast', style: { 'line-style': 'dashed' } }
    ]
  }

  // element(tag, className, text) and button(label, onClick, className) are the page's helpers.
  // onSelect(id) and onInside(id) tell the Git tab which box was picked or opened.
  function createGitMaps({ element, button, onSelect, onInside }) {
    const root = element('div', 'git-maps')
    root.setAttribute('role', 'group')
    root.setAttribute('aria-label', 'Architecture of the left and the right branch')
    const tools = element('div', 'git-map-tools')
    const note = element('p', 'muted git-map-note')
    note.setAttribute('role', 'status')
    const panes = [0, 1].map(() => {
      const holder = element('div', 'git-map-pane')
      const title = element('h3', 'git-pane-title')
      const frame = element('div', 'git-map')
      const canvas = element('div', 'git-map-canvas')
      const overlay = element('div', 'git-map-cards')
      // The page keeps scrolling: wheel zoom needs Ctrl or Cmd.
      canvas.addEventListener('wheel', event => { if (!event.ctrlKey && !event.metaKey) event.stopImmediatePropagation() }, { capture: true })
      frame.append(canvas, overlay)
      holder.append(title, frame)
      return { holder, title, frame, canvas, overlay, cards: new Map(), cy: undefined, watcher: undefined }
    })
    // A canvas that gets its size later (the tab was hidden, the panel was resized) redraws itself.
    if (typeof ResizeObserver === 'function') {
      for (const pane of panes) {
        pane.watcher = new ResizeObserver(() => resizeIfSized(pane))
        pane.watcher.observe(pane.canvas)
      }
    }
    const strip = element('div', 'git-map-panes')
    strip.append(panes[0].holder, panes[1].holder)
    root.append(tools, note, strip)

    let elk
    let data
    let dataKey
    let placement
    let run = 0
    let following = false
    let fitted = false

    // Cytoscape clears its drawing when it is resized while detached or 0 x 0, and nothing redraws it: resize only a canvas that has a size.
    const sized = pane => pane.canvas.clientWidth > 0 && pane.canvas.clientHeight > 0

    function resizeIfSized(pane) {
      if (!pane.cy || !sized(pane)) return
      pane.cy.resize()
      if (!fitted && placement) fit()
      paintViewport(pane)
    }

    const side = index => row => (index === 0 ? row.onBase : row.onHead)
    const present = index => new Set(data.rows.filter(side(index)).map(row => row.id))

    function paintViewport(pane) {
      const { x, y } = pane.cy.pan()
      pane.overlay.style.transform = `translate(${x}px, ${y}px) scale(${pane.cy.zoom()})`
    }

    // One map moved: the other one follows, so a box stays level with its twin.
    function follow(from) {
      paintViewport(from)
      if (following) return
      following = true
      try {
        for (const pane of panes) {
          if (pane === from || !pane.cy) continue
          pane.cy.viewport({ zoom: from.cy.zoom(), pan: from.cy.pan() })
          paintViewport(pane)
        }
      } finally {
        following = false
      }
    }

    function fit() {
      const [pane] = panes
      if (!pane.cy || !placement) return
      const width = pane.canvas.clientWidth
      const height = pane.canvas.clientHeight
      if (!width || !height) return
      const boxes = [...placement.positions.values()]
      const left = Math.min(...boxes.map(box => box.x - box.width / 2))
      const top = Math.min(...boxes.map(box => box.y - box.height / 2))
      const wide = Math.max(...boxes.map(box => box.x + box.width / 2)) - left
      const tall = Math.max(...boxes.map(box => box.y + box.height / 2)) - top
      const zoom = Math.max(MIN_ZOOM, Math.min(1, (width - 2 * PADDING) / wide, (height - 2 * PADDING) / tall))
      pane.cy.viewport({ zoom, pan: { x: (width - wide * zoom) / 2 - left * zoom, y: (height - tall * zoom) / 2 - top * zoom } })
      // Cytoscape fires no viewport event when the viewport does not change: sync both panes and paint their cards explicitly.
      for (const other of panes) {
        if (other !== pane && other.cy) other.cy.viewport({ zoom: pane.cy.zoom(), pan: pane.cy.pan() })
        if (other.cy) paintViewport(other)
      }
      fitted = true
    }

    function zoomBy(factor) {
      const [pane] = panes
      if (!pane.cy) return
      pane.cy.zoom({ level: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pane.cy.zoom() * factor)),
        renderedPosition: { x: pane.canvas.clientWidth / 2, y: pane.canvas.clientHeight / 2 } })
    }

    function card(row, index) {
      const { x, y } = placement.positions.get(row.id)
      // A forecast mark belongs to the right map; the left map is the plain base.
      const forecast = row.forecast && index === 1
      const status = row.forecast && index === 0 ? 'unchanged' : row.status
      const label = STATUS_WORDS[status]
      const holder = element('div', `git-card chg-${status}${forecast ? ' forecast' : ''}`)
      holder.dataset.kind = BOX_KINDS.includes(row.kind) ? row.kind : 'other'
      Object.assign(holder.style, { left: x - CARD.width / 2 + 'px', top: y - CARD.height / 2 + 'px',
        width: CARD.width + 'px', height: CARD.height + 'px' })
      const open = button('', () => onSelect(row.id), 'git-card-main')
      open.dataset.node = row.id
      open.setAttribute('aria-pressed', 'false')
      open.setAttribute('aria-label', `${row.title}${label ? ', ' + (forecast ? 'forecast ' : '') + label : ''}, ${index === 0 ? 'left' : 'right'} side`)
      open.title = [row.title, row.text].filter(Boolean).join(': ')
      open.append(element('span', 'git-card-title', row.title))
      if (forecast) open.append(element('span', 'git-card-badge', 'forecast'))
      else if (label) open.append(element('span', 'git-card-badge', label))
      if (row.role) open.append(element('span', 'git-card-role', row.role))
      holder.append(open)
      if (row.hasChildren) {
        const inside = button('Inside ›', () => onInside(row.id), 'git-card-inside')
        inside.setAttribute('aria-label', 'Inside ' + row.title)
        inside.title = `Show the boxes inside ${row.title}`
        holder.append(inside)
        holder.addEventListener('dblclick', () => onInside(row.id))
      }
      return holder
    }

    function elementsFor(index) {
      const ids = present(index)
      const nodes = data.rows.filter(side(index)).map(row => {
        const { x, y } = placement.positions.get(row.id)
        return { group: 'nodes', data: { id: row.id, width: CARD.width, height: CARD.height }, position: { x, y },
          classes: [row.forecast && index === 0 || row.status === 'unchanged' ? '' : 'chg-' + row.status,
            row.forecast && index === 1 ? 'forecast' : ''].filter(Boolean).join(' ') }
      })
      const edges = data.arrows.filter(arrow => (index === 0 ? arrow.onBase : arrow.onHead) && ids.has(arrow.from) && ids.has(arrow.to))
        .map(arrow => ({ group: 'edges', data: { id: arrowId(arrow), source: arrow.from, target: arrow.to },
          classes: [['added', 'removed', 'relabelled'].includes(index === 0 ? arrow.base : arrow.head) && !(arrow.forecast && index === 0)
            ? 'chg-flow-' + (index === 0 ? arrow.base : arrow.head) : '', arrow.forecast && index === 1 ? 'forecast' : ''].filter(Boolean).join(' ') }))
      return [...nodes, ...edges]
    }

    function draw() {
      note.hidden = true
      fitted = false
      const style = mapStyle(root)
      panes.forEach((pane, index) => {
        pane.cy?.destroy()
        pane.cards = new Map(data.rows.filter(side(index)).map(row => [row.id, card(row, index)]))
        pane.overlay.replaceChildren(...pane.cards.values())
        pane.cy = cytoscape({ container: pane.canvas, elements: elementsFor(index), style, layout: { name: 'preset', fit: false },
          minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, autoungrabify: true, autounselectify: true, boxSelectionEnabled: false })
        layout.routeEdges(pane.cy, placement.routes)
        pane.cy.on('viewport', () => follow(pane))
      })
      fit()
      for (const pane of panes) paintViewport(pane)
      paintSelection()
      paintFocus()
    }

    function paintSelection() {
      for (const pane of panes) {
        for (const [id, holder] of pane.cards) holder.firstElementChild.setAttribute('aria-pressed', String(id === data.selected))
        if (!pane.cy) continue
        pane.cy.nodes().removeClass('git-selected')
        if (data.selected) pane.cy.getElementById(data.selected).addClass('git-selected')
      }
    }

    // Boxes a summary chip points at (input.focus: a list of box ids) carry the class git-focus on the cards and on the canvas.
    function paintFocus() {
      const ids = new Set(data.focus ?? [])
      for (const pane of panes) {
        for (const [id, holder] of pane.cards) holder.classList.toggle('git-focus', ids.has(id))
        if (!pane.cy) continue
        pane.cy.nodes().removeClass('git-focus')
        for (const id of ids) pane.cy.getElementById(id).addClass('git-focus')
      }
    }

    function arrange() {
      const token = ++run
      placement = undefined
      for (const pane of panes) {
        pane.cy?.destroy()
        pane.cy = undefined
        pane.cards.clear()
        pane.overlay.replaceChildren()
        pane.overlay.style.transform = ''
      }
      note.hidden = false
      if (!data.rows.length) {
        note.textContent = 'There are no boxes at this level.'
        return
      }
      if (typeof ELK !== 'function' || typeof cytoscape !== 'function' || !layout) {
        note.textContent = 'Map layout libraries could not load. Reload the map or reinstall the extension.'
        dataKey = undefined
        return
      }
      note.textContent = 'Arranging the maps…'
      const failed = () => {
        if (token !== run) return
        dataKey = undefined
        note.hidden = false
        note.textContent = 'Could not arrange these maps. Pick another level or refresh the comparison.'
      }
      try {
        elk ??= new ELK()
        layoutMaps(elk, data.rows, data.arrows).then(result => {
          if (token !== run) return
          placement = result
          draw()
        }).catch(failed)
      } catch {
        failed()
      }
    }

    // rows: one per box at this level; arrows: from mapEdges; sides: [{ side, ref, commit }, { side, ref, commit }].
    function update(input) {
      data = input
      input.sides.forEach(({ side: name, ref, commit }, index) => {
        panes[index].title.replaceChildren(element('span', 'git-pane-side', name), element('span', 'git-pane-ref', ref ?? ''),
          element('code', 'muted', commit))
        panes[index].frame.setAttribute('role', 'group')
        panes[index].frame.setAttribute('aria-label', `${name} architecture: ${ref ?? 'no branch'}`)
      })
      const key = JSON.stringify([input.rows, input.arrows])
      if (key !== dataKey) {
        dataKey = key
        arrange()
        return
      }
      for (const pane of panes) resizeIfSized(pane)
      paintSelection()
      paintFocus()
    }

    const fitButton = button('Fit', fit, 'button git-map-tool')
    const zoomIn = button('+', () => zoomBy(1.25), 'button git-map-tool')
    const zoomOut = button('−', () => zoomBy(0.8), 'button git-map-tool')
    const hint = 'Drag to move both maps. Ctrl or Cmd and scroll to zoom.'
    fitButton.title = 'Fit both maps. ' + hint
    zoomIn.title = 'Zoom both maps in. ' + hint
    zoomOut.title = 'Zoom both maps out. ' + hint
    fitButton.setAttribute('aria-label', 'Fit both maps')
    zoomIn.setAttribute('aria-label', 'Zoom both maps in')
    zoomOut.setAttribute('aria-label', 'Zoom both maps out')
    root.setAttribute('aria-description', hint)
    tools.append(fitButton, zoomIn, zoomOut, element('span', 'muted git-map-caption', 'Drag to move · Ctrl/Cmd+scroll to zoom'))

    // Scrolls the maps into view (a chip was clicked far above them).
    const reveal = () => root.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    return { node: root, update, reveal, destroy() { run++; for (const pane of panes) { pane.watcher?.disconnect(); pane.cy?.destroy() } } }
  }

  const api = { createGitMaps, layoutMaps, unionGraph, arrowId, CARD }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else globalThis.gitMaps = api
})()
