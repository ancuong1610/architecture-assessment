/* global element, button, state, gitPanes, gitGraph */
'use strict'

// The Git tab: the branch graph on top, and below it the architecture of two picked branches side by side.
// All data comes from src/git-tab.cjs: the graph (git-graph-result) and one comparison (git-compare-result).
function createGitView({ send, redraw }) {
  let graph
  let left
  let right
  let slot = 'right'
  let requested
  let comparison
  let pending
  let error
  let scope = null
  let selected
  let nodes = new Map()
  let parents = new Map()
  let changes = new Map()
  let graphScroll
  let includeCode = false
  let summary

  const short = sha => sha.slice(0, 7)
  const refLabel = ref => graph?.branches.find(row => row.ref === ref)?.label
    || ref?.replace(/^refs\/(?:heads|remotes)\//, '')
  const titleOf = id => nodes.get(id)?.title ?? id
  const plural = (n, singular, plural = singular + 's') => `${n} ${n === 1 ? singular : plural}`
  const same = (a, b) => a !== undefined && a === b

  function request(type, fields) {
    if (pending && type !== 'git-compare') return
    pending = type
    error = undefined
    send(type, fields)
    redraw()
  }

  function compare() {
    if (!left || !right || left === right) return
    if (requested?.branch === left && requested.other === right && (comparison || pending === 'git-compare')) return
    requested = { branch: left, other: right, mode: 'three-dot' }
    comparison = selected = summary = undefined
    scope = null
    includeCode = false
    request('git-compare', requested)
  }

  // A pick fills the open slot, then the other slot is next. Two different branches start the comparison.
  function pick(ref) {
    if (!ref) return
    const other = slot === 'left' ? 'right' : 'left'
    if (slot === 'left') left = ref
    else right = ref
    if (same(slot === 'left' ? right : left, ref)) {
      if (slot === 'left') right = undefined
      else left = undefined
    }
    slot = other
    if (left && right && left !== right) compare()
    else redraw()
  }

  function swap() {
    if (!left || !right) return
    ;[left, right] = [right, left]
    compare()
  }

  function sidesOf(data) {
    return data.other ? [data.branch, data.other] : [data.target, data.branch]
  }

  function receive(message) {
    switch (message.type) {
      case 'git-focus-start': {
        state.tab = 'git'
        state.query = ''
        requested = { branch: message.branch, other: message.other, mode: message.mode, target: message.target }
        ;[left, right] = message.other ? [message.branch, message.other] : [message.target, message.branch]
        comparison = summary = error = selected = undefined
        scope = null
        includeCode = false
        pending = 'git-compare'
        redraw()
        return
      }
      case 'git-summary-status':
        if (comparison && comparison.base === message.base && comparison.head === message.head && summaryBusy()) {
          summary = message
          redraw()
        }
        return
      case 'git-graph-result': {
        graph = message.data
        const known = ref => graph.branches.some(row => row.ref === ref)
        if (!known(left)) left = undefined
        if (!known(right)) right = undefined
        if (!left && known(graph.defaultRef)) left = graph.defaultRef
        const current = graph.branches.find(row => row.current)?.ref
        // First visit: the default branch against the one that is checked out.
        if (!right && current && current !== left) right = current
        slot = !right ? 'right' : !left ? 'left' : slot
        pending = undefined
        if (left && right && left !== right && !comparison && !requested) compare()
        else redraw()
        return
      }
      case 'git-compare-result': {
        const [base, head] = sidesOf(message.data)
        // A result for an older pick is ignored.
        if (requested && (requested.branch !== message.data.branch || requested.other !== message.data.other)) return
        comparison = message.data
        ;[left, right] = [base, head]
        changes = new Map(comparison.diff.boxes.map(box => [box.id, box]))
        nodes = new Map([...comparison.baseNodes ?? [], ...comparison.ghostNodes, ...comparison.model.nodes].map(node => [node.id, node]))
        parents = new Map([...nodes.values()].flatMap(node => (node.children ?? []).map(id => [id, node.id])))
        scope = null
        selected = undefined
        pending = undefined
        if (comparison.focusId && showBox(comparison.focusId)) return
        redraw()
        return
      }
      case 'git-error':
        error = message.message || 'The Git action failed.'
        if (message.operation !== pending) {
          redraw()
          return
        }
        break
      case 'git-architecture-ready':
        if (pending !== 'git-show-architecture') return
        break
      case 'git-cancelled':
        if (message.operation === 'git-compare' && !comparison) error = 'Comparison cancelled.'
        else if (message.operation === 'git-graph') error = 'Branch refresh cancelled.'
        else if (message.operation === 'git-show-architecture') error = 'Architecture comparison cancelled.'
        break
      default: return
    }
    pending = undefined
    redraw()
  }

  // Bring one box into the panes: show the level it lives on and mark it.
  function showBox(id) {
    const node = nodes.get(id)
    if (!node) return false
    scope = node.level > 0 ? parents.get(id) ?? null : null
    selected = id
    redraw()
    return true
  }

  function summaryBusy() {
    return ['preparing', 'running', 'waiting'].includes(summary?.state)
  }

  function beginSummary(type) {
    summary = { state: 'preparing' }
    send(type, { base: comparison.base, head: comparison.head, includeCode: type === 'git-summarise' && includeCode })
    redraw()
  }

  function renderSummary(view) {
    const { cli, agent } = comparison.summaryOptions ?? {}
    const actions = element('div', 'git-actions git-summary-actions')
    const summarise = button('Summarise this branch', () => beginSummary(cli ? 'git-summarise' : 'git-summary-agent'))
    summarise.disabled = summaryBusy() || (!cli && !agent)
    const label = element('label')
    const checkbox = element('input')
    checkbox.type = 'checkbox'
    checkbox.checked = includeCode
    checkbox.disabled = summaryBusy() || !cli
    checkbox.addEventListener('change', () => { includeCode = checkbox.checked })
    label.append(checkbox, element('span', '', 'include code excerpts'))
    actions.append(summarise, label)
    if (agent) {
      const sendToAgent = button(`Send to ${agent} chat`, () => beginSummary('git-summary-agent'))
      sendToAgent.disabled = summaryBusy()
      sendToAgent.title = `Your ${agent} session reads the comparison through the architecture MCP server and posts the summary back.`
      actions.append(sendToAgent)
    }
    view.append(actions)

    const status = {
      preparing: 'Preparing branch summary…',
      running: summary?.agent ? `Running ${summary.agent}…` : 'Summarising branch…',
      waiting: `Waiting for ${summary?.agent ?? 'your coding agent'}… send the request in its chat.`,
      timeout: `${summary?.agent ?? 'The agent'} did not answer within 5 minutes.`, error: summary?.message,
      ready: summary?.sentences?.length ? undefined : 'No summary sentences cited changes in this comparison.'
    }[summary?.state]
    const description = !cli && !agent ? 'Connect a coding agent, or install the Claude or Codex CLI, to summarise.' : status
    if (description) {
      const notice = element('p', 'muted git-summary', description)
      notice.setAttribute('role', summary?.state === 'error' ? 'alert' : 'status')
      view.append(notice)
    }
    if (!summary?.sentences?.length) return
    const list = element('ul', 'git-summary-sentences')
    list.setAttribute('aria-label', 'AI branch summary')
    const flows = new Map(comparison.overlay.flows.map(flow => [`${flow.from}->${flow.to}:${flow.kind}`, flow]))
    for (const { text, refs } of summary.sentences) {
      const item = element('li')
      const chips = element('div', 'git-summary-refs')
      for (const ref of refs) {
        const flow = flows.get(ref)
        const title = flow ? `${titleOf(flow.from)} → ${titleOf(flow.to)} (${flow.kind})` : titleOf(ref)
        const chip = button(title, () => {
          showBox(flow ? flow.from : ref)
        }, 'button git-chip')
        chip.title = ref
        chips.append(chip)
      }
      item.append(element('span', 'git-ai-mark', '✦ AI'), element('span', '', text), chips)
      list.append(item)
    }
    view.append(list, element('p', 'muted git-summary',
      'AI-written. References are checked against the diff; the wording is not verified.'))
  }


  function fileRow(file) {
    const item = element('li', 'git-file-row')
    const status = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' }[file.status] || file.status
    item.append(element('span', 'git-chip', status),
      element('code', '', file.from ? `${file.from} → ${file.path}` : file.path),
      element('span', 'muted', Number.isFinite(file.add) && Number.isFinite(file.del) ? `+${file.add} / −${file.del}` : '—'),
      button('Open diff', () => send('git-open-diff', { file: file.path, base: comparison.base, head: comparison.head })))
    return item
  }

  function source(site, side) {
    if (!site.file) return element('span')
    return button(site.line ? `${site.file}:${site.line}` : site.file,
      () => send('open-code', { path: site.file, line: site.line, side, commit: comparison.head }), 'source')
  }

  function detailList(panel, title, items) {
    if (!items.length) return
    const section = element('section', 'architecture-detail-group')
    const list = element('ul')
    for (const item of items) {
      const row = element('li')
      row.append(item)
      list.append(row)
    }
    section.append(element('h4', '', title), list)
    panel.append(section)
  }

  function renderBoxDetails(panel, node) {
    panel.replaceChildren(element('h3', '', node?.title || 'Comparison details'))
    if (!node) {
      panel.append(element('p', 'muted', 'Select a box or flow to inspect its changes and evidence.'))
      return
    }
    if (node.describedBy === 'current-map') {
      panel.append(element('small', 'muted', 'description from the current map'))
    }
    const box = changes.get(node.id)
    if (!box) {
      panel.append(element('p', 'muted', 'Unchanged'))
      return
    }
    const status = comparison.overlay.boxes[node.id]
    panel.append(element('p', '', status?.text ?? 'Unchanged'))
    if (status?.testsOnly && status.status !== 'changed') {
      const structural = { added: 'Added box', moved: 'Moved box', removed: 'Removed box' }[status.status]
      if (structural) panel.append(element('p', 'muted', structural))
    }
    if (box.files.length) {
      const section = element('section', 'architecture-detail-group')
      const list = element('ul', 'git-file-list')
      list.append(...box.files.map(fileRow))
      section.append(element('h4', '', 'Changed files'), list)
      panel.append(section)
    }
    for (const [kind, label, side] of [['added', 'Added', 'head'], ['removed', 'Removed', 'base']]) {
      detailList(panel, label + ' behaviours from tests', box.behaviours[kind].map(behaviour =>
        element('span', '', behaviour.test)))
      detailList(panel, label + ' facts', box.facts[kind].map(fact => {
        const line = element('div')
        line.append(element('span', '', [fact.kind, fact.target, fact.detail].filter(Boolean).join(' · ')), source(fact, side))
        return line
      }))
    }
    detailList(panel, 'Dependency evidence', (box.via || []).flatMap(edge => edge.evidence.map(site => source(site, 'head'))))
    detailList(panel, 'Commits', (comparison.commitsByBox[node.id] || []).map(commit => {
      const row = element('span', '', short(commit.sha) + ' · ' + commit.subject)
      row.title = commit.sha
      return row
    }))
  }

  // Changed files, each listed once under the deepest box that owns it. A box name brings that box into the panes.
  function renderFiles(view) {
    const details = element('details', 'git-files')
    details.append(element('summary', '', `Changed files (${comparison.files.length}${comparison.diff.summary.truncated ? '+' : ''})`))
    view.append(details)
    if (!comparison.files.length) {
      details.append(element('p', 'empty', 'No files changed between these revisions.'))
      return
    }
    const groups = new Map()
    const owners = new Map()
    const rank = box => box.level - (nodes.get(box.id)?.kind === 'file' ? 100 : 0)
    for (const box of changes.values()) {
      for (const file of box.files) {
        const previous = owners.get(file.path)
        if (!previous || rank(box) > rank(previous) ||
          (rank(box) === rank(previous) && previous.status === 'removed' && box.status !== 'removed')) owners.set(file.path, box)
      }
    }
    const outsideMap = Symbol('outside map')
    const { unmapped } = comparison.diff.summary
    const unmappedPaths = new Set(unmapped?.map(file => file.path))
    for (const file of comparison.files) {
      const group = unmappedPaths.has(file.path) ? outsideMap : owners.get(file.path)?.id ?? (unmapped ? null : outsideMap)
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group).push(file)
    }
    for (const [id, files] of groups) {
      const section = element('section', 'git-file-group')
      const heading = element('h3')
      if (typeof id === 'string') heading.append(button(titleOf(id), () => showBox(id), 'git-branch'))
      else heading.textContent = id === outsideMap ? 'Outside the map' : 'Changed files'
      const rows = element('ul', 'git-file-list')
      rows.append(...files.map(fileRow))
      section.append(heading, rows)
      details.append(section)
    }
  }

  const STATUS_WORDS = { added: 'added', removed: 'removed', changed: 'changed', moved: 'moved',
    affected: 'depends on a changed box', unanalysed: 'changed, not analysed' }

  function renderCard(row, side) {
    const present = side === 'left' ? row.onBase : row.onHead
    if (!present) {
      const gap = element('div', 'git-card git-card-empty', side === 'left' ? 'Not on the left' : 'Not on the right')
      gap.setAttribute('aria-hidden', 'true')
      return gap
    }
    const cell = element('div', `git-card chg-${row.status}`)
    cell.dataset.kind = ['app', 'service', 'store', 'external', 'actor'].includes(row.kind) ? row.kind : 'other'
    const label = STATUS_WORDS[row.status]
    const open = button('', () => { selected = selected === row.id ? undefined : row.id; redraw() }, 'git-card-main')
    open.setAttribute('aria-pressed', String(selected === row.id))
    open.setAttribute('aria-label', `${row.title}${label ? ', ' + label : ''}, ${side} side`)
    open.dataset.node = row.id
    open.append(element('span', 'git-card-title', row.title))
    if (label) open.append(element('span', 'git-card-badge', label))
    if (row.role) open.append(element('span', 'git-card-role', row.role))
    if (row.text && label && !['added', 'removed'].includes(row.status)) open.append(element('span', 'git-card-status', row.text))
    cell.append(open)
    if (row.hasChildren) {
      const inside = button('Inside ›', () => { scope = row.id; redraw() }, 'git-card-inside')
      inside.title = `Show the boxes inside ${row.title}`
      cell.append(inside)
    }
    return cell
  }

  function renderBreadcrumb(view) {
    const trail = []
    for (let at = scope; at; at = parents.get(at)) trail.unshift(at)
    const bar = element('nav', 'git-breadcrumb')
    bar.setAttribute('aria-label', 'Architecture level')
    bar.append(trail.length ? button('Top level', () => { scope = null; redraw() }) : element('span', '', 'Top level'))
    trail.forEach((id, index) => {
      bar.append(element('span', 'muted', '›'))
      bar.append(index === trail.length - 1 ? element('span', '', titleOf(id)) : button(titleOf(id), () => { scope = id; redraw() }))
    })
    view.append(bar)
  }

  function renderLegend(view) {
    const legend = element('ul', 'git-legend')
    legend.setAttribute('aria-label', 'Colour legend')
    for (const [status, label] of [['added', 'Added'], ['removed', 'Removed'], ['changed', 'Changed'], ['moved', 'Moved'],
      ['affected', 'Depends on changed code'], ['unanalysed', 'Changed, not analysed']]) {
      const item = element('li', 'git-legend-item')
      const mark = element('span', 'git-legend-mark chg-' + status)
      mark.setAttribute('aria-hidden', 'true')
      item.append(mark, element('span', '', label))
      legend.append(item)
    }
    view.append(legend)
  }

  function arrowItem(arrow) {
    const text = `${arrow.fromTitle} → ${arrow.toTitle}${arrow.kind ? ' · ' + arrow.kind : ''} · ${arrow.status === 'relabelled' ? 'changed' : arrow.status}`
    const item = element('li', 'git-arrow chg-flow-' + arrow.status, text)
    if (arrow.label) item.title = arrow.label
    return item
  }

  // Both sides in one grid: row by row, so a box is in the same place on the left and on the right.
  function renderPanes(view, rows, arrows) {
    renderBreadcrumb(view)
    renderLegend(view)
    const grid = element('div', 'git-panes')
    grid.setAttribute('role', 'group')
    grid.setAttribute('aria-label', 'Architecture of the left and the right branch')
    const [leftSide, rightSide] = [['Left', left, comparison.base], ['Right', right, comparison.head]]
    for (const [side, ref, commit] of [leftSide, rightSide]) {
      const head = element('h3', 'git-pane-title')
      head.append(element('span', 'git-pane-side', side), element('span', 'git-pane-ref', refLabel(ref) ?? ''),
        element('code', 'muted', short(commit)))
      grid.append(head)
    }
    if (!rows.length) grid.append(element('p', 'empty git-panes-empty', 'There are no boxes at this level.'))
    for (const row of rows) grid.append(renderCard(row, 'left'), renderCard(row, 'right'))
    const mine = status => arrows.filter(arrow => status.includes(arrow.status))
    for (const [side, list] of [['left', mine(['removed', 'relabelled'])], ['right', mine(['added', 'relabelled'])]]) {
      const cell = element('div', 'git-arrows')
      if (list.length) {
        cell.append(element('h4', '', 'Arrows that changed'))
        const items = element('ul')
        items.append(...list.map(arrowItem))
        cell.append(items)
      }
      grid.append(cell)
    }
    view.append(grid)
    if (selected) {
      const panel = element('aside', 'inspector architecture-details git-box-details')
      panel.setAttribute('aria-label', 'Comparison details')
      renderBoxDetails(panel, nodes.get(selected))
      view.append(panel)
    }
  }

  function renderPicker(view) {
    const bar = element('div', 'git-toolbar')
    const choose = (side, value, label) => {
      const wrap = element('label', 'git-select')
      const select = element('select')
      select.setAttribute('aria-label', `${side} branch`)
      const none = element('option', '', 'Pick a branch')
      none.value = ''
      select.append(none)
      for (const row of graph?.branches ?? []) {
        const option = element('option', '', row.label)
        option.value = row.ref
        option.selected = row.ref === value
        select.append(option)
      }
      select.value = value ?? ''
      select.addEventListener('change', () => {
        slot = side === 'Left' ? 'left' : 'right'
        pick(select.value)
      })
      wrap.append(element('span', 'git-select-label', label), select)
      return wrap
    }
    const swapButton = button('⇄', swap)
    swapButton.title = 'Swap left and right'
    swapButton.setAttribute('aria-label', 'Swap left and right')
    swapButton.disabled = !left || !right || !!pending
    const refresh = button('Refresh', () => request('git-graph'))
    const fetch = button('Fetch', () => request('git-fetch'))
    refresh.disabled = fetch.disabled = !!pending
    const picks = element('div', 'git-actions git-picker')
    picks.append(choose('Left', left, 'Left (base)'), swapButton, choose('Right', right, 'Right (head)'))
    const actions = element('div', 'git-actions')
    if (comparison?.architectureMapAvailable) {
      const show = button('Show on the architecture map', () =>
        request('git-show-architecture', { base: comparison.base, head: comparison.head }))
      show.disabled = !!pending
      actions.append(show)
    }
    actions.append(refresh, fetch)
    bar.append(picks, actions)
    view.append(bar)
  }

  function renderGraph(view) {
    if (!graph) return
    const hint = left && right ? 'Click a branch in the graph to replace ' + (slot === 'left' ? 'Left' : 'Right') + '.'
      : `Click a branch in the graph to set ${slot === 'left' ? 'Left' : 'Right'}.`
    if (!graph.commits.length) {
      view.append(element('p', 'empty', 'This repository has no commits to draw.'))
      return
    }
    const drawn = gitGraph.renderGitGraph({ graph, left, right, element, button, scrollLeft: graphScroll,
      onPick: ref => pick(ref), onScroll: value => { graphScroll = value } })
    view.append(drawn.node)
    const notes = element('p', 'muted git-graph-note')
    const parts = [hint]
    if (graph.truncated) parts.push(`Showing the last ${graph.limit} commits.`)
    if (drawn.layout.hidden.length) parts.push(`${plural(drawn.layout.hidden.length, 'branch', 'branches')} with no commit in this window: pick from the lists.`)
    notes.textContent = parts.join(' ')
    view.append(notes)
  }

  function renderMeaning(view) {
    const { summary: counts } = comparison.diff
    const rows = gitPanes.paneRows({ baseNodes: comparison.baseNodes ?? [], nodes: comparison.model.nodes,
      overlayBoxes: comparison.overlay.boxes, scope })
    const arrows = gitPanes.changedArrows({ flows: comparison.overlay.flows, rows, baseNodes: comparison.baseNodes ?? [],
      nodes: comparison.model.nodes })
    const text = gitPanes.explainComparison({ left: refLabel(left), right: refLabel(right), ahead: comparison.ahead ?? 0,
      behind: comparison.behind ?? 0, rows, arrows: arrows.length, files: counts.counts.files,
      fork: comparison.fork === comparison.base ? undefined : short(comparison.base), scopeTitle: scope ? titleOf(scope) : undefined })
    const meaning = element('p', 'git-meaning', text)
    meaning.setAttribute('role', 'status')
    view.append(meaning)
    return { rows, arrows }
  }

  function renderOutsideMap(view) {
    const { summary: counts } = comparison.diff
    const unmappedCount = counts.unmappedCount ?? counts.unmapped?.length
    if (!unmappedCount) return
    const banner = element('aside', 'git-outside-map')
    banner.setAttribute('aria-label', 'Changes outside the map')
    banner.append(element('strong', '', `${plural(unmappedCount, 'changed file')} ${unmappedCount === 1 ? 'is' : 'are'} outside the map`))
    const groups = element('ul')
    for (const group of counts.unmappedGroups || []) {
      const folder = group.from ? `${group.from} → ${group.to}` : group.path
      groups.append(element('li', '', `${folder} · ${plural(group.files, 'file')}`))
    }
    if (groups.children.length) banner.append(groups)
    view.append(banner)
  }

  function render(container) {
    if (!graph && !pending && !error) {
      pending = 'git-graph'
      send(pending)
    }
    const view = element('section', 'git-view')
    view.setAttribute('aria-label', 'Git branches and comparisons')
    container.append(view)
    if (pending) {
      const label = { 'git-graph': 'Reading Git branches…', 'git-compare': 'Comparing Git branches…',
        'git-fetch': 'Fetching Git branches…', 'git-show-architecture': 'Preparing the architecture comparison…' }[pending]
      const status = element('p', 'notice', label)
      status.setAttribute('role', 'status')
      view.append(status)
    }
    if (error) {
      const notice = element('p', 'notice error', error)
      notice.setAttribute('role', 'alert')
      view.append(notice)
      if (requested && !comparison && !pending) view.append(button('Retry comparison', compare))
    }
    renderPicker(view)
    renderGraph(view)
    if (!comparison) {
      if (graph && !pending && !(left && right)) {
        view.append(element('p', 'empty', 'Pick two branches to compare their architecture side by side.'))
      }
      return
    }
    const { rows, arrows } = renderMeaning(view)
    renderSummary(view)
    renderOutsideMap(view)
    if (comparison.diff.summary.truncated) view.append(element('p', 'notice', `Showing changes for the first ${comparison.files.length} files.`))
    renderPanes(view, rows, arrows)
    renderFiles(view)
  }

  return { render, receive }
}
