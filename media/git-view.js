/* global element, button, state, gitPanes, gitGraph, gitMaps */
'use strict'

// The Git tab: the branch graph on top, and below it the architecture maps of two picked branches side by side.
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
  let activeRunId
  let lastRunId = 0
  let clock
  let forecastClock
  let ticking = false
  let forecastOn = false
  let forecasts = {}
  let forecastRun
  let activeForecastId
  let shownMethod
  let legendFull = false
  let outsideOpen = false
  let focusStatus
  let focusTimer
  const maps = gitMaps.createGitMaps({ element, button,
    onSelect: id => { selected = selected === id ? undefined : id; redraw() },
    onInside: id => { scope = id; resetFocus(); redraw() } })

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
    requested = { branch: left, other: right, mode: 'tips' }
    comparison = selected = summary = activeRunId = undefined
    resetForecast()
    resetStrip()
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
        comparison = summary = error = selected = activeRunId = undefined
        resetForecast()
        resetStrip()
        scope = null
        includeCode = false
        pending = 'git-compare'
        redraw()
        return
      }
      case 'git-summary-status':
        // Only the run the user is waiting for may answer; a summary posted through MCP shows only while no run is busy.
        if (comparison && comparison.base === message.base && comparison.head === message.head
          && (message.posted ? !summaryBusy() : activeRunId !== undefined && message.runId === activeRunId)) {
          summary = message
          if (!summaryBusy() && !message.posted) activeRunId = undefined
          redraw()
        }
        return
      case 'git-forecast-status':
        // A stored forecast of this comparison is kept for when Forecast is turned on; it never replaces a fresh one.
        if (message.stored) {
          if (comparison && comparison.base === message.base && comparison.head === message.head
            && message.state === 'ready' && !forecasts[message.method]) {
            forecasts[message.method] = message
            if (forecastOn && !shownMethod) shownMethod = message.method
            redraw()
          }
          return
        }
        // Only the run the user is waiting for may answer, exactly like the summary.
        if (forecastOn && comparison && comparison.base === message.base && comparison.head === message.head
          && activeForecastId !== undefined && message.runId === activeForecastId) {
          if (message.state === 'ready') {
            forecasts[message.method] = message
            shownMethod = message.method
            forecastRun = activeForecastId = undefined
          } else if (message.state === 'idle') forecastRun = activeForecastId = undefined
          else forecastRun = message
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
    resetFocus()
    selected = id
    redraw()
    return true
  }

  function summaryBusy() {
    return ['preparing', 'running', 'waiting'].includes(summary?.state)
  }

  function beginSummary() {
    summary = { state: 'preparing' }
    activeRunId = ++lastRunId
    send('git-summarise', { base: comparison.base, head: comparison.head, includeCode, runId: activeRunId })
    redraw()
  }

  function cancelSummary() {
    send('git-summary-cancel')
    summary = undefined
    activeRunId = undefined
    redraw()
  }

  function resetStrip() {
    resetFocus()
    outsideOpen = false
  }

  function resetFocus() {
    clearTimeout(focusTimer)
    focusStatus = focusTimer = undefined
  }

  // The Git tab is no longer on show: nothing stays highlighted for when it comes back.
  function leave() { resetFocus() }

  // A status chip points at its boxes on both maps for a few seconds; the same chip again, or another one, ends or replaces it.
  function focusOn(status) {
    clearTimeout(focusTimer)
    focusTimer = undefined
    focusStatus = focusStatus === status ? undefined : status
    if (focusStatus) {
      focusTimer = setTimeout(() => { focusStatus = focusTimer = undefined; redraw() }, 3000)
    }
    redraw()
    if (focusStatus) maps.reveal()
  }

  function resetForecast() {
    forecastOn = false
    forecasts = {}
    forecastRun = activeForecastId = shownMethod = undefined
  }

  const forecastBusy = () => ['preparing', 'running'].includes(forecastRun?.state)

  function startForecast(method) {
    forecastRun = { state: 'preparing', method }
    activeForecastId = ++lastRunId
    send('git-forecast', { base: comparison.base, head: comparison.head, method, runId: activeForecastId })
    redraw()
  }

  function cancelForecast() {
    send('git-forecast-cancel')
    forecastRun = activeForecastId = undefined
    redraw()
  }

  function toggleForecast() {
    if (!comparison || pending) return
    forecastOn = !forecastOn
    selected = undefined
    resetFocus()
    // The forecast map is the base map: a box only the right branch has is not on it.
    if (forecastOn && scope && !(comparison.baseNodes ?? []).some(node => node.id === scope)) scope = null
    if (!forecastOn) {
      if (forecastBusy()) send('git-forecast-cancel')
      forecastRun = activeForecastId = undefined
      redraw()
    } else if (forecasts.llm || forecasts.baseline) {
      shownMethod = shownMethod ?? (forecasts.llm ? 'llm' : 'baseline')
      redraw()
    } else startForecast('baseline')
  }

  const elapsed = startedAt => {
    const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }

  // One timer chain keeps the visible clock current while a summary runs.
  function tick() {
    ticking = false
    const live = [[clock, summaryBusy()], [forecastClock, forecastBusy()]].filter(([item, busy]) => item && busy).map(([item]) => item)
    for (const item of live) item.node.textContent = ' ' + elapsed(item.startedAt)
    if (!live.length) return
    ticking = true
    setTimeout(tick, 1000)
  }

  // The summary's progress, or why it cannot run: one muted line under the toolbar.
  function renderSummaryNotice(view) {
    const { cli } = comparison.summaryOptions ?? {}
    const status = {
      preparing: 'Preparing branch summary…', running: `Running ${summary?.agent ?? 'Claude CLI'}…`,
      error: summary?.message, ready: summary?.sentences?.length ? undefined : 'No summary sentences cited changes in this comparison.'
    }[summary?.state]
    const description = !cli ? 'Install or sign in to the Claude or Codex CLI to summarise.' : status
    if (!description) return
    const notice = element('p', 'muted git-status-line git-summary', description)
    notice.setAttribute('role', summary?.state === 'error' ? 'alert' : 'status')
    if (summary?.state === 'running' && Number.isFinite(summary.startedAt)) {
      clock = { node: element('span', 'git-summary-elapsed', ' ' + elapsed(summary.startedAt)), startedAt: summary.startedAt }
      notice.append(clock.node)
      if (!ticking) {
        ticking = true
        setTimeout(tick, 1000)
      }
    }
    view.append(notice)
  }

  function renderSummarySentences(view) {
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

  const METHOD_NAMES = { baseline: 'rules baseline', llm: 'AI forecast' }

  const evidenceLink = site => button(`${site.file}:${site.line}`,
    () => send('git-open-file', { path: site.file, line: site.line, commit: comparison.head }), 'source')

  // The forecast's own buttons sit in the toolbar, right after the Forecast switch.
  function forecastActions() {
    const { cli } = comparison?.summaryOptions ?? {}
    const actions = []
    const llm = button('Forecast with AI', () => startForecast('llm'), 'button git-forecast-ai')
    llm.title = 'Your AI CLI (Claude Code today) reads the branch\'s docs, specs and tests in the background and predicts the boxes and arrows the planned work will add'
    llm.disabled = forecastBusy() || !cli
    actions.push(llm)
    if (forecastBusy()) actions.push(button('Cancel forecast', cancelForecast))
    for (const method of ['baseline', 'llm']) {
      // A stored Claude CLI forecast can show without a baseline yet; showing the baseline then runs it.
      if (shownMethod && shownMethod !== method && (forecasts[method] || (method === 'baseline' && !forecastBusy()))) {
        actions.push(button('Show ' + METHOD_NAMES[method], () => {
          selected = undefined
          if (forecasts[method]) { shownMethod = method; redraw() } else startForecast(method)
        }))
      }
    }
    return actions
  }

  // Forecast is new to most readers: say what it is for, every time it is on.
  function forecastGuide() {
    const guide = element('details', 'git-forecast-guide')
    guide.open = !forecasts.baseline && !forecasts.llm
    guide.append(element('summary', '', 'What is Forecast?'))
    for (const line of [
      'Forecast predicts how the architecture of the right branch will look once its planned work is built, before the code exists.',
      'It reads what the branch already says about the plan: new docs, specs, issues and tests. Predicted boxes and arrows have a dashed border; nothing is changed in your code.',
      'Rules baseline: free and instant, from keywords. Forecast with AI: your AI CLI reads the same facts and writes a better guess, every item with its evidence.',
      'Use it to review a plan or a pull request early: does the planned change land in the right box, and does it add an arrow you did not expect?'
    ]) guide.append(element('p', 'muted', line))
    guide.append(button('Show me how, step by step', () => startForecastTour(), 'button git-tour-start'))
    return guide
  }

  // A short guided tour of Forecast: one floating card, one highlighted part of the tab per step.
  const FORECAST_TOUR = [
    ['.git-select', 'Pick the two sides. Left is what exists today (usually main); right is the branch whose plan you want to see.'],
    ['.git-forecast-switch', 'Forecast is on: the right map now shows the right branch as it will look once its planned work is built, not as its code is today.'],
    ['.git-forecast-ai', 'The rules baseline runs first: free and instant. "Forecast with AI" asks your AI CLI for a better guess; each predicted box or arrow cites a doc, issue or test.'],
    ['.git-map-panes', 'Dashed boxes and arrows on the right are predictions. Click one to see why it was predicted and its evidence. Use Inside › to check a box one level deeper.'],
    ['.git-forecast-status', 'This line counts what was predicted and what the checker dropped. Zero means the plan does not change the architecture at this level.'],
    ['.git-files', 'Changed files, grouped under the box that owns them: what the branch already touched, next to what it plans.']
  ]
  let tourStep
  let tourCard

  function startForecastTour() {
    tourStep = 0
    showTourStep()
  }

  function endForecastTour() {
    tourStep = undefined
    tourCard?.remove()
    tourCard = undefined
    for (const old of document.querySelectorAll('.git-tour-target')) old.classList.remove('git-tour-target')
  }

  function showTourStep() {
    if (tourStep === undefined) return
    for (const old of document.querySelectorAll('.git-tour-target')) old.classList.remove('git-tour-target')
    const [selector, text] = FORECAST_TOUR[tourStep]
    const target = document.querySelector('.git-view ' + selector)
    if (target) {
      target.classList.add('git-tour-target')
      target.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    }
    tourCard?.remove()
    tourCard = element('div', 'git-tour')
    tourCard.setAttribute('role', 'dialog')
    tourCard.setAttribute('aria-label', 'Forecast tour')
    tourCard.append(element('p', 'git-tour-count', `Forecast tour · ${tourStep + 1} of ${FORECAST_TOUR.length}`),
      element('p', 'git-tour-text', target ? text : text + ' (Not on screen yet: turn Forecast on or pick both branches first.)'))
    const row = element('div', 'git-tour-actions')
    const back = button('Back', () => { tourStep--; showTourStep() })
    back.disabled = tourStep === 0
    const last = tourStep === FORECAST_TOUR.length - 1
    row.append(back, button(last ? 'Done' : 'Next', () => { if (last) endForecastTour(); else { tourStep++; showTourStep() } }, 'button git-tour-next'),
      button('Close', endForecastTour))
    tourCard.append(row)
    document.body.append(tourCard)
  }

  function renderForecastNotice(view) {
    if (forecastOn) view.append(forecastGuide())
    // A redraw replaces the parts the tour points at: point again once this render is in place.
    if (tourStep !== undefined) queueMicrotask(showTourStep)
    const shown = forecasts[shownMethod]
    const text = {
      preparing: 'Preparing forecast…', running: `Running ${forecastRun?.agent ?? 'Claude CLI'}…`, error: forecastRun?.message
    }[forecastRun?.state] ?? (shown ? `Showing the ${METHOD_NAMES[shown.method]}: ${plural(shown.forecast.boxes.length, 'box', 'boxes')}, `
      + `${plural(shown.forecast.arrows.length, 'arrow')}${shown.dropped?.length ? `; ${shown.dropped.length} dropped by the checker` : ''}.`
      + `${shown.reason ? ' ' + shown.reason[0].toUpperCase() + shown.reason.slice(1) + '.' : ''}`
      + `${shown.stored ? ' Saved from an earlier run.' : ''}` : undefined)
    if (!text) return
    const notice = element('p', 'muted git-status-line git-forecast-status', text)
    notice.setAttribute('role', forecastRun?.state === 'error' ? 'alert' : 'status')
    if (forecastRun?.state === 'running' && Number.isFinite(forecastRun.startedAt)) {
      forecastClock = { node: element('span', 'git-summary-elapsed', ' ' + elapsed(forecastRun.startedAt)), startedAt: forecastRun.startedAt }
      notice.append(forecastClock.node)
      if (!ticking) {
        ticking = true
        setTimeout(tick, 1000)
      }
    }
    view.append(notice)
  }

  function renderForecastDetails(panel, id) {
    const forecast = forecasts[shownMethod]?.forecast
    const item = forecast?.boxes.find(box => (box.id ?? 'forecast:' + box.newName) === id)
    panel.replaceChildren(element('h3', '', item?.newName ?? titleOf(id)))
    if (!item) {
      panel.append(element('p', 'muted', 'The forecast says nothing about this box.'))
      return
    }
    panel.append(element('small', 'muted', 'forecast, not fact'), element('p', '', `Forecast: ${item.status}. ${item.reason ?? ''}`.trim()))
    detailList(panel, 'Evidence', (item.evidence ?? []).map(evidenceLink))
  }

  function renderForecastArrows(view) {
    const arrows = forecasts[shownMethod]?.forecast.arrows ?? []
    if (!arrows.length) return
    const details = element('details', 'git-arrow-list git-forecast-arrows')
    details.append(element('summary', '', `Forecast arrows (${arrows.length})`))
    const list = element('ul')
    for (const arrow of arrows) {
      const item = element('li', 'git-arrow chg-flow-' + arrow.status)
      item.append(element('span', '', `${titleOf(arrow.from)} → ${titleOf(arrow.to)}${arrow.kind ? ' · ' + arrow.kind : ''} · ${arrow.status} (forecast) `),
        ...(arrow.evidence ?? []).map(evidenceLink))
      list.append(item)
    }
    details.append(list)
    view.append(details)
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

  function renderBreadcrumb(view) {
    const trail = []
    for (let at = scope; at; at = parents.get(at)) trail.unshift(at)
    const bar = element('nav', 'git-breadcrumb')
    bar.setAttribute('aria-label', 'Architecture level')
    bar.append(trail.length ? button('Top level', () => { scope = null; resetFocus(); redraw() }) : element('span', '', 'Top level'))
    trail.forEach((id, index) => {
      bar.append(element('span', 'muted', '›'))
      bar.append(index === trail.length - 1 ? element('span', '', titleOf(id)) : button(titleOf(id), () => { scope = id; resetFocus(); redraw() }))
    })
    view.append(bar)
  }

  const LEGEND = [['added', 'Added'], ['removed', 'Removed'], ['changed', 'Changed'], ['moved', 'Moved'],
    ['affected', 'Depends on changed code'], ['unanalysed', 'Changed, not analysed']]

  // Only the statuses on show, as chips; the Legend toggle brings the full list back.
  function renderLegend(view, shownRows) {
    const present = new Set(shownRows.map(row => row.status))
    const row = element('div', 'git-legend-row')
    const legend = element('ul', 'git-legend')
    legend.setAttribute('aria-label', 'Colour legend')
    for (const [status, label] of [...LEGEND.filter(([status]) => legendFull || present.has(status)),
      ...(forecastOn ? [['forecast', 'Forecast (dashed)']] : [])]) {
      const item = element('li', 'git-legend-item')
      const mark = element('span', 'git-legend-mark chg-' + status)
      mark.setAttribute('aria-hidden', 'true')
      item.append(mark, element('span', '', label))
      legend.append(item)
    }
    const toggle = button('Legend', () => { legendFull = !legendFull; redraw() }, 'button git-legend-toggle')
    toggle.setAttribute('aria-pressed', String(legendFull))
    toggle.title = 'Show every colour in the legend'
    row.append(legend, toggle)
    view.append(row)
  }

  const ARROW_WORDS = { added: 'added', removed: 'removed', relabelled: 'changed' }

  // Text for the arrows that changed, for anyone who reads the map as a list.
  function renderArrowList(view, arrows) {
    const changed = arrows.filter(arrow => arrow.changed)
    if (!changed.length) return
    const details = element('details', 'git-arrow-list')
    details.append(element('summary', '', `Arrows that changed (${changed.length})`))
    const list = element('ul')
    for (const arrow of changed) {
      const status = !arrow.onBase ? 'added' : !arrow.onHead ? 'removed' : 'relabelled'
      const item = element('li', 'git-arrow chg-flow-' + status,
        `${arrow.fromTitle} → ${arrow.toTitle}${arrow.kind ? ' · ' + arrow.kind : ''} · ${ARROW_WORDS[status]}`)
      if (arrow.label) item.title = arrow.label
      list.append(item)
    }
    details.append(list)
    view.append(details)
  }

  // Both maps share one layout (see media/git-maps.js); this hands them the two sides and the picked box.
  function renderMaps(view, rows, arrows) {
    renderBreadcrumb(view)
    renderLegend(view, rows)
    // On the page first: a map resized while detached measures 0 x 0 and clears its canvas.
    view.append(maps.node)
    maps.update({ rows, arrows, selected, focus: focusStatus ? rows.filter(row => row.status === focusStatus).map(row => row.id) : [],
      sides: [{ side: 'Left', ref: refLabel(left), commit: short(comparison.base) },
        { side: forecastOn ? 'Forecast ·' : 'Right', ref: refLabel(right), commit: short(comparison.head) }] })
    renderArrowList(view, arrows)
    if (forecastOn) renderForecastArrows(view)
    if (selected) {
      const panel = element('aside', 'inspector architecture-details git-box-details')
      panel.setAttribute('aria-label', 'Comparison details')
      if (forecastOn) renderForecastDetails(panel, selected)
      else renderBoxDetails(panel, nodes.get(selected))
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
    swapButton.disabled = !left || !right || !!pending || forecastOn
    const picks = element('div', 'git-actions git-picker')
    picks.append(choose('Left', left, 'Left (base)'), swapButton, choose('Right', right, 'Right (head)'))
    bar.append(picks)
    view.append(bar)
  }

  // Every action in one row. The first of "Show on the architecture map" and "Summarise this branch" is the primary one.
  function renderToolbar(view) {
    const bar = element('div', 'git-actions git-toolbar-actions')
    const lead = []
    if (comparison?.architectureMapAvailable) {
      const show = button('Show on the architecture map', () =>
        request('git-show-architecture', { base: comparison.base, head: comparison.head }))
      show.disabled = !!pending
      bar.append(show)
      lead.push(show)
    }
    if (right) {
      const forecastSwitch = button('Forecast', toggleForecast, 'button git-forecast-switch')
      forecastSwitch.setAttribute('role', 'switch')
      forecastSwitch.setAttribute('aria-checked', String(forecastOn))
      forecastSwitch.title = 'Show a forecast of the right branch from its docs and tests'
      forecastSwitch.disabled = !comparison || !!pending
      bar.append(forecastSwitch)
      if (comparison && forecastOn) bar.append(...forecastActions())
    }
    if (comparison) {
      const { cli } = comparison.summaryOptions ?? {}
      const summarise = button('Summarise this branch', beginSummary)
      summarise.disabled = summaryBusy() || !cli
      bar.append(summarise)
      lead.push(summarise)
      const label = element('label', 'git-toggle muted')
      label.title = 'Send short code excerpts of the changed files to the summary as well'
      const checkbox = element('input')
      checkbox.type = 'checkbox'
      checkbox.checked = includeCode
      checkbox.disabled = summaryBusy() || !cli
      checkbox.addEventListener('change', () => { includeCode = checkbox.checked })
      label.append(checkbox, element('span', '', 'include code excerpts'))
      bar.append(label)
      if (summaryBusy()) bar.append(button('Cancel summary', cancelSummary))
    }
    const refresh = button('Refresh', () => request('git-graph'))
    const fetch = button('Fetch', () => request('git-fetch'))
    refresh.disabled = fetch.disabled = !!pending
    bar.append(refresh, fetch)
    if (lead[0]) lead[0].className = 'button primary'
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
    drawn.node.title = hint
    drawn.node.setAttribute('aria-description', hint)
    view.append(drawn.node)
    const notes = element('p', 'muted git-graph-note')
    const parts = [hint]
    if (graph.truncated) parts.push(`Showing the last ${graph.limit} commits.`)
    if (drawn.layout.hidden.length) parts.push(`${plural(drawn.layout.hidden.length, 'branch', 'branches')} with no commit in this window: pick from the lists.`)
    notes.textContent = parts.join(' ')
    view.append(notes)
  }

  // The comparison itself at this level: one row per box with its status, and the arrows between them.
  function comparisonRows() {
    return gitPanes.paneRows({ baseNodes: comparison.baseNodes ?? [], nodes: comparison.model.nodes,
      overlayBoxes: comparison.overlay.boxes, scope })
  }

  function comparisonView() {
    const rows = comparisonRows()
    const arrows = gitPanes.mapEdges({ edges: comparison.model.edges, flows: comparison.overlay.flows, rows,
      baseNodes: comparison.baseNodes ?? [], nodes: comparison.model.nodes })
    return { rows, arrows }
  }

  const STRIP = [['added', n => `+${n} added`, 'added'], ['changed', n => `~${n} changed`, 'changed'],
    ['removed', n => `−${n} removed`, 'removed'], ['moved', n => `↔${n} moved`, 'moved'],
    ['affected', n => `${n} depend on changed code`, 'depending on changed code'],
    ['unanalysed', n => `${n} changed, not analysed`, 'changed but not analysed']]

  // The answer first: coloured counts of what changed at this level. A chip points at its boxes; the amber one opens the folders.
  function renderStrip(view, { rows, arrows }) {
    const { summary: counts } = comparison.diff
    const outside = counts.unmappedCount ?? counts.unmapped?.length ?? 0
    const strip = element('div', 'git-summary-strip')
    strip.setAttribute('role', 'group')
    strip.setAttribute('aria-label', 'Change summary')
    for (const [status, text, words] of STRIP) {
      const n = rows.filter(row => row.status === status).length
      if (!n) continue
      const chip = button(text(n), () => focusOn(status), `button git-count git-count-${status}`)
      chip.setAttribute('aria-pressed', String(focusStatus === status))
      chip.title = `Highlight the boxes ${words} on both maps`
      strip.append(chip)
    }
    if (outside) {
      const chip = button(`${plural(outside, 'file')} outside the map`, () => { outsideOpen = !outsideOpen; redraw() },
        'button git-count git-count-outside')
      chip.setAttribute('aria-expanded', String(outsideOpen))
      chip.title = 'Changed files that no box of the map owns'
      strip.append(chip)
    }
    if (strip.children.length) view.append(strip)
    else {
      const changedArrows = arrows.filter(arrow => arrow.changed).length
      const where = scope ? ` inside ${titleOf(scope)}` : ''
      view.append(element('p', 'muted git-no-change', changedArrows
        ? `No box changed${where}; ${plural(changedArrows, 'arrow')} changed.`
        : `No architecture change${where} between ${refLabel(left)} and ${refLabel(right)}.`))
    }
    if (!outside || !outsideOpen) return
    const list = element('div', 'git-outside-list')
    list.setAttribute('role', 'region')
    list.setAttribute('aria-label', 'Changes outside the map')
    const groups = element('ul')
    for (const group of counts.unmappedGroups || []) {
      const folder = group.from ? `${group.from} → ${group.to}` : group.path
      groups.append(element('li', '', `${folder} · ${plural(group.files, 'file')}`))
    }
    if (!groups.children.length) for (const file of counts.unmapped ?? []) groups.append(element('li', '', file.path))
    list.append(groups)
    view.append(list)
  }

  function shownView(cmp) {
    return forecastOn ? gitPanes.forecastRows({ baseNodes: comparison.baseNodes ?? [], baseEdges: comparison.baseEdges ?? [],
      forecast: forecasts[shownMethod]?.forecast, scope }) : cmp
  }

  function renderMeaning(view, cmp, shown) {
    const { summary: counts } = comparison.diff
    if (forecastOn) {
      const meaning = element('p', 'git-meaning', `Forecast from docs and tests of ${refLabel(right)}; no code read.`)
      meaning.setAttribute('role', 'status')
      view.append(meaning)
      return
    }
    const { rows, arrows } = cmp
    const text = gitPanes.explainComparison({ left: refLabel(left), right: refLabel(right), ahead: comparison.ahead ?? 0,
      behind: comparison.behind ?? 0, rows, arrows: arrows.filter(arrow => arrow.changed).length, files: counts.counts.files,
      scopeTitle: scope ? titleOf(scope) : undefined })
    const meaning = element('p', 'git-meaning', text)
    meaning.setAttribute('role', 'status')
    view.append(meaning)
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
    clock = forecastClock = undefined
    const cmp = comparison ? comparisonView() : undefined
    // The strip, the maps and the legend all read the rows on show: the forecast's when Forecast is on.
    const shown = comparison ? shownView(cmp) : undefined
    if (comparison) renderStrip(view, shown)
    if (comparison) renderMeaning(view, cmp, shown)
    renderToolbar(view)
    if (!comparison) {
      if (graph && !pending && !(left && right)) {
        view.append(element('p', 'empty', 'Pick two branches to compare their architecture side by side.'))
      }
      return
    }
    if (forecastOn) renderForecastNotice(view)
    renderSummaryNotice(view)
    renderSummarySentences(view)
    if (comparison.diff.summary.truncated) view.append(element('p', 'notice', `Showing changes for the first ${comparison.files.length} files.`))
    renderMaps(view, shown.rows, shown.arrows)
    renderFiles(view)
  }

  return { render, receive, leave }
}
