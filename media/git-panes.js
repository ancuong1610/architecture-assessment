'use strict'

// Pure helpers for the Git tab's two maps. They read the comparison the extension already built:
// the left side's boxes (baseNodes), the right side's map (nodes), and the diff statuses (overlay). No second diff.

;(function () {
  const plural = (n, singular, many = singular + 's') => `${n} ${n === 1 ? singular : many}`
  const STATUS_ORDER = ['added', 'removed', 'moved', 'changed', 'unanalysed']

  // One row per box shown at this level (the top level, or the boxes inside `scope`), with whether the left and the right side have it.
  // Order follows the left side; a box that only the right side has goes right after the box that precedes it there.
  function paneRows({ baseNodes, nodes, overlayBoxes = {}, scope = null }) {
    const base = new Map(baseNodes.map(node => [node.id, node]))
    const head = new Map(nodes.map(node => [node.id, node]))
    const inside = (byId, id) => (byId.get(id)?.children ?? []).filter(child => byId.has(child))
    // A repository without recognised apps or services has one wrapper box, "Project". One box is not a map, so the
    // top level shows what is inside it.
    const top = (list, byId) => {
      let ids = list.filter(node => node.level === 0).map(node => node.id)
      while (ids.length === 1 && inside(byId, ids[0]).length) ids = inside(byId, ids[0])
      return ids
    }
    const idsAt = (list, byId) => scope === null ? top(list, byId) : inside(byId, scope)
    const left = idsAt(baseNodes, base)
    const right = idsAt(nodes, head)
    const order = [...left]
    right.forEach((id, index) => {
      if (order.includes(id)) return
      const previous = order.indexOf(right[index - 1])
      order.splice(previous + 1, 0, id)
    })
    return order.map(id => {
      const onBase = base.has(id)
      const onHead = head.has(id)
      const node = head.get(id) ?? base.get(id)
      const change = overlayBoxes[id]
      const status = onBase && onHead ? change?.status ?? 'unchanged' : onHead ? 'added' : 'removed'
      const fallback = { added: 'Added', removed: 'Removed' }[status]
      return { id, title: node.title, role: node.role || '', kind: node.kind, status, text: change?.text ?? fallback ?? '',
        onBase, onHead, hasChildren: (head.get(id)?.children?.length ?? 0) + (base.get(id)?.children?.length ?? 0) > 0 }
    })
  }

  // The arrows of both sides in one list: the right side's arrows (unchanged, added, relabelled) plus the removed ones that only the
  // diff knows. Each arrow is lifted to the boxes on show; arrows that stay inside one box are not drawn at this level.
  // `base` and `head` are the arrow's look on that side (undefined: not on that side).
  function mapEdges({ edges, flows, rows, baseNodes, nodes }) {
    const parent = new Map()
    for (const node of [...baseNodes, ...nodes]) for (const child of node.children ?? []) parent.set(child, node.id)
    const titles = new Map(rows.map(row => [row.id, row.title]))
    const owner = id => {
      for (let at = id, steps = 0; at !== undefined && steps < 100; at = parent.get(at), steps++) if (titles.has(at)) return at
      return undefined
    }
    const key = edge => JSON.stringify([edge.from, edge.to, edge.kind])
    const changes = new Map(flows.map(flow => [key(flow), flow.status]))
    const raw = edges.map(edge => ({ ...edge, status: changes.get(key(edge)) ?? 'unchanged' }))
    const seen = new Set(raw.map(key))
    for (const flow of flows) if (!seen.has(key(flow))) raw.push(flow)
    const groups = new Map()
    for (const edge of raw) {
      const [from, to] = [owner(edge.from), owner(edge.to)]
      if (from === undefined || to === undefined || from === to) continue
      const id = JSON.stringify([from, to, edge.kind])
      if (!groups.has(id)) groups.set(id, { from, to, kind: edge.kind, label: edge.label, members: [] })
      groups.get(id).members.push(edge.status)
    }
    return [...groups.values()].map(({ members, ...group }) => {
      const side = (present, change) => !members.some(present) ? undefined
        : members.filter(present).some(status => status === change) ? change
          : members.filter(present).includes('relabelled') ? 'relabelled' : 'unchanged'
      const base = side(status => status !== 'added', 'removed')
      const head = side(status => status !== 'removed', 'added')
      return { ...group, fromTitle: titles.get(group.from), toTitle: titles.get(group.to), base, head,
        onBase: base !== undefined, onHead: head !== undefined,
        changed: [base, head].some(status => status !== undefined && status !== 'unchanged') }
    })
  }

  // The one deterministic sentence group above the panes: what is compared, and what the colours mean.
  function explainComparison({ left, right, ahead, behind = 0, rows, arrows, files, scopeTitle }) {
    const sides = `Left is ${left}, right is ${right} (${plural(ahead, 'commit')} ahead, ${behind} behind).`
    const counts = Object.fromEntries(STATUS_ORDER.map(status => [status, rows.filter(row => row.status === status).length]))
    const parts = STATUS_ORDER.filter(status => counts[status]).map((status, index) => {
      const label = status === 'unanalysed' ? 'changed, not analysed' : status
      return index === 0 ? `${plural(counts[status], 'box', 'boxes')} ${label}` : `${counts[status]} ${label}`
    })
    const where = scopeTitle ? `Inside ${scopeTitle}: ` : ''
    if (!parts.length && !arrows) {
      const differ = files ? ` ${plural(files, 'file')} differ${files === 1 ? 's' : ''}.` : ''
      return `${sides} Nothing changed ${scopeTitle ? 'inside ' + scopeTitle : 'in the architecture at this level'}: no box or arrow was added, removed or changed.${differ}`
    }
    const summary = [parts.join(', '), arrows ? `${plural(arrows, 'arrow')} changed` : ''].filter(Boolean).join('; ')
    return `${sides} ${where}${summary}. Coloured boxes are where the change happens.`
  }

  // The right pane of the Forecast view: the base map, the boxes the forecast changes or removes marked in place, and the boxes it adds
  // (id "forecast:<name>", right side only). New boxes show at the top level; a new level-1 box also shows inside any level-0 box.
  // Same row and arrow shape as paneRows and mapEdges, plus `forecast: true` on everything the forecast says.
  function forecastRows({ baseNodes, baseEdges = [], forecast, scope = null }) {
    const boxes = forecast?.boxes ?? []
    const overlayBoxes = Object.fromEntries(boxes.filter(box => box.id !== undefined)
      .map(box => [box.id, { status: box.status, text: box.reason || '' }]))
    const rows = paneRows({ baseNodes, nodes: baseNodes, overlayBoxes, scope }).map(row => {
      const marked = overlayBoxes[row.id]
      if (!marked) return row
      return { ...row, forecast: true, onHead: row.status !== 'removed', text: marked.text }
    })
    const level = scope === null ? undefined : baseNodes.find(node => node.id === scope)?.level
    const added = new Map()
    for (const box of boxes) {
      if (box.status !== 'added' || box.newName === undefined || added.has(box.newName)) continue
      if (scope === null || (box.level === 1 && level === 0)) {
        added.set(box.newName, { id: 'forecast:' + box.newName, title: box.newName, role: '', kind: undefined, status: 'added',
          text: box.reason || '', onBase: false, onHead: true, hasChildren: false, forecast: true })
      }
    }
    rows.push(...added.values())
    const endId = end => added.has(end) ? 'forecast:' + end : end
    const flows = (forecast?.arrows ?? []).map(arrow => ({ from: endId(arrow.from), to: endId(arrow.to), kind: arrow.kind,
      status: arrow.status }))
    const arrows = mapEdges({ edges: baseEdges, flows, rows, baseNodes, nodes: baseNodes })
      .map(arrow => ({ ...arrow, forecast: arrow.changed }))
    return { rows, arrows }
  }

  const api = { paneRows, mapEdges, explainComparison, forecastRows }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else globalThis.gitPanes = api
})()
