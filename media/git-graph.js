'use strict'

// The Git tab's branch graph: one horizontal lane per branch, commits as dots from oldest (left) to newest (right).
// layoutGraph is pure (tested in node); renderGitGraph draws it with plain DOM and SVG, no library.

;(function () {
  const STEP = 30
  const LANE = 30
  const PAD = 24
  const RADIUS = 5
  const LANE_COLOURS = 8
  const SVG = 'http://www.w3.org/2000/svg'

  function layoutGraph({ branches, commits, defaultRef }) {
    const bySha = new Map(commits.map(item => [item.sha, item]))
    const order = [...branches].sort((a, b) => (b.ref === defaultRef) - (a.ref === defaultRef))
    const owner = new Map()
    // Each branch claims its own first-parent chain; the default branch goes first, so it keeps the shared history.
    order.forEach((branch, index) => {
      for (let at = bySha.get(branch.head); at && !owner.has(at.sha); at = bySha.get(at.parents[0])) owner.set(at.sha, index)
    })
    // Commits no listed branch points at (merged and deleted branches) follow the commit that brought them in.
    const children = new Map()
    for (const item of commits) for (const parent of item.parents) children.set(parent, [...(children.get(parent) ?? []), item.sha])
    for (const item of commits) {
      if (owner.has(item.sha)) continue
      const kids = children.get(item.sha) ?? []
      const child = kids.find(sha => bySha.get(sha).parents[0] === item.sha && owner.has(sha)) ?? kids.find(sha => owner.has(sha))
      owner.set(item.sha, child === undefined ? 0 : owner.get(child))
    }
    const used = [...new Set(owner.values())].sort((a, b) => a - b)
    const laneOf = new Map(used.map((index, lane) => [index, lane]))
    const oldestFirst = [...commits].reverse()
    const tipsOf = new Map()
    for (const branch of branches) tipsOf.set(branch.head, [...(tipsOf.get(branch.head) ?? []), branch.ref])
    const dots = oldestFirst.map((item, index) => ({ ...item, x: PAD + index * STEP, lane: laneOf.get(owner.get(item.sha)),
      tips: tipsOf.get(item.sha) ?? [] }))
    const dot = new Map(dots.map(item => [item.sha, item]))
    const lanes = used.map((index, lane) => {
      const first = dots.find(item => item.lane === lane)
      return { ...order[index], lane, startX: first.x, colour: lane % LANE_COLOURS }
    })
    const drawn = new Set(lanes.map(lane => lane.ref))
    const links = []
    for (const item of dots) for (const parent of item.parents) if (dot.has(parent)) links.push({ parent, child: item.sha })
    return { lanes, hidden: order.filter(branch => !drawn.has(branch.ref)), dots, links,
      width: PAD * 2 + Math.max(0, dots.length - 1) * STEP, height: lanes.length * LANE }
  }

  const y = lane => lane * LANE + LANE / 2

  function svg(tag, attributes = {}) {
    const node = document.createElementNS(SVG, tag)
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value))
    return node
  }

  function when(time) {
    return new Date(time * 1000).toISOString().slice(0, 10)
  }

  // left / right: the refs picked. onPick(ref) is called for a branch label or a tip dot.
  function renderGitGraph({ graph, left, right, onPick, element, button, scrollLeft, onScroll }) {
    const layout = layoutGraph(graph)
    const root = element('div', 'git-graph')
    root.setAttribute('role', 'group')
    root.setAttribute('aria-label', 'Git branches over time, oldest on the left')
    const scroller = element('div', 'git-graph-scroll')
    scroller.tabIndex = 0
    const body = element('div', 'git-graph-body')
    const labels = element('div', 'git-lane-labels')
    for (const lane of layout.lanes) {
      const role = lane.ref === left ? 'Left' : lane.ref === right ? 'Right' : ''
      const label = button(lane.label, () => onPick(lane.ref), `git-lane-label lane-c${lane.colour}`)
      label.title = lane.ref
      label.style.height = LANE + 'px'
      label.setAttribute('aria-pressed', String(!!role))
      if (role) label.append(element('span', 'git-lane-role', role))
      labels.append(label)
    }
    const canvas = svg('svg', { class: 'git-graph-svg', width: layout.width, height: layout.height,
      viewBox: `0 0 ${layout.width} ${layout.height}`, role: 'presentation' })
    const dot = new Map(layout.dots.map(item => [item.sha, item]))
    layout.lanes.forEach(lane => canvas.append(svg('line', { class: 'git-lane-line', x1: 0, x2: layout.width,
      y1: y(lane.lane), y2: y(lane.lane) })))
    for (const { parent, child } of layout.links) {
      const from = dot.get(parent)
      const to = dot.get(child)
      const middle = (from.x + to.x) / 2
      const d = from.lane === to.lane ? `M${from.x} ${y(from.lane)}H${to.x}`
        : `M${from.x} ${y(from.lane)}C${middle} ${y(from.lane)} ${middle} ${y(to.lane)} ${to.x} ${y(to.lane)}`
      canvas.append(svg('path', { class: `git-link lane-c${layout.lanes[to.lane].colour}`, d }))
    }
    let drag
    for (const item of layout.dots) {
      const lane = layout.lanes[item.lane]
      const circle = svg('circle', { class: `git-dot lane-c${lane.colour}${item.tips.length ? ' is-tip' : ''}`,
        cx: item.x, cy: y(item.lane), r: item.tips.length ? RADIUS + 1 : RADIUS })
      const title = svg('title')
      title.textContent = `${item.sha.slice(0, 7)} ${item.subject}\n${item.author} · ${when(item.time)}`
      circle.append(title)
      if (item.tips.length) {
        circle.setAttribute('role', 'button')
        circle.setAttribute('tabindex', '0')
        circle.setAttribute('aria-label', 'Pick ' + item.tips.map(ref => graph.branches.find(branch => branch.ref === ref).label).join(', '))
        circle.addEventListener('click', () => { if (!drag?.moved) onPick(item.tips[0]) })
        circle.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') onPick(item.tips[0]) })
      }
      canvas.append(circle)
    }
    body.append(labels, canvas)
    scroller.append(body)
    // Drag along the graph; a drag is not a click on a tip. The next pointerdown starts a fresh gesture.
    scroller.addEventListener('pointerdown', event => { drag = { x: event.clientX, left: scroller.scrollLeft, moved: false } })
    scroller.addEventListener('pointermove', event => {
      if (!drag || event.buttons === 0) return
      const delta = event.clientX - drag.x
      if (Math.abs(delta) > 4) drag.moved = true
      scroller.scrollLeft = drag.left - delta
    })
    scroller.addEventListener('scroll', () => onScroll?.(scroller.scrollLeft))
    root.append(scroller)
    // Newest on the right: start there, unless the user had scrolled.
    requestAnimationFrame(() => { scroller.scrollLeft = scrollLeft ?? scroller.scrollWidth })
    return { node: root, layout }
  }

  const api = { layoutGraph, renderGitGraph }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else globalThis.gitGraph = api
})()
