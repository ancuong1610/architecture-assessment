'use strict'

// Pure helpers for the Git tab's side-by-side panes. They read the comparison the extension already built:
// the left side's boxes (baseNodes), the right side's map (nodes), and the diff statuses (overlay). No second diff.

;(function () {
  const plural = (n, singular, many = singular + 's') => `${n} ${n === 1 ? singular : many}`
  const STATUS_ORDER = ['added', 'removed', 'moved', 'changed', 'unanalysed']

  // One row per box shown at this level (the top level, or the boxes inside `scope`). A row has a left and a right cell.
  // Order follows the left side; a box that only the right side has goes right after the box that precedes it there.
  function paneRows({ baseNodes, nodes, overlayBoxes = {}, scope = null }) {
    const base = new Map(baseNodes.map(node => [node.id, node]))
    const head = new Map(nodes.map(node => [node.id, node]))
    const idsAt = (list, byId) => scope === null
      ? list.filter(node => node.level === 0).map(node => node.id)
      : (byId.get(scope)?.children ?? []).filter(id => byId.has(id))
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

  // Changed arrows, lifted to the boxes that are on show. Arrows that stay inside one box are not shown at this level.
  function changedArrows({ flows, rows, baseNodes, nodes }) {
    const parent = new Map()
    for (const node of [...baseNodes, ...nodes]) for (const child of node.children ?? []) parent.set(child, node.id)
    const titles = new Map(rows.map(row => [row.id, row.title]))
    const owner = id => {
      for (let at = id, steps = 0; at !== undefined && steps < 100; at = parent.get(at), steps++) if (titles.has(at)) return at
      return undefined
    }
    const seen = new Set()
    const arrows = []
    for (const flow of flows) {
      const from = owner(flow.from)
      const to = owner(flow.to)
      const key = JSON.stringify([from, to, flow.status])
      if (from === undefined || to === undefined || from === to || seen.has(key)) continue
      seen.add(key)
      arrows.push({ from, to, fromTitle: titles.get(from), toTitle: titles.get(to), kind: flow.kind, label: flow.label, status: flow.status })
    }
    return arrows
  }

  // The one deterministic sentence group above the panes: what is compared, and what the colours mean.
  function explainComparison({ left, right, ahead, behind = 0, rows, arrows, files, fork, scopeTitle }) {
    const sides = behind > 0
      ? `Left is ${left} as it was where ${right} branched off${fork ? ` (${fork})` : ''}; ${left} has ${plural(behind, 'newer commit')} that right does not include. Right is ${right} (${plural(ahead, 'commit')} ahead).`
      : `Left is ${left}, right is ${right} (${plural(ahead, 'commit')} ahead).`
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

  const api = { paneRows, changedArrows, explainComparison }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else globalThis.gitPanes = api
})()
