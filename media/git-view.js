/* global element, button, createArchitectureView, state */
'use strict'

function createGitView({ send, redraw }) {
  let overview
  let requested
  let comparison
  let map
  let filter = 'All'
  let sort = { column: 0, direction: 1 }
  let picked = []
  let pending
  let error
  let compareView = 'Map'
  let selectedFileGroup
  let boxTitles
  let changes
  let includeCode = false
  let summary

  const short = sha => sha.slice(0, 7)
  const refLabel = ref => overview?.branches.find(row => row.ref === ref)?.label
    || ref?.replace(/^refs\/(?:heads|remotes)\//, '')
  const titleOf = id => boxTitles?.get(id) ?? overview?.boxTitles[id] ?? id
  const plural = (n, singular, plural = singular + 's') => `${n} ${n === 1 ? singular : plural}`

  function request(type, fields) {
    if (pending) return
    pending = type
    error = undefined
    send(type, fields)
    redraw()
  }

  function compare(branch, other, mode = 'three-dot', target) {
    requested = { branch, other, mode, target }
    comparison = map = undefined
    summary = undefined
    includeCode = false
    request('git-compare', requested)
  }

  function back() {
    if (summaryBusy()) send('git-summary-cancel')
    requested = comparison = map = boxTitles = changes = undefined
    summary = undefined
    includeCode = false
    compareView = 'Map'
    error = undefined
    redraw()
  }

  function receive(message) {
    switch (message.type) {
      case 'git-focus-start':
        state.tab = 'git'
        state.query = ''
        requested = { branch: message.branch, other: message.other, mode: message.mode, target: message.target }
        comparison = map = summary = error = undefined
        compareView = 'Map'
        includeCode = false
        pending = 'git-compare'
        redraw()
        return
      case 'git-summary-status':
        if (comparison && comparison.base === message.base && comparison.head === message.head && summaryBusy()) {
          summary = message
          redraw()
        }
        return
      case 'git-overview-result':
        overview = message.data
        picked = picked.map(ref => overview.branches.some(row => row.ref === ref) ? ref : undefined)
        break
      case 'git-compare-result': {
        comparison = message.data
        changes = new Map(comparison.diff.boxes.map(box => [box.id, box]))
        boxTitles = new Map([...comparison.ghostNodes, ...comparison.model.nodes].map(node => [node.id, node.title]))
        selectedFileGroup = undefined
        map = createArchitectureView({
          send: (type, { path, line, side } = {}) => {
            if (type === 'open-code') send(type, { path, line, side, commit: comparison.head })
          },
          redraw, renderBoxDetails, renderFlowDetails
        })
        const overlay = { ...comparison.overlay, ghostNodes: comparison.ghostNodes.filter(node =>
          changes.get(node.id)?.status === 'removed') }
        map.setOverlay(overlay)
        map.setSnapshot({ project: comparison.head, system: comparison.model }, new Map(), new Map())
        pending = undefined
        if (comparison.focusId && map.reveal(comparison.focusId)) redraw()
        else if (!map.openScope(comparison.diff.summary.openAt)) redraw()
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
        if (requested && !comparison) error = 'Comparison cancelled.'
        else if (message.operation === 'git-overview') error = 'Branch refresh cancelled.'
        else if (message.operation === 'git-show-architecture') error = 'Architecture comparison cancelled.'
        break
      default: return
    }
    pending = undefined
    redraw()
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
          const ids = flow ? [flow.from, flow.to] : [ref]
          if (ids.some(id => map.reveal(id))) {
            compareView = 'Map'
            redraw()
          }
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

  function relativeDate(value) {
    const seconds = Math.round((Date.parse(value) - Date.now()) / 1000)
    if (!Number.isFinite(seconds)) return '—'
    const units = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]]
    const [unit, size] = units.find(([, size]) => Math.abs(seconds) >= size) || ['second', 1]
    return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(Math.round(seconds / size), unit)
  }

  function conflictText({ state, files = [] }) {
    return state === 'conflict' ? `conflict · ${plural(files.length, 'file')}` : state
  }

  const columns = [
    ['Branch', row => row.label],
    ['Author(s)', row => row.authors.join(', ')],
    ['Last commit', row => Date.parse(row.lastCommit) || 0],
    ['Ahead/Behind', row => row.aheadBehind.ahead],
    ['Files', row => row.files.length],
    ['Boxes touched', row => row.boxes.length],
    ['Overlap', row => row.overlaps.length],
    ['Conflict', row => conflictText(row.conflict)],
    ['PR', row => row.pr?.number || 0]
  ]

  function pressed(label, active, action) {
    const control = button(label, action)
    control.setAttribute('aria-pressed', String(active))
    return control
  }

  function renderBranches(view) {
    const toolbar = element('div', 'git-toolbar')
    const filters = element('div', 'git-actions')
    filters.setAttribute('role', 'group')
    filters.setAttribute('aria-label', 'Filter branches')
    const area = element('div', 'git-branch-list')
    const compareSelected = button('Compare selected', () => compare(picked[0], picked[1]))
    const canCompare = () => picked[0] && picked[1] && picked[0] !== picked[1]
    const updateCompare = () => { compareSelected.disabled = !!pending || !canCompare() }
    for (const label of ['All', 'Mine', 'Others', 'Stale']) {
      const control = pressed(label, label === filter, event => {
        filter = label
        for (const sibling of filters.children) sibling.setAttribute('aria-pressed', String(sibling === event.currentTarget))
        renderTable()
      })
      if (label === 'Stale') control.title = 'Last commit more than 14 days ago'
      filters.append(control)
    }
    const refresh = button('Refresh', () => request('git-overview'))
    const fetch = button('Fetch', () => request('git-fetch'))
    refresh.disabled = fetch.disabled = !!pending
    const actions = element('div', 'git-actions')
    actions.append(refresh, fetch, compareSelected)
    toolbar.append(filters, actions)
    view.append(toolbar)
    if (overview) view.append(element('p', 'muted git-target', 'Target · ' + refLabel(overview.target.ref)))
    view.append(area)
    renderTable()

    function renderTable(focusColumn) {
      updateCompare()
      if (!overview) return
      const branches = overview.branches.filter(row =>
        filter === 'All' || (filter === 'Stale' && row.stale) || (filter === 'Mine' && row.mine) || (filter === 'Others' && !row.mine))
      if (!branches.length) {
        area.replaceChildren(element('p', 'empty', overview.branches.length
          ? 'No branches match this filter.' : 'No branches to compare with the target.'))
        return
      }
      const [, valueOf] = columns[sort.column]
      branches.sort((a, b) => {
        const first = valueOf(a), second = valueOf(b)
        const order = typeof first === 'number' ? first - second : first.localeCompare(second)
        const tie = sort.column === 3 ? a.aheadBehind.behind - b.aheadBehind.behind : 0
        return (order || tie) * sort.direction || a.label.localeCompare(b.label)
      })
      const table = element('table', 'git-table')
      table.setAttribute('aria-label', 'Git branches')
      const head = element('thead')
      const header = element('tr')
      for (const [index, [label]] of columns.entries()) {
        const cell = element('th')
        cell.scope = 'col'
        const control = button(label, () => {
          sort = { column: index, direction: sort.column === index ? -sort.direction : 1 }
          renderTable(index)
        }, 'git-sort')
        if (sort.column === index) {
          cell.setAttribute('aria-sort', sort.direction === 1 ? 'ascending' : 'descending')
          const mark = element('span', '', sort.direction === 1 ? ' ↑' : ' ↓')
          mark.setAttribute('aria-hidden', 'true')
          control.append(mark)
        }
        const mapView = overview?.boxView === 'map'
        if (label === 'Overlap') control.title = mapView ? 'Heuristic based on shared boxes of the Architecture map' : 'Heuristic based on shared Level 1 boxes (package view)'
        if (label === 'Boxes touched') control.title = mapView
          ? 'Boxes of the Architecture map. Tests and documents are counted in the Files tooltip, not drawn as boxes.'
          : 'Boxes of the package model (package view): no Architecture map was available.'
        cell.append(control)
        header.append(cell)
      }
      head.append(header)
      const body = element('tbody')
      const checks = []
      for (const branch of branches) {
        const row = element('tr')
        row.addEventListener('click', event => {
          if (!pending && !event.target.closest('button, input, label, a')) compare(branch.ref)
        })
        const cell = (value, title) => {
          const field = element('td', '', value)
          if (title) field.title = title
          row.append(field)
          return field
        }
        const name = button(branch.label, () => compare(branch.ref), 'git-branch')
        name.title = branch.ref
        name.disabled = !!pending
        const choices = element('div', 'git-branch-choices')
        for (const [index, label] of ['Base', 'Head'].entries()) {
          const picker = element('label')
          const input = element('input')
          input.type = 'checkbox'
          input.checked = picked[index] === branch.ref
          input.disabled = !!pending
          input.setAttribute('aria-label', `${label} branch, ${branch.label}`)
          input.addEventListener('change', () => {
            picked[index] = input.checked ? branch.ref : undefined
            if (picked[1 - index] === picked[index]) picked[1 - index] = undefined
            for (const check of checks) check.input.checked = picked[check.index] === check.ref
            updateCompare()
          })
          checks.push({ input, index, ref: branch.ref })
          picker.append(input, element('span', '', label))
          choices.append(picker)
        }
        cell().append(name, choices)
        cell(branch.authors.join(', ') || '—')
        cell(relativeDate(branch.lastCommit), branch.lastCommit)
        cell(`+${branch.aheadBehind.ahead} / −${branch.aheadBehind.behind}`)
        const evidence = branch.evidenceFiles
        cell(branch.files.length, evidence ? `${plural(evidence.tests, 'test file')}, ${plural(evidence.docs, 'document')} (not boxes)` : undefined)
        const boxes = cell()
        for (const id of branch.boxes) {
          const chip = element('span', 'git-chip', titleOf(id))
          chip.title = titleOf(id)
          boxes.append(chip)
        }
        if (branch.outsideMap) {
          const chip = element('span', 'git-chip git-outside-map-chip', `outside map (${branch.outsideMap})`)
          chip.title = `${plural(branch.outsideMap, 'changed file')} outside the map`
          if (overview?.boxView === 'map') chip.textContent = `Not on the map (${branch.outsideMap})`
          boxes.append(chip)
        }
        if (!branch.boxes.length && !branch.outsideMap) boxes.textContent = '—'
        const overlap = branch.overlaps.map(({ branch, boxes }) => `${refLabel(branch)} · ${boxes.map(titleOf).join(', ')}`)
        cell(branch.overlaps.length || '—', [overview?.boxView === 'map' ? 'Heuristic based on shared boxes of the Architecture map' : 'Heuristic based on shared Level 1 boxes (package view)', ...overlap].join('\n'))
        cell(conflictText(branch.conflict), branch.conflict.files?.join('\n'))
        if (/^https?:\/\//i.test(branch.pr?.url || '')) {
          const link = element('a', '', '#' + branch.pr.number)
          link.href = branch.pr.url
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          cell().append(link)
        } else cell('—')
        body.append(row)
      }
      table.append(head, body)
      area.replaceChildren(table)
      if (focusColumn !== undefined) header.children[focusColumn].firstElementChild.focus()
    }
  }

  function renderLegend(view) {
    const legend = element('ul', 'git-legend')
    legend.setAttribute('aria-label', 'Map legend')
    for (const [status, symbol, label] of [
      ['added', '+', 'Added box'],
      ['removed', '−', 'Removed box'],
      ['moved', '↦', 'Moved box'],
      ['changed', '▌', 'Changed files'],
      ['affected', '┄', 'Depends on changed code. Breakage is unverified.'],
      ['unanalysed', '▨', 'Changed, not analysed'],
      ['flow-added', '━━▶', 'New flow'],
      ['flow-removed', '┄▶', 'Flow removed'],
      ['flow-relabelled', '━▶', 'Flow relabelled']
    ]) {
      const item = element('li', 'git-legend-item')
      const mark = element('span', 'git-legend-mark chg-' + status, symbol)
      mark.setAttribute('aria-hidden', 'true')
      item.append(mark, element('span', '', label))
      legend.append(item)
    }
    view.append(legend)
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

  function renderFlowDetails(panel, edge) {
    panel.replaceChildren(element('h3', '', edge.detail || edge.label || edge.kind),
      element('p', 'muted', `${titleOf(edge.from)} → ${titleOf(edge.to)}`))
    const evidence = edge.overlayEvidence
    if (evidence) detailList(panel, 'Base evidence', evidence.base.map(site => source(site, 'base')))
    detailList(panel, evidence ? 'Head evidence' : 'Evidence',
      (evidence?.head || edge.evidence || []).map(site => source(site, 'head')))
  }

  function renderRemovedFlows(view) {
    const regrouped = new Set(comparison.ghostNodes.filter(node => !changes.has(node.id)).map(node => node.id))
    const flows = comparison.overlay.flows.filter(flow => flow.status === 'removed' &&
      (regrouped.has(flow.from) || regrouped.has(flow.to)))
    if (!flows.length) return
    const details = element('details', 'git-summary')
    details.append(element('summary', '', `${plural(flows.length, 'removed flow')} from regrouped boxes`))
    for (const flow of flows) {
      const flowDetails = element('section')
      renderFlowDetails(flowDetails, { ...flow, overlayEvidence: flow.evidence })
      details.append(flowDetails)
    }
    view.append(details)
  }

  function renderFiles(view) {
    if (!comparison.files.length) {
      view.append(element('p', 'empty', 'No files changed between these revisions.'))
      return
    }
    const groups = new Map()
    const model = new Map([...comparison.ghostNodes, ...comparison.model.nodes].map(node => [node.id, node]))
    const owners = new Map()
    // List each path once under its deepest structural owner.
    const rank = box => box.level - (model.get(box.id)?.kind === 'file' ? 100 : 0)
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
    const layout = element('div', 'architecture-layout git-files')
    const list = element('div')
    const panel = element('aside', 'inspector architecture-details')
    panel.setAttribute('aria-label', 'Comparison details')
    for (const [id, files] of groups) {
      const section = element('section', 'git-file-group')
      const heading = element('h3')
      if (typeof id === 'string') {
        heading.append(button(titleOf(id), () => {
          selectedFileGroup = id
          renderBoxDetails(panel, model.get(id))
        }, 'git-branch'))
      } else heading.textContent = id === outsideMap ? 'Outside the map' : 'Changed files'
      const rows = element('ul', 'git-file-list')
      rows.append(...files.map(fileRow))
      section.append(heading, rows)
      list.append(section)
    }
    renderBoxDetails(panel, model.get(selectedFileGroup))
    layout.append(list, panel)
    view.append(layout)
  }

  function renderComparison(view) {
    const { branch, other, mode, target: requestedTarget } = requested
    const bar = element('div', 'git-toolbar')
    const backButton = button('Back to branches', back)
    backButton.disabled = !!pending
    bar.append(backButton)
    view.append(bar)
    if (!comparison) {
      if (error) bar.append(button('Retry comparison', () => compare(branch, other, mode, requestedTarget)))
      return
    }

    const { summary } = comparison.diff
    if (comparison.architectureMapAvailable) {
      const show = button('Show on the architecture map', () =>
        request('git-show-architecture', { base: comparison.base, head: comparison.head }))
      show.disabled = !!pending
      bar.append(show)
    }
    const { files, flows, boxes } = summary.counts
    const [target, head] = other ? [refLabel(branch), refLabel(other)] : [refLabel(comparison.target), refLabel(branch)]
    const header = element('h2', 'git-compare-heading', `[${target} ◂ ${head}]`)
    const base = element('p', 'muted git-summary',
      `base: ${comparison.mode === 'two-dot' ? '2-dot' : '3-dot'} ${short(comparison.base)} · ${plural(files, 'file')} · ${plural(flows.added, 'flow')} added · ${plural(boxes.added, 'box', 'boxes')} added`)
    base.title = comparison.base
    view.append(header, base)
    renderSummary(view)
    const unmappedCount = summary.unmappedCount ?? summary.unmapped?.length
    if (unmappedCount) {
      const banner = element('aside', 'git-outside-map')
      banner.setAttribute('aria-label', 'Changes outside the map')
      banner.append(element('strong', '', `${plural(unmappedCount, 'changed file')} ${unmappedCount === 1 ? 'is' : 'are'} outside the map`))
      const groups = element('ul')
      for (const group of summary.unmappedGroups || []) {
        const folder = group.from ? `${group.from} → ${group.to}` : group.path
        groups.append(element('li', '', `${folder} · ${plural(group.files, 'file')}`))
      }
      if (groups.children.length) banner.append(groups)
      view.append(banner)
    }
    const tools = element('div', 'git-actions')
    for (const [label, value] of [['2-dot', 'two-dot'], ['3-dot', 'three-dot']]) {
      const toggle = pressed(label, comparison.mode === value, () => {
        if (comparison.mode !== value) compare(branch, other, value, requestedTarget)
      })
      toggle.disabled = !!other
      if (other) toggle.title = 'Branch-to-branch comparisons use their merge base'
      tools.append(toggle)
    }
    const level = button('Show at Level 0', () => map.openScope(null))
    const fit = button('Fit', () => map.fit())
    level.disabled = fit.disabled = compareView !== 'Map'
    tools.append(level, fit)
    for (const label of ['Map', 'Files']) {
      tools.append(pressed(label, compareView === label, () => {
        if (compareView === label) return
        compareView = label
        redraw()
      }))
    }
    view.append(tools)
    if (summary.truncated) view.append(element('p', 'notice', `Showing changes for the first ${comparison.files.length} files.`))

    if (compareView === 'Map') {
      renderRemovedFlows(view)
      renderLegend(view)
      map.render(view)
    } else renderFiles(view)
  }

  function render(container) {
    if (!overview && !pending && !error) {
      pending = 'git-overview'
      send(pending)
    }
    const view = element('section', 'git-view')
    view.setAttribute('aria-label', 'Git branches and comparisons')
    container.append(view)
    if (pending) {
      const label = { 'git-overview': 'Reading Git branches…', 'git-compare': 'Comparing Git branches…',
        'git-fetch': 'Fetching Git branches…', 'git-show-architecture': 'Preparing the architecture comparison…' }[pending]
      const status = element('p', 'notice', label)
      status.setAttribute('role', 'status')
      view.append(status)
    }
    if (error) {
      const notice = element('p', 'notice error', error)
      notice.setAttribute('role', 'alert')
      view.append(notice)
    }
    if (requested) renderComparison(view)
    else renderBranches(view)
  }

  return { render, receive, key: event => { if (compareView === 'Map') map?.key(event) },
    fit: () => { if (compareView === 'Map') map?.fit() } }
}
