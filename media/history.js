/* global acquireVsCodeApi, cytoscape */
'use strict'

const vscode = acquireVsCodeApi()
const app = document.querySelector('#app')
const state = {
  ref: '', sha: null, parent: null, refs: [], commits: [], frame: null, scope: null, selected: null,
  graph: null, nodes: new Map(), children: new Map(), impacts: new Map(), files: new Map(), impactedIds: new Set(),
  mappedFiles: new Set(), changePreviews: new Map()
}
let nextPreviewRequest = 0

function el(tag, className, content) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (content !== undefined) node.textContent = content
  return node
}

function button(label, action, className = 'history-button') {
  const control = el('button', className, label)
  control.type = 'button'
  control.addEventListener('click', action)
  return control
}

function send(type, fields = {}) {
  vscode.postMessage({ type, ...fields })
}

const short = sha => sha ? String(sha).slice(0, 8) : ''
const byLabel = (a, b) => (a.label || a.file).localeCompare(b.label || b.file) || (a.id || '').localeCompare(b.id || '')
const statusText = status => ({
  A: 'Added', D: 'Deleted', M: 'Modified', R: 'Renamed', C: 'Copied', T: 'Type changed',
  added: 'Added', removed: 'Removed', modified: 'Modified'
})[status] || ({ R: 'Renamed', C: 'Copied' })[status?.[0]] || status || ''
const statusClass = status => ({ Added: 'is-added', Deleted: 'is-removed', Removed: 'is-removed' })[statusText(status)] || 'is-modified'

const engineName = app.dataset.engine === 'claude' ? 'Claude' : 'Codex'
const codexOnly = engineName === 'Codex'
app.classList.add('history-app')
const heading = el('h1', '', 'Architecture History')
const branch = el('select')
branch.id = 'history-branch'
branch.disabled = true
const branchLabel = el('label', '', 'Branch')
branchLabel.htmlFor = branch.id
const branchControls = el('div', 'history-controls')
const refresh = button('Refresh', () => send('ready'))
branchControls.append(branchLabel, branch, refresh)
const masthead = el('header', 'history-masthead')
masthead.append(heading, branchControls)

const timeline = el('section', 'history-timeline')
const timelineHeading = el('h2', '', 'Commit ancestry')
timelineHeading.id = 'history-timeline-heading'
timeline.setAttribute('aria-labelledby', timelineHeading.id)
const overview = button('Branch overview', () => chooseCommit(null))
overview.disabled = true
const timelineHeader = el('div', 'history-section-heading')
const timelineActions = el('div', 'history-controls')
const older = button('Load older commits', () => {
  if (older.getAttribute('aria-disabled') === 'true') return
  setOlderLoading(true)
  send('older')
})
older.hidden = true
timelineActions.append(older, overview)
timelineHeader.append(timelineHeading, timelineActions)
const timelineExplanation = 'Newest first. Lines run from each commit to its parents.'
const timelineCaption = el('p', 'history-quiet', timelineExplanation)
const timelineStatus = el('p', 'history-quiet')
timelineStatus.setAttribute('role', 'status')
timelineStatus.hidden = true
const timelineList = el('ol', 'history-commits')
timelineList.setAttribute('aria-label', 'Commits in ancestry order')
const commitRowHeight = 40
timelineList.style.setProperty('--history-row-height', `${commitRowHeight}px`)
const parentControls = el('div', 'history-controls history-parent-controls')
parentControls.hidden = true
const parentSelect = el('select')
parentSelect.id = 'history-parent'
const parentLabel = el('label', '', 'Compare merge against')
parentLabel.htmlFor = parentSelect.id
parentControls.append(parentLabel, parentSelect)
timeline.append(timelineHeader, timelineCaption, timelineStatus, timelineList, parentControls)

const notice = el('p', 'history-notice', 'Loading Git branches…')
notice.setAttribute('role', 'status')
const lenses = el('section', 'history-lenses')
const codexPanel = el('section', 'history-codex')
codexPanel.hidden = true
const codexStatus = el('p', 'history-quiet')
codexStatus.setAttribute('role', 'status')
codexStatus.hidden = true
const handoffControls = el('div', 'history-actions history-handoff')
const draft = button('Draft for coding agent', () => send('draft-in-harness', {
  nodeIds: [state.selected || state.scope].filter(id => state.nodes.has(id))
}))
const importAnswer = button('Load agent answer', () => send('import-harness-answer'))
const continueChat = button('Continue Codex chat', () => send('continue-codex'))
const openInMap = button('Open in map', () => send('open-in-map'))
openInMap.title = 'Open the Architecture tab comparing this commit with the checked-out HEAD commit'
openInMap.hidden = true
handoffControls.append(...(codexOnly ? [continueChat] : []), draft, importAnswer, openInMap)
const mapPanel = el('section', 'history-map')
const inspector = el('section', 'history-inspector')
const inspectorHeading = el('h2', '', 'Inspector')
inspectorHeading.id = 'history-inspector'
inspector.setAttribute('aria-labelledby', inspectorHeading.id)
const inspectorBody = el('div', 'history-inspector-body')
inspector.append(inspectorHeading, handoffControls, codexStatus, codexPanel, inspectorBody)

const mapHeader = el('div', 'history-section-heading')
const rootHeading = 'Packages at this commit'
const scopeHeading = el('h2', '', rootHeading)
scopeHeading.id = 'history-scope'
scopeHeading.tabIndex = -1
mapPanel.setAttribute('aria-labelledby', scopeHeading.id)
const fit = button('Fit graph', () => state.graph?.fit(undefined, 28))
const zoomOut = button('−', () => zoomGraph(1 / 1.25))
const zoomIn = button('+', () => zoomGraph(1.25))
zoomOut.setAttribute('aria-label', 'Zoom graph out')
zoomIn.setAttribute('aria-label', 'Zoom graph in')
const ask = button(`Ask ${engineName}`, () => send('ask-codex'))
const sidebar = button('Codex sidebar', () => send('open-codex-sidebar'))
const mapControls = el('div', 'history-actions')
mapControls.append(zoomOut, zoomIn, fit, ask, ...(codexOnly ? [sidebar] : []))
mapHeader.append(scopeHeading, mapControls)
const packagesNote = el('p', 'history-quiet', 'Built from package manifests and imports at this commit. The Architecture tab shows the running system.')
const breadcrumbs = el('nav', 'history-breadcrumbs')
breadcrumbs.setAttribute('aria-label', 'Architecture scope')
const graphHost = el('div', 'history-graph')
graphHost.setAttribute('aria-hidden', 'true')
const graphEmpty = el('p', 'history-graph-empty')
const graphSurface = el('div', 'history-graph-surface')
graphSurface.append(graphHost, graphEmpty)
const graphNote = el('p', 'history-quiet history-graph-note')
graphNote.hidden = true
mapPanel.append(mapHeader, packagesNote, breadcrumbs, graphSurface, graphNote)
lenses.append(mapPanel, inspector)
lenses.hidden = true
app.append(masthead, timeline, notice, lenses)

branch.addEventListener('change', () => {
  state.ref = branch.value
  state.sha = null
  state.scope = null
  state.selected = null
  loading('branch')
  send('branch', { ref: state.ref })
})

function chooseCommit(sha, parent = null) {
  if (state.sha === sha && state.parent === parent && state.frame && !lenses.hidden) return
  state.sha = sha
  state.parent = parent
  markTimeline()
  loading('frame')
  send('commit', parent ? { sha, parent } : { sha })
}

parentSelect.addEventListener('change', () => chooseCommit(state.sha, parentSelect.value))

function parentName(index) {
  return ['First parent', 'Second parent', 'Third parent'][index] || `Parent ${index + 1}`
}

function markTimeline() {
  overview.setAttribute('aria-pressed', String(state.sha === null))
  const controls = [...timelineList.querySelectorAll('button')]
  const active = controls.find(control => control.dataset.sha === state.sha) || controls[0]
  for (const control of controls) {
    control.setAttribute('aria-pressed', String(control.dataset.sha === state.sha))
    control.tabIndex = control === active ? 0 : -1
  }
  const parents = state.commits.find(commit => commit.sha === state.sha)?.parents ?? []
  parentControls.hidden = parents.length < 2
  if (parentControls.hidden) return
  if (parentSelect.dataset.sha !== state.sha) {
    parentSelect.dataset.sha = state.sha
    parentSelect.replaceChildren(...parents.map((sha, index) => {
      const option = el('option', '', `${parentName(index)} · ${short(sha)}`)
      option.value = sha
      return option
    }))
  }
  parentSelect.value = state.parent || parents[0]
}

function dateLabel(value) {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date)
}

function ancestryRows(commits) {
  const visible = new Set(commits.map(commit => commit.sha))
  // A lane points to its next visible ancestor. Keep its position until that commit's row.
  const lanes = []
  const middle = commitRowHeight / 2
  let laneCount = 1
  const rows = commits.map(commit => {
    const incoming = lanes.indexOf(commit.sha)
    let lane = incoming
    if (lane === -1) {
      lane = lanes.indexOf(null)
      if (lane === -1) lane = lanes.length
    }
    const segments = lanes.flatMap((sha, index) =>
      sha === null || index === lane ? [] : [{ from: index, to: index, top: 0, bottom: commitRowHeight }]
    )
    if (incoming !== -1) segments.push({ from: lane, to: lane, top: 0, bottom: middle })
    lanes[lane] = null
    // Off-screen parents reserve an endpoint for this row only.
    const rowEnds = new Set()
    for (const parent of commit.parents ?? []) {
      const outside = !visible.has(parent)
      let next = lanes.indexOf(parent)
      if (next === -1) {
        next = lanes[lane] === null && !rowEnds.has(lane)
          ? lane
          : lanes.findIndex((sha, index) => sha === null && !rowEnds.has(index))
        if (next === -1) next = lanes.length
        lanes[next] = outside ? null : parent
      }
      rowEnds.add(next)
      segments.push({ from: lane, to: next, top: middle, bottom: commitRowHeight, outside })
    }
    laneCount = Math.max(laneCount, lanes.length)
    while (lanes.at(-1) === null) lanes.pop()
    return { commit, lane, segments }
  })
  return { rows, laneCount }
}

function ancestryTrack(lane, segments, step, merge) {
  const track = el('span', 'history-ancestry-track')
  track.setAttribute('aria-hidden', 'true')
  const laneX = index => 9 + index * step
  for (const { from, to, top, bottom, outside } of segments) {
    const line = el('span', `history-ancestry-line${outside ? ' is-outside' : ''}`)
    const dx = laneX(to) - laneX(from)
    const dy = bottom - top
    line.style.left = `${laneX(from)}px`
    line.style.top = `${top}px`
    line.style.width = `${Math.hypot(dx, dy)}px`
    line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`
    line.style.setProperty('--lane-ink', `var(--history-lane-${to % 4})`)
    track.append(line)
  }
  const dot = el('span', `history-ancestry-dot${merge ? ' is-merge' : ''}`)
  dot.style.left = `${laneX(lane)}px`
  dot.style.setProperty('--lane-ink', `var(--history-lane-${lane % 4})`)
  track.append(dot)
  return track
}

const historyLimit = 500

function setOlderLoading(loading, message = '') {
  older.setAttribute('aria-disabled', String(loading))
  timelineStatus.hidden = !loading && !message
  timelineStatus.textContent = loading ? 'Loading older commits…' : message
}

function renderTimeline(preserveSelection = false) {
  overview.disabled = !state.ref || !state.head
  older.hidden = !state.truncated || state.limit >= historyLimit
  const boundary = state.limit >= historyLimit ? ' Showing the maximum number of commits.' : ''
  timelineCaption.textContent = state.truncated
    ? `${timelineExplanation} Dashed lines continue beyond this view.${boundary}`
    : timelineExplanation
  const scrollTop = preserveSelection ? timelineList.scrollTop : 0
  const focused = document.activeElement?.dataset?.sha
  const refsByHead = new Map()
  for (const ref of state.refs) {
    if (!refsByHead.has(ref.head)) refsByHead.set(ref.head, [])
    refsByHead.get(ref.head).push(ref)
  }
  const { rows, laneCount } = ancestryRows(state.commits)
  const step = Math.min(14, 106 / Math.max(1, laneCount - 1))
  timelineList.style.setProperty('--history-track-width', `${18 + step * (laneCount - 1)}px`)
  const entries = rows.map(({ commit, lane, segments }) => {
    const card = el('li')
    const control = button('', () => chooseCommit(commit.sha, commit.sha === state.sha ? state.parent : null), 'history-commit')
    control.dataset.sha = commit.sha
    const subject = commit.subject || '(no subject)'
    const parents = commit.parents ?? []
    const merge = parents.length > 1
    const refs = refsByHead.get(commit.sha) ?? []
    const refNames = refs.map(ref => ref.current ? `${ref.label} (checked out)` : ref.label)
    const dateText = dateLabel(commit.date)
    const parentText = parents.length ? `${merge ? 'Merge' : 'Commit'} with ${parents.map((sha, index) => `${parentName(index)} ${short(sha)}`).join(', ')}` : 'Root commit'
    const detail = [short(commit.sha), subject, dateText, parentText, ...refNames].filter(Boolean).join(' · ')
    control.title = detail
    control.setAttribute('aria-label', detail)
    const primary = el('span', 'history-commit-primary')
    primary.append(el('span', 'history-commit-subject', subject))
    if (refs.length) primary.append(el('span', 'history-commit-refs', refs.map(ref => ref.label).join(', ')))
    const meta = el('span', 'history-commit-meta')
    meta.append(el('code', '', short(commit.sha)))
    if (merge) meta.append(el('span', '', 'Merge'))
    if (dateText) {
      const date = el('time', '', dateText)
      date.dateTime = commit.date
      meta.append(date)
    }
    control.append(primary, meta)
    card.append(ancestryTrack(lane, segments, step, merge), control)
    return card
  })
  timelineList.replaceChildren(...entries)
  markTimeline()
  timelineList.scrollTop = scrollTop
  if (preserveSelection && focused) {
    const control = entries.find(entry => entry.lastElementChild.dataset.sha === focused)?.lastElementChild
    if (control) {
      timelineList.querySelector('[tabindex="0"]').tabIndex = -1
      control.tabIndex = 0
      control.focus({ preventScroll: true })
    }
  }
}

timelineList.addEventListener('keydown', event => {
  const controls = [...timelineList.querySelectorAll('button')]
  const index = controls.indexOf(event.target)
  const offsets = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: controls.length - 1 }
  const next = offsets[event.key]
  if (index < 0 || next === undefined) return
  event.preventDefault()
  const control = controls[Math.max(0, Math.min(next, controls.length - 1))]
  event.target.tabIndex = -1
  control.tabIndex = 0
  control.focus()
})

function loading(scope) {
  state.changePreviews.clear()
  lenses.hidden = true
  state.agentFocus = null
  ask.disabled = false
  renderCodex()
  notice.classList.remove('is-error')
  notice.textContent = scope === 'branch' ? 'Loading branch history…' : 'Analyzing architecture at the selected revision…'
  if (scope === 'branch') {
    state.sha = null
    state.parent = null
    state.head = null
    state.commits = []
    state.truncated = false
    setOlderLoading(false)
    renderTimeline()
  }
}

function acceptFrame(frame) {
  state.changePreviews.clear()
  state.frame = frame
  state.nodes = new Map(frame.nodes.map(node => [node.id, node]))
  state.mappedFiles = new Set(frame.nodes.map(node => node.file).filter(Boolean))
  state.files = new Map((frame.changes?.files ?? []).map(file => [file.file, file]))
  state.impacts = new Map((frame.review?.components ?? []).map(component => [component.id, component]))
  state.impactedIds = new Set(frame.history?.impactedNodeIds ?? [])
  state.children = new Map()
  for (const node of state.nodes.values()) {
    const parent = parentOf(node)
    if (!state.children.has(parent)) state.children.set(parent, [])
    state.children.get(parent).push(node)
  }
  if (!state.nodes.has(state.scope)) state.scope = null
  if (parentOf(state.nodes.get(state.selected)) !== state.scope || !state.nodes.has(state.selected)) state.selected = null
  const history = frame.history || {}
  const aggregate = history.aggregate ?? state.sha === null
  const revision = history.head || frame.revision
  const base = history.base || frame.changes?.commit
  let comparison = ''
  if (history.comparison === 'unavailable') comparison = 'Comparison unavailable'
  else if (history.comparison === 'default-branch') comparison = 'Default branch tip'
  else if (history.comparison === 'integrated') comparison = 'Branch tip already reachable from the default branch. Select a commit to inspect its changes.'
  else if (base) {
    const parents = state.commits.find(commit => commit.sha === revision)?.parents ?? []
    const index = parents.indexOf(base)
    const comparator = aggregate ? 'branch base' : parentName(index >= 0 ? index : (history.parentIndex ?? 1) - 1).toLowerCase()
    comparison = `vs. ${comparator} ${short(base)}`
  }
  else if (history.comparison === 'root') comparison = 'vs. empty tree'
  const count = state.files.size
  notice.classList.remove('is-error')
  const details = [aggregate ? 'Branch overview' : history.subject || 'Commit', short(revision), comparison]
  if (!['default-branch', 'integrated', 'unavailable'].includes(history.comparison)) {
    details.push(`${count} changed ${count === 1 ? 'file' : 'files'}`)
  }
  notice.textContent = details.filter(Boolean).join(' · ')
  lenses.hidden = false
  openInMap.hidden = state.sha === null
  renderScope()
}

function parentOf(node) {
  return node?.id !== node?.parent && state.nodes.has(node?.parent) ? node.parent : null
}

function directChild(id) {
  let node = state.nodes.get(id)
  const seen = new Set()
  while (node && !seen.has(node.id) && node.id !== state.scope) {
    seen.add(node.id)
    const parent = parentOf(node)
    if (parent === state.scope) return node.id
    node = state.nodes.get(parent)
  }
  return null
}

function statusOf(node) {
  const impact = state.impacts.get(node.id)
  if (impact) return impact.status
  if (node.kind === 'file' && node.file) return state.files.get(node.file)?.status
  const symbol = state.files.get(node.file)?.symbols?.find(entry => entry.id === node.id && entry.side === 'head')
  if (symbol) return symbol.status
  if (state.impactedIds.has(node.id)) return 'modified'
  if (node.kind !== 'component') return undefined
  const pending = [...(state.children.get(node.id) || [])]
  const visited = new Set()
  while (pending.length) {
    const child = pending.pop()
    if (visited.has(child.id)) continue
    visited.add(child.id)
    if (child.file && state.files.has(child.file)) return 'modified'
    pending.push(...(state.children.get(child.id) || []))
  }
  return undefined
}

function scopeTo(id) {
  state.scope = id
  state.selected = null
  renderScope()
  scopeHeading.focus()
}

function showCodexNode(id) {
  state.scope = parentOf(state.nodes.get(id))
  state.selected = id
  renderScope()
  inspectorBody.querySelector('[data-detail-heading]')?.focus()
}

function isCodexNode(id) {
  return state.agentFocus?.nodes?.some(nodeId => nodeId === id || directChild(nodeId) === id)
}

function renderCodex(message) {
  const focus = state.agentFocus
  codexPanel.hidden = !focus
  codexStatus.hidden = !message
  codexStatus.textContent = message || ''
  codexPanel.replaceChildren()
  if (!focus) return
  const origin = state.agentOrigin === 'harness' ? 'Coding agent' : state.agentOrigin === 'session' ? 'Codex chat' : engineName
  const heading = el('h2', '', focus.title ? `${origin} · ${focus.title}` : origin)
  heading.tabIndex = -1
  codexPanel.append(heading)
  if (focus.summary) codexPanel.append(...(globalThis.renderMarkdown ? renderMarkdown(focus.summary, tag => el(tag)) : [el('p', '', focus.summary)]))
  const actions = el('div', 'history-actions')
  for (const id of new Set(focus.nodes ?? [])) {
    const node = state.nodes.get(id)
    if (node) actions.append(button(node.label, () => showCodexNode(id), 'history-link'))
  }
  if (actions.childElementCount) codexPanel.append(actions)
}

function selectNode(id, focus = false) {
  state.selected = id
  state.graph?.nodes().removeClass('is-selected')
  if (id !== null) state.graph?.getElementById(id).addClass('is-selected')
  renderInspector()
  if (focus) inspectorBody.querySelector('[data-detail-heading]')?.focus()
}

function renderScope(preservePreviews) {
  const node = state.nodes.get(state.scope)
  scopeHeading.textContent = node ? `${node.label} · ${node.kind}` : rootHeading
  const path = []
  const seen = new Set()
  let cursor = node
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    path.unshift(cursor)
    cursor = state.nodes.get(parentOf(cursor))
  }
  breadcrumbs.replaceChildren()
  if (path.length) {
    breadcrumbs.append(button('Repository', () => scopeTo(null), 'history-link'))
    for (const step of path) {
      breadcrumbs.append(el('span', 'history-quiet', '/'))
      if (step === node) {
        const current = el('span', '', step.label)
        current.setAttribute('aria-current', 'location')
        breadcrumbs.append(current)
      } else {
        breadcrumbs.append(button(step.label, () => scopeTo(step.id), 'history-link'))
      }
    }
  }
  breadcrumbs.hidden = !path.length
  renderGraph()
  renderInspector(preservePreviews)
}

const documentPath = file => /\.(?:md|mdx|rst|adoc|puml|txt)$/i.test(file) || /(?:^|\/)docs?\//i.test(file)
const testPath = file => /(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__)\//i.test(file) ||
  /(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file)

// A node is drawn only when it has code. Nodes whose files are all documents or tests are evidence, not boxes.
function evidenceOnly(node, seen = new Set()) {
  const files = []
  const pending = [node]
  while (pending.length) {
    const item = pending.pop()
    if (seen.has(item.id)) continue
    seen.add(item.id)
    if (item.file) files.push(item.file)
    pending.push(...(state.children.get(item.id) || []))
  }
  return files.length > 0 && files.every(file => documentPath(file) || testPath(file))
}

function graphElements() {
  const children = state.children.get(state.scope) || []
  const hidden = children.filter(node => evidenceOnly(node))
  const hiddenIds = new Set(hidden.map(node => node.id))
  state.hiddenEvidence = hidden.length
  const nodes = children.filter(node => !hiddenIds.has(node.id)).map(node => {
    const status = statusOf(node)
    const codex = isCodexNode(node.id)
    const label = [node.label, status && `[${statusText(status)}]`, codex && `[${engineName}]`].filter(Boolean).join(' ')
    return { data: { id: node.id, label },
      classes: [status && statusClass(status), codex && 'is-codex', node.id === state.selected && 'is-selected'].filter(Boolean).join(' ') }
  })
  const ids = new Set(nodes.map(node => node.data.id))
  if (state.scope === null) {
    for (const impact of state.impacts.values()) {
      if (impact.status !== 'removed' || ids.has(impact.id)) continue
      nodes.push({ data: { id: impact.id, label: `${impact.label} [Removed]` }, classes: 'is-removed' })
      ids.add(impact.id)
    }
  }
  const pairs = new Map()
  function addEdge(source, target, status) {
    if (!ids.has(source) || !ids.has(target) || source === target) return
    const key = JSON.stringify([source, target])
    pairs.set(key, { data: { source, target }, classes: status ? statusClass(status) : '' })
  }
  for (const edge of state.frame.edges) {
    addEdge(directChild(edge.source), directChild(edge.target))
  }
  if (state.scope === null) {
    for (const edge of state.frame.review?.dependencyChanges ?? []) addEdge(edge.source, edge.target, edge.status)
  }
  return [...nodes, ...pairs.values()]
}

function renderGraph() {
  state.graph?.destroy()
  state.graph = null
  const elements = graphElements()
  const canDraw = elements.length && typeof cytoscape === 'function'
  graphHost.hidden = !canDraw
  fit.disabled = !canDraw
  zoomIn.disabled = !canDraw
  zoomOut.disabled = !canDraw
  graphEmpty.hidden = Boolean(canDraw)
  graphEmpty.textContent = elements.length ? 'Graph unavailable. Browse this scope in the inspector.' : 'No architecture nodes in this scope.'
  graphNote.hidden = !state.hiddenEvidence
  graphNote.textContent = state.hiddenEvidence ? `Documents and tests are not drawn (${state.hiddenEvidence} ${state.hiddenEvidence === 1 ? 'item' : 'items'})` : ''
  if (!canDraw) return
  const style = getComputedStyle(app)
  const color = (name, fallback) => style.getPropertyValue(name).trim() || fallback
  const ink = color('--vscode-editor-foreground', '#24292f')
  const fill = color('--vscode-sideBar-background', '#f5f6f8')
  const border = color('--vscode-descriptionForeground', '#57606a')
  const focus = color('--vscode-focusBorder', '#007acc')
  const added = color('--vscode-gitDecoration-addedResourceForeground', '#14622b')
  const modified = color('--vscode-gitDecoration-modifiedResourceForeground', '#7b500d')
  const removed = color('--vscode-gitDecoration-deletedResourceForeground', '#a12627')
  state.graph = cytoscape({
    container: graphHost,
    elements,
    minZoom: 0.12,
    maxZoom: 3,
    boxSelectionEnabled: false,
    autoungrabify: true,
    userZoomingEnabled: false,
    layout: { name: 'breadthfirst', directed: true, padding: 28, spacingFactor: 1.35, animate: false },
    style: [
      { selector: 'node', style: { label: 'data(label)', color: ink, 'background-color': fill, 'border-color': border,
        'border-width': 1, shape: 'roundrectangle', width: 150, height: 50, 'text-valign': 'center', 'text-wrap': 'wrap',
        'text-max-width': 138, 'font-size': 12 } },
      { selector: 'edge', style: { width: 1.2, 'curve-style': 'taxi', 'taxi-direction': 'downward', 'taxi-radius': 12, 'taxi-turn': '50%', 'line-color': border,
        'target-arrow-color': border, 'target-arrow-shape': 'triangle', opacity: 0.68 } },
      { selector: 'node.is-added', style: { 'border-color': added, 'border-width': 2 } },
      { selector: 'node.is-modified', style: { 'border-color': modified, 'border-width': 2 } },
      { selector: 'node.is-removed', style: { 'border-color': removed, 'border-width': 2, 'border-style': 'dashed' } },
      { selector: 'edge.is-added', style: { 'line-color': added, 'target-arrow-color': added, width: 2.6, opacity: 1 } },
      { selector: 'edge.is-removed', style: { 'line-color': removed, 'target-arrow-color': removed, 'line-style': 'dashed', width: 2.6, opacity: 1 } },
      { selector: 'node.is-codex', style: { 'overlay-color': focus, 'overlay-padding': 7, 'overlay-opacity': 0.13, 'overlay-shape': 'roundrectangle' } },
      { selector: 'node.is-selected', style: { 'underlay-color': focus, 'underlay-padding': 5, 'underlay-opacity': 0.6, 'underlay-shape': 'roundrectangle' } }
    ]
  })
  state.graph.on('tap', 'node', event => selectNode(event.target.id(), true))
}

function zoomGraph(factor) {
  const graph = state.graph
  if (!graph) return
  graph.zoom({
    level: graph.zoom() * factor,
    renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 }
  })
}

new ResizeObserver(() => {
  state.graph?.resize()
  state.graph?.fit(undefined, 28)
}).observe(graphSurface)

function action(label, name, message) {
  const control = button(label, () => send(message.type, message))
  control.setAttribute('aria-label', `${label} for ${name}`)
  return control
}

function fileActions(file, line, changed, side) {
  const actions = el('div', 'history-actions')
  if (changed) actions.append(action('Open diff', file, { type: 'diff', file }))
  if (side) {
    const label = side === 'baseline' ? 'Open comparison source' : 'Open revision source'
    actions.append(action(label, line ? `${file} at line ${line}` : file, { type: 'source', file, line, side }))
  }
  return actions
}

function lineRange(lines, field) {
  const numbers = lines.map(line => line[field]).filter(Number.isInteger)
  if (!numbers.length) return '—'
  const first = numbers[0]
  const last = numbers.at(-1)
  return first === last ? String(first) : `${first}–${last}`
}

function renderChangePreview(panel, change, result) {
  const status = panel.querySelector('[role="status"]')
  const content = panel.querySelector('.history-preview-content')
  content.replaceChildren()
  status.classList.remove('history-preview-visually-hidden')
  if (!result.preview) {
    status.textContent = result.error || 'Loading changed lines…'
    return
  }

  const { message, truncated, hunks } = result.preview
  const visibleHunks = hunks.filter(hunk => hunk.lines.length)
  status.textContent = [
    message || (visibleHunks.length ? '' : 'No changed lines are available for this selection.'),
    truncated ? 'Some lines are omitted. Open the diff to review the full change.' : ''
  ].filter(Boolean).join(' ')
  if (!status.textContent) {
    status.classList.add('history-preview-visually-hidden')
    status.textContent = 'Changed lines loaded.'
  }
  for (const hunk of visibleHunks) {
    const section = el('div', 'history-preview-hunk')
    section.append(el('p', 'history-preview-range', `Before ${lineRange(hunk.lines, 'oldLine')} · After ${lineRange(hunk.lines, 'newLine')}`))
    for (const line of hunk.lines) {
      const row = el('div', `history-preview-line is-${line.kind}`)
      const oldNumber = el('span', 'history-preview-number', line.oldLine ?? '')
      const newNumber = el('span', 'history-preview-number', line.newLine ?? '')
      const marker = el('span', 'history-preview-marker', { before: '−', after: '+', context: ' ' }[line.kind])
      oldNumber.setAttribute('aria-hidden', 'true')
      newNumber.setAttribute('aria-hidden', 'true')
      marker.setAttribute('aria-hidden', 'true')
      const position = [
        line.oldLine == null ? '' : `Before line ${line.oldLine}`,
        line.newLine == null ? '' : `After line ${line.newLine}`
      ].filter(Boolean).join(', ')
      const source = el('code', '', line.text)
      if (line.noNewline) source.append(el('span', 'history-quiet', ' [No newline at end of file]'))
      row.append(el('span', 'history-preview-visually-hidden', position), oldNumber, newNumber, marker, source)
      section.append(row)
    }
    content.append(section)
  }
  if (visibleHunks.some(hunk => hunk.lines.some(line => line.kind !== 'context'))) {
    const actions = el('div', 'history-actions')
    actions.append(button(`Explain these lines with ${engineName}`, () => send('explain-change', change)))
    if (codexOnly) actions.append(button('Continue chat with these lines', () => send('continue-codex', change)))
    content.append(actions)
  }
}

function changePreview(file, symbol) {
  const change = symbol ? { file, symbolId: symbol.id } : { file }
  const key = JSON.stringify([file, symbol?.id])
  const panel = el('details', 'history-preview')
  panel.dataset.changePreview = key
  const label = symbol ? 'Preview symbol changes' : 'Preview file changes'
  const summary = el('summary', '', label)
  summary.setAttribute('aria-label', `${label} for ${symbol?.label || file}`)
  const status = el('p', 'history-quiet')
  status.setAttribute('role', 'status')
  panel.append(summary, status, el('div', 'history-preview-content'))
  panel.addEventListener('toggle', () => {
    if (!panel.open || !panel.isConnected || lenses.hidden) return
    let result = state.changePreviews.get(key)
    if (!result || result.error) {
      result = { requestId: ++nextPreviewRequest }
      state.changePreviews.set(key, result)
      send('preview-change', { ...change, requestId: result.requestId })
    }
    renderChangePreview(panel, change, result)
  })
  panel.addEventListener('change-preview', event => renderChangePreview(panel, change, event.detail))
  return panel
}

function symbolList(entry) {
  const details = el('details', 'history-symbols')
  const symbols = [...entry.symbols].sort(byLabel)
  details.append(el('summary', '', `${symbols.length} changed ${symbols.length === 1 ? 'symbol' : 'symbols'}`))
  const list = el('ul', 'history-items')
  for (const symbol of symbols) {
    const item = el('li')
    const title = el('span', '', symbol.label)
    item.append(title, el('span', `history-status ${statusClass(symbol.status)}`, statusText(symbol.status)))
    const side = ['base', 'baseline'].includes(symbol.side) ? 'baseline' : 'head'
    item.append(fileActions(entry.file, symbol.line, null, side), changePreview(entry.file, symbol))
    list.append(item)
  }
  details.append(list)
  return details
}

function fileList(entries) {
  const list = el('ul', 'history-items')
  for (const entry of [...entries].sort(byLabel)) {
    const item = el('li')
    const title = el('div', 'history-item-title')
    const status = el('span', `history-status ${statusClass(entry.status)}`, statusText(entry.status))
    title.append(el('code', '', entry.file), status)
    const change = state.files.get(entry.file) || entry
    const side = change.status.startsWith('D') ? 'baseline' : 'head'
    const mapped = side === 'baseline'
      ? change.symbols?.some(symbol => ['base', 'baseline'].includes(symbol.side))
      : state.mappedFiles.has(change.file)
    item.append(title, fileActions(entry.file, undefined, entry, mapped ? side : undefined), changePreview(entry.file))
    if (change.symbols?.length) item.append(symbolList(change))
    list.append(item)
  }
  return list
}

function detailHeading(label) {
  const title = el('h3', '', label)
  title.tabIndex = -1
  title.dataset.detailHeading = ''
  return title
}

function selectedDetails(parent, node, impact) {
  const detail = el('section', 'history-detail')
  const title = detailHeading(node?.label || impact?.label || 'Architecture')
  detail.append(title)
  if (node || impact) {
    const status = impact?.status || (node && statusOf(node))
    const meta = el('p', 'history-quiet', [node?.kind, statusText(status)].filter(Boolean).join(' · '))
    if (meta.textContent) detail.append(meta)
  }
  if (node?.description) detail.append(el('p', '', node.description))
  if (node?.file && node.kind !== 'component') {
    const position = node.line ? `${node.file}:${node.line}` : node.file
    detail.append(el('code', 'history-position', position))
    const changed = state.files.get(node.file)
    const symbol = changed?.symbols?.find(symbol => symbol.id === node.id && symbol.side === 'head')
    if (node.kind !== 'file' && changed && !symbol) {
      detail.append(el('p', 'history-quiet', 'The containing file changed. Review the diff to verify symbol changes.'))
    }
    detail.append(fileActions(node.file, node.line, changed, 'head'))
    if (changed) detail.append(changePreview(node.file, symbol))
    if (node.kind === 'file' && changed?.symbols?.length) detail.append(symbolList(changed))
  }
  if ((state.children.get(node?.id) || []).length) {
    detail.append(button('Browse inside', () => scopeTo(node.id)))
  }
  if (impact?.files?.length) detail.append(el('h3', '', 'Changed files'), fileList(impact.files))
  parent.append(detail)
}

function renderInspector(preservePreviews) {
  const openPreviews = preservePreviews && new Set([...inspectorBody.querySelectorAll('[data-change-preview][open]')]
    .map(panel => panel.dataset.changePreview))
  inspectorBody.replaceChildren()
  const selected = state.nodes.get(state.selected)
  const impact = state.impacts.get(state.selected)
  const scope = state.nodes.get(state.scope)
  if (selected || impact) selectedDetails(inspectorBody, selected, impact)
  else if (scope) selectedDetails(inspectorBody, scope, state.impacts.get(scope.id))

  // Same rule as the graph: documents and tests are evidence, not architecture items.
  const children = [...(state.children.get(state.scope) || [])].filter(node => !evidenceOnly(node)).sort(byLabel)
  const list = el('ul', 'history-items')
  for (const node of children) {
    const item = el('li')
    const status = statusOf(node)
    const control = button(node.label, () => selectNode(node.id, true), 'history-link')
    control.setAttribute('aria-pressed', String(node.id === state.selected))
    const meta = el('span', 'history-quiet', node.kind)
    item.append(control, meta)
    if (status) item.append(el('span', `history-status ${statusClass(status)}`, statusText(status)))
    if (isCodexNode(node.id)) item.append(el('span', 'history-quiet', engineName))
    list.append(item)
  }
  if (children.length) inspectorBody.append(el('h3', '', scope ? 'In this scope' : 'Top-level architecture'), list)
  if (state.scope !== null) {
    restoreOpenPreviews(openPreviews)
    return
  }

  const review = state.frame.review
  const affected = [...state.impacts.values()].sort(byLabel)
  inspectorBody.append(el('h3', '', 'Affected components'))
  if (affected.length) {
    const list = el('ul', 'history-items')
    for (const component of affected) {
      const item = el('li')
      const control = button(component.label, () => selectNode(component.id, true), 'history-link')
      control.setAttribute('aria-pressed', String(component.id === state.selected))
      item.append(control, el('span', `history-status ${statusClass(component.status)}`, statusText(component.status)),
        el('span', 'history-quiet', `${component.files.length} ${component.files.length === 1 ? 'file' : 'files'}`))
      list.append(item)
    }
    inspectorBody.append(list)
  } else {
    inspectorBody.append(el('p', 'history-quiet', 'No changed files mapped to architecture components.'))
  }
  inspectorBody.append(el('h3', '', 'Top-level dependency changes'))
  if (!review?.topologyCompared) {
    inspectorBody.append(el('p', 'history-quiet', review?.topologyNotice || 'Dependency comparison unavailable.'))
  } else if (!review.dependencyChanges?.length) {
    inspectorBody.append(el('p', 'history-quiet', 'No changed top-level dependencies.'))
  } else {
    const list = el('ul', 'history-items')
    for (const edge of review.dependencyChanges) {
      const item = el('li')
      item.append(el('span', '', `${edge.sourceLabel} → ${edge.targetLabel}`),
        el('span', `history-status ${statusClass(edge.status)}`, statusText(edge.status)))
      if (edge.confidence === 'inferred') item.append(el('span', 'history-quiet', 'Inferred'))
      if (edge.evidence?.file && state.files.has(edge.evidence.file)) {
        item.append(action('Open diff', edge.evidence.file, { type: 'diff', file: edge.evidence.file }))
      }
      list.append(item)
    }
    inspectorBody.append(list)
  }
  if (review?.unmapped?.length) inspectorBody.append(el('h3', '', 'Unmapped files'), fileList(review.unmapped))
  restoreOpenPreviews(openPreviews)
}

function restoreOpenPreviews(keys) {
  if (!keys?.size) return
  for (const panel of inspectorBody.querySelectorAll('[data-change-preview]')) {
    if (!keys.has(panel.dataset.changePreview)) continue
    const symbols = panel.parentElement.closest('.history-symbols')
    if (symbols) symbols.open = true
    panel.open = true
  }
}

window.addEventListener('message', event => {
  const { type, data, scope, message, focus, source } = event.data || {}
  if (type === 'refs') {
    state.ref = data.defaultRef || ''
    state.refs = data.refs
    branch.replaceChildren(...data.refs.map(entry => {
      const option = el('option', '', entry.current ? `${entry.label} (checked out)` : entry.label)
      option.value = entry.ref
      return option
    }))
    branch.value = state.ref
    branch.disabled = !data.refs.length
    if (!data.refs.length) {
      state.commits = []
      state.head = null
      renderTimeline()
      notice.textContent = 'No Git branch or commit is available.'
    }
  } else if (type === 'commits') {
    if (data.ref !== state.ref) return
    const focusOlder = document.activeElement === older
    state.head = data.head
    state.commits = data.commits
    state.refs = data.refs ?? state.refs
    state.limit = data.limit
    state.truncated = Boolean(data.truncated)
    if (!data.preserveSelection) {
      state.sha = null
      state.parent = null
    }
    setOlderLoading(false)
    renderTimeline(data.preserveSelection)
    if (focusOlder && older.hidden) overview.focus()
  } else if (type === 'older-loading') {
    setOlderLoading(true)
  } else if (type === 'frame') {
    acceptFrame(data)
  } else if (type === 'loading') {
    loading(scope)
  } else if (type === 'change-preview') {
    const { requestId, preview, error } = event.data
    for (const [key, result] of state.changePreviews) {
      if (result.requestId !== requestId) continue
      const next = { requestId, preview, error: error || (!preview && 'Unable to load changed lines.') }
      state.changePreviews.set(key, next)
      for (const panel of inspectorBody.querySelectorAll('[data-change-preview]')) {
        if (panel.open && panel.dataset.changePreview === key) {
          panel.dispatchEvent(new CustomEvent('change-preview', { detail: next }))
        }
      }
      break
    }
  } else if (type === 'agent-loading' && !lenses.hidden) {
    ask.disabled = true
    renderCodex(`${engineName} is reviewing this revision…`)
  } else if (type === 'agent-focus' && !lenses.hidden) {
    ask.disabled = false
    state.agentFocus = focus
    state.agentOrigin = source
    renderCodex()
    renderScope(true)
    if (source !== 'harness') {
      const heading = codexPanel.querySelector('h2')
      heading?.scrollIntoView({ block: 'center' })
      heading?.focus({ preventScroll: true })
    }
  } else if (type === 'agent-focus-clear' && !lenses.hidden && state.agentOrigin === source) {
    state.agentFocus = null
    state.agentOrigin = undefined
    renderCodex()
    renderScope(true)
  } else if (type === 'agent-settled') {
    ask.disabled = false
    if (codexStatus.textContent === `${engineName} is reviewing this revision…`) renderCodex()
  } else if (type === 'error' && scope === 'agent') {
    ask.disabled = false
    renderCodex(message || `Unable to load the ${engineName} explanation.`)
  } else if (type === 'error' && scope === 'older') {
    setOlderLoading(false, message || 'Unable to load older commits.')
  } else if (type === 'error') {
    notice.classList.add('is-error')
    notice.textContent = message || 'Unable to load architecture history.'
  }
})

send('ready')
