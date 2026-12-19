/* global acquireVsCodeApi, cytoscape, createArchitectureView, createGitView, createUnifiedView, renderMarkdown */
'use strict'

const vscode = acquireVsCodeApi()
const app = document.querySelector('#app')
const remembered = vscode.getState() || {}
const startView = app?.dataset.startView
const tabs = [['overview', 'Project'], ['architecture', 'Architecture'], ['git', 'Git']]
const availableViews = new Set(tabs.map(([id]) => id))
if (['assessment', 'review'].includes(startView)) availableViews.add(startView)
const state = {
  tab: [remembered.tab, startView].find(tab => availableViews.has(tab)) || 'architecture',
  scope: remembered.scope || null,
  selected: remembered.selected || null,
  selectedIds: new Set(remembered.selectedIds || [remembered.selected].filter(Boolean)),
  multiple: false,
  lastTurnVisible: remembered.lastTurnVisible || false,
  turnNodes: new Map(),
  inspectedRemoval: null,
  query: '',
  graph: null,
  graphObserver: null,
  snapshot: null,
  nodes: new Map(),
  children: new Map(),
  edgeIndex: new Map(),
  error: null,
  notice: null,
  refreshing: true,
  buildingSystem: false,
  graphFrame: null,
  fitGraph: null,
  projectTree: null,
  projectTreeRequested: null,
  treeOpen: new Map(),
}

function element(tag, className, label) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (label !== undefined) node.textContent = String(label)
  return node
}

// AI answers use a small safe Markdown subset (media/markdown.js); plain text if that script is absent.
function appendMarkdown(parent, text) {
  if (typeof renderMarkdown === 'function') parent.append(...renderMarkdown(String(text), element))
  else parent.append(element('p', '', String(text)))
}

function button(label, action, className = 'button') {
  const control = element('button', className, label)
  control.type = 'button'
  control.addEventListener('click', action)
  return control
}

function headerIcon(glyph, label, action) {
  const control = button(glyph, action, 'button actions-icon')
  control.setAttribute('aria-label', label)
  control.title = label
  return control
}

function moreMenu(items) {
  const wrap = element('div', 'actions-more')
  const toggle = headerIcon('⋯', 'More actions', () => setOpen(menu.hidden))
  toggle.setAttribute('aria-haspopup', 'menu')
  toggle.setAttribute('aria-expanded', 'false')
  const menu = element('div', 'actions-menu')
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'More actions')
  menu.hidden = true
  const entries = items.map(({ label, action, disabledReason }) => {
    const entry = button(label, () => {
      setOpen(false)
      action()
    }, 'button actions-menu-item')
    entry.setAttribute('role', 'menuitem')
    entry.tabIndex = -1
    entry.disabled = !!disabledReason
    if (disabledReason) entry.title = disabledReason
    return entry
  })
  menu.append(...entries)
  const enabled = entries.filter(entry => !entry.disabled)
  function setOpen(open, target = open ? enabled[0] : toggle) {
    menu.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    target?.focus()
  }
  toggle.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    setOpen(true, event.key === 'ArrowUp' ? enabled.at(-1) : enabled[0])
  })
  wrap.addEventListener('focusout', event => {
    if (!menu.hidden && !wrap.contains(event.relatedTarget)) setOpen(false, null)
  })
  menu.addEventListener('keydown', event => {
    const at = enabled.indexOf(document.activeElement)
    if (event.key === 'Escape') {
      event.preventDefault?.()
      event.stopPropagation()
      setOpen(false)
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault?.()
      const step = event.key === 'ArrowDown' ? 1 : -1
      enabled[(at + step + enabled.length) % enabled.length]?.focus()
    } else if (event.key === 'Home') enabled[0]?.focus()
    else if (event.key === 'End') enabled.at(-1)?.focus()
  })
  wrap.append(toggle, menu)
  return wrap
}

function send(type, data = {}) {
  vscode.postMessage({ type, ...data })
}

const architecture = createArchitectureView({
  send, redraw: render, rememberTurn: value => { state.lastTurnVisible = value }
})
const gitView = createGitView({ send, redraw: () => { if (state.tab === 'git') render() } })
let pendingUnifiedFocus
let showLegacyArchitecture = false
let unifiedImport = false
let unifiedTourSeen = remembered.unifiedTourSeen === true
let unifiedHealthOn = remembered.unifiedHealthOn !== false
let unifiedLegendOpen = typeof remembered.unifiedLegendOpen === 'boolean' ? remembered.unifiedLegendOpen : undefined
const unifiedView = typeof createUnifiedView === 'function' ? createUnifiedView({
  send, redraw: () => { if (state.tab === 'architecture' || state.tab === 'overview') render() }, tourSeen: unifiedTourSeen ? true : null,
  rememberTour: () => {
    unifiedTourSeen = true
    persist()
    send('unified-tour-seen')
  },
  legendOpen: unifiedLegendOpen,
  rememberLegend: open => { unifiedLegendOpen = open; persist() },
  healthOn: unifiedHealthOn,
  rememberHealth: on => { unifiedHealthOn = on; persist() },
  onSelection: ids => { if (!ids.length || !unifiedView.isComparing()) publishUnifiedSelection(ids) }
}) : undefined

function persist() {
  vscode.setState({ tab: state.tab, scope: state.scope, selected: state.selected,
    selectedIds: [...state.selectedIds], lastTurnVisible: state.lastTurnVisible, unifiedTourSeen, unifiedLegendOpen, unifiedHealthOn })
}

function revealUnifiedFocus(focus) {
  if (!unifiedView?.hasModel()) return false
  const previousTab = state.tab
  const previousQuery = state.query
  const previousArchitecture = showLegacyArchitecture
  state.tab = 'architecture'
  state.query = ''
  showLegacyArchitecture = false
  if (unifiedView.receive({ type: 'agent-focus', focus })) {
    persist()
    return true
  }
  state.tab = previousTab
  state.query = previousQuery
  showLegacyArchitecture = previousArchitecture
  return false
}

function updateSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges)) return
  const priorProject = state.snapshot?.project
  const hadIntent = Boolean(state.snapshot?.intent)
  if (priorProject && priorProject !== snapshot.project) {
    state.scope = null
    state.selected = null
    state.selectedIds.clear()
    state.query = ''
  }
  state.snapshot = snapshot
  state.nodes = new Map(snapshot.nodes.map(node => [node.id, node]))
  state.turnNodes = new Map((snapshot.lastTurn?.nodes || []).map(entry => [entry.node.id, entry]))
  if (state.turnNodes.get(state.inspectedRemoval)?.change !== 'removed') state.inspectedRemoval = null
  state.children = new Map()
  state.edgeIndex = new Map()
  for (const node of state.nodes.values()) {
    const parent = parentOf(node)
    if (!state.children.has(parent)) state.children.set(parent, [])
    state.children.get(parent).push(node)
  }
  for (const edge of snapshot.edges) {
    if (!state.nodes.has(edge.source) || !state.nodes.has(edge.target)) continue
    for (const id of new Set([edge.source, edge.target])) {
      if (!state.edgeIndex.has(id)) state.edgeIndex.set(id, [])
      state.edgeIndex.get(id).push(edge)
    }
  }
  if (!state.nodes.has(state.scope)) state.scope = null
  for (const id of state.selectedIds) if (!state.nodes.has(id)) state.selectedIds.delete(id)
  if (!state.nodes.has(state.selected)) state.selected = [...state.selectedIds].at(-1) || null
  architecture.setSnapshot(snapshot, state.nodes, state.children)
  if (!hadIntent && snapshot.intent && unifiedView?.hasModel()) {
    const ids = unifiedView.selection()
    if (ids.length) publishUnifiedSelection(ids)
  }
  const focusKey = snapshot.focus ? JSON.stringify(snapshot.focus) : null
  const openFocus = snapshot.focus && focusKey !== state.previousFocus &&
    (snapshot.focus.action === 'focus' || !snapshot.focus.action)
  if (focusKey !== state.previousFocus) pendingUnifiedFocus = undefined
  if (openFocus && snapshot.focus.nodes?.[0]) {
    const revealed = revealUnifiedFocus(snapshot.focus)
    pendingUnifiedFocus = unifiedView && !revealed ? snapshot.focus : undefined
    // Ask answers carry the unified fingerprints and are never routed here; only an unbound agent focus on legacy ids is.
    if (!revealed && !snapshot.focus.analysisFingerprint && (snapshot.system || legacyArchitecture())) {
      showLegacyArchitecture = true
      architecture.reveal(snapshot.focus.nodes[0])
      state.tab = 'architecture'
    }
  }
  state.previousFocus = focusKey
  render()
}

function parentOf(node) {
  return node.parent !== node.id && state.nodes.has(node.parent) ? node.parent : null
}

function ancestors(id) {
  const path = []
  const seen = new Set()
  while (state.nodes.has(id) && !seen.has(id)) {
    seen.add(id)
    const node = state.nodes.get(id)
    path.unshift(node)
    id = parentOf(node)
  }
  return path
}

function chooseNode(id, navigate = false) {
  const node = state.nodes.get(id)
  if (!node) return
  state.inspectedRemoval = null
  if (navigate) {
    state.scope = parentOf(node)
    state.query = ''
    state.tab = 'architecture'
  }
  if (navigate || !state.multiple) {
    state.selectedIds = new Set([id])
  } else if (!state.selectedIds.delete(id)) {
    if (state.selectedIds.size >= 50) {
      state.selectionStatus.textContent = 'Select up to 50 nodes.'
      return
    }
    state.selectedIds.add(id)
  }
  state.selected = state.selectedIds.has(id) ? id : [...state.selectedIds].at(-1) || null
  publishSelection()
  if (navigate) render()
  else updateSelection()
}

function publishSelection() {
  if (!state.snapshot.intent) return
  send('map-selection', { fingerprint: state.snapshot.fingerprint, ids: [...state.selectedIds] })
}

function clearSelection() {
  const hadSelection = state.selectedIds.size > 0
  state.selectedIds.clear()
  state.selected = null
  state.inspectedRemoval = null
  if (hadSelection) publishSelection()
}

function drill(id = null) {
  state.scope = id
  clearSelection()
  state.query = ''
  state.tab = 'architecture'
  render()
  document.querySelector('#scope-heading')?.focus()
}

function openPosition(position) {
  if (typeof position?.file !== 'string' || !position.file) return
  const line = Number.isInteger(position.line) && position.line > 0 ? position.line : 1
  send('open', { file: position.file, line })
}

function locationLabel(position) {
  return position.line ? `${position.file}:${position.line}` : position.file
}

function locationButton(position) {
  return button(locationLabel(position), () => openPosition(position), 'source')
}

function diffButton(position) {
  const control = button('Open diff', () => send('diff', { file: position.file, line: position.line }))
  control.setAttribute('aria-label', `Open diff for ${position.file}`)
  return control
}

// A contradicted badge in the Project tab: show the box (or the whole map) on the Architecture tab and open the answer card there.
function showContradictions(boxId) {
  if (boxId !== undefined) showNode(boxId)
  else if (!legacyArchitecture() && state.tab !== 'architecture') {
    state.tab = 'architecture'
    persist()
    render()
  }
  unifiedView?.showContradictions(boxId)
}

function contradictedButton(text, count, title, boxId, className) {
  const control = button(text, event => { event?.stopPropagation?.(); showContradictions(boxId) }, className)
  control.setAttribute('aria-label', `Show ${count} contradicted ${count === 1 ? 'claim' : 'claims'} of ${title}`)
  return control
}

function showNode(id) {
  if (!legacyArchitecture()) {
    state.tab = 'architecture'
    // The unified map shows the box on the repository level, whatever scope was open before.
    if (!showLegacyArchitecture && unifiedView?.reveal(id)) {
      state.query = ''
      persist()
      render()
      return
    }
    architecture.reveal(id, true)
    render()
    return
  }
  chooseNode(id, true)
  document.querySelector('#scope-heading')?.focus()
}

function destroyGraph() {
  if (state.graphFrame !== null) cancelAnimationFrame(state.graphFrame)
  state.graphFrame = null
  state.fitGraph = null
  state.graphObserver?.disconnect()
  state.graphObserver = null
  state.graph?.destroy()
  state.graph = null
}

function legacyArchitecture() {
  return !state.snapshot?.system && state.snapshot?.origin?.startsWith('CodeBoarding')
}

function render() {
  if (state.tab !== 'git') gitView.leave?.()
  destroyGraph()
  app.replaceChildren()
  persist()
  const snapshot = state.snapshot
  const header = element('header', 'masthead')
  const title = element('div', 'masthead-title')
  const projectTitle = state.tab === 'overview' && snapshot?.overview?.title
  title.append(element('h1', '', projectTitle || snapshot?.project || 'Alpha Architecture'))
  const meta = element('div', 'snapshot-meta')
  if (snapshot) {
    if (projectTitle && projectTitle !== snapshot.project) meta.append(element('span', '', snapshot.project))
    meta.append(element('span', 'origin', snapshot.origin || 'Workspace analysis'))
    if (snapshot.revision) {
      const revision = element('code', '', snapshot.revision.slice(0, 12))
      revision.title = snapshot.revision
      meta.append(revision)
    }
  }
  title.append(meta)
  const actions = element('div', 'actions')
  const items = []
  const add = (label, action, disabledReason) => items.push({ label, action, disabledReason })
  const unifiedArchitecture = state.tab === 'architecture' && !showLegacyArchitecture && unifiedView?.hasModel()
  if (state.tab !== 'git') actions.append(headerIcon('↻', 'Refresh', () => send('refresh')))
  if (unifiedArchitecture) {
    add('Re-analyse', () => send('unified-analyze'))
    if (snapshot?.intent && (snapshot.system || legacyArchitecture())) {
      add('Last turn', () => {
        showLegacyArchitecture = true
        state.lastTurnVisible = true
        render()
      })
    }
  } else if (state.tab === 'architecture' && unifiedView?.hasModel()) {
    add('Show unified map', () => {
      showLegacyArchitecture = false
      render()
    })
  }
  add('Import map', () => send('import'))
  add('Architecture history', () => send('open-history'))
  if (snapshot?.origin?.startsWith('CodeBoarding') || unifiedImport) {
    add('Use local map', () => send('local'))
  }
  add(snapshot?.origin === 'CodeBoarding provider analysis' ? 'Copy map context' : 'Copy agent prompt', () => send('copy'),
    snapshot ? undefined : 'Analyze the repository to prepare the agent prompt.')
  actions.append(moreMenu(items))
  header.append(title, actions)
  app.append(header)

  if (state.refreshing || state.error || state.notice) {
    const banner = element('p', `notice ${state.error ? 'error' : ''}`, state.error || state.notice || 'Analyzing workspace…')
    banner.setAttribute('role', state.error ? 'alert' : 'status')
    app.append(banner)
  }

  if (!snapshot && !state.error && state.tab !== 'git' && !unifiedArchitecture) {
    if (state.tab === 'architecture') unifiedView?.render(app)
    return
  }
  const nav = element('nav', 'perspectives')
  nav.setAttribute('aria-label', 'Architecture perspectives')
  for (const [id, name] of tabs) {
    const tab = button(name, () => {
      state.tab = id
      state.query = ''
      render()
      document.querySelector('.tab[aria-current]')?.focus()
    }, 'tab')
    if (state.tab === id) tab.setAttribute('aria-current', 'page')
    nav.append(tab)
  }
  app.append(nav)
  if (!snapshot && state.tab !== 'git' && !unifiedArchitecture) {
    if (state.tab === 'architecture') unifiedView?.render(app)
    return
  }

  switch (state.tab) {
    case 'overview':
      renderProject()
      break
    case 'architecture':
      if (unifiedArchitecture && !unifiedView.isComparing() && snapshot?.systemStale > 0) {
        const count = snapshot.systemStale
        const banner = element('div', 'architecture-banner')
        const status = element('p', '', `Code changed: update ${count} ${count === 1 ? 'box' : 'boxes'}`)
        status.setAttribute('role', 'status')
        const update = button('Update', () => send('build-system'))
        update.disabled = state.buildingSystem
        if (update.disabled) update.title = 'The running-system analysis is in progress.'
        banner.append(status, update)
        app.append(banner)
      }
      if (!showLegacyArchitecture && unifiedView?.render(app, { building: state.buildingSystem })) break
      // The unified flow owns the first run: no second "Build architecture map" call to action beside it.
      // The legacy builder stays reachable through its command and the legacy views above.
      if (!showLegacyArchitecture && unifiedView && !legacyArchitecture() && !snapshot?.system) break
      if (legacyArchitecture()) renderMap()
      else architecture.render(app, { showLastTurn: state.lastTurnVisible, building: state.buildingSystem })
      break
    case 'git':
      gitView.render(app)
      break
    case 'review':
      renderReview()
      break
    case 'assessment':
      renderAssessment()
      break
  }
}

function runtimeSelection(ids) {
  const runtimeIds = new Set(state.snapshot?.system?.nodes.map(node => node.id))
  return ids.filter(id => runtimeIds.has(id))
}

function publishUnifiedSelection(ids) {
  if (state.snapshot?.intent) {
    send('map-selection', { fingerprint: state.snapshot.fingerprint, ids: runtimeSelection(ids) })
  }
}

const TREE_NOTICES = {
  'no-engine': 'No AI engine set up · showing README sentences',
  done: commit => `✦ AI wrote these explanations from the scanned README, docs and code · cached for commit ${commit}`
}

function treeNoticeText(status) {
  let text
  switch (status.state) {
    case 'running': case 'preparing': text = '✦ AI is writing explanations from the scanned README, docs and code…'; break
    case 'done': text = TREE_NOTICES.done(status.commit ?? 'unknown'); break
    case 'failed': text = `AI explanations failed: ${status.message ?? 'unknown error'} · showing README sentences`; break
    case 'stopped': text = 'Stopped · showing README sentences'; break
    default: text = TREE_NOTICES['no-engine']
  }
  return status.undescribed > 0 ? `${text} · ${status.undescribed} folders not described yet` : text
}

function flattenTree(rows) {
  return rows.flatMap(row => [row, ...flattenTree(row.children || [])])
}

const sourceLocation = source => {
  const match = /^(?:readme|doc):(.+):(\d+)$/.exec(source)
  return match && { file: match[1], line: Number(match[2]) }
}

function scanSentence(tree, rows) {
  const named = kind => [...new Set(rows.filter(row => row.boxKind === kind).map(row => row.boxTitle || row.name))]
  const parts = [['app', 'app'], ['service', 'service'], ['store', 'data store'], ['external', 'external system']]
    .map(([kind, word]) => { const list = named(kind); return list.length ? `${list.length} ${word}${list.length === 1 ? '' : 's'} (${list.slice(0, 3).join(', ')})` : '' })
    .filter(Boolean)
  const files = (tree.rows || []).reduce((sum, row) => sum + (row.files || 0), 0) + (tree.rootFiles?.count || 0)
  if (!files) return undefined
  return (parts.length ? `From the scan: ${parts.join(', ')}` : 'From the scan: no apps or services recognised yet') +
    `; ${files} files in ${(tree.rows || []).length} top folders. No README summary was found.`
}

function renderProjectGlance(tree) {
  const rows = flattenTree(tree.rows)
  const boxes = [...new Set(rows.map(row => row.boxId).filter(Boolean))]
  const contradicted = boxes.reduce((sum, id) => sum + (unifiedView?.contradicted(id) ?? 0), 0)
  const tech = [...new Set(rows.filter(row => row.app && row.boxId).flatMap(row => unifiedView?.boxInfo(row.boxId)?.tech ?? []))].slice(0, 8)
  const glance = tree.glance
  // The overview paragraph already links its source file (README.md:3); one link per file.
  const introFile = state.snapshot?.overview?.summary && !glance ? state.snapshot.overview.source?.file : undefined
  const links = (tree.quickLinks || []).filter(file => file !== introFile)
  // Without an AI glance or a README summary, say what the scan found, in one plain sentence (no AI call).
  const scanned = !glance && !state.snapshot?.overview ? scanSentence(tree, rows) : undefined
  if (!glance && !scanned && !contradicted && !tech.length && !links.length) return
  const block = element('section', 'project-glance')
  if (scanned) block.append(element('p', 'glance-conclusion', scanned))
  if (glance) {
    block.append(element('p', 'glance-conclusion', glance.conclusion))
    const points = element('ol', 'glance-points')
    for (const point of glance.points || []) points.append(element('li', '', point))
    block.append(points)
  }
  const chips = element('div', 'glance-chips')
  for (const name of tech) chips.append(element('span', 'tree-chip', name))
  if (contradicted) chips.append(contradictedButton(`! ${contradicted} contradicted`, contradicted, 'the project', undefined, 'tree-chip tree-chip-bad'))
  if (chips.children.length) block.append(chips)
  if (links.length) {
    const quick = element('div', 'glance-links')
    for (const file of links.slice(0, 3)) quick.append(button(file, () => openPosition({ file }), 'source'))
    block.append(quick)
  }
  app.append(block)
}

function renderProjectTree() {
  const snapshot = state.snapshot
  if (state.projectTreeRequested !== snapshot.fingerprint) {
    state.projectTreeRequested = snapshot.fingerprint
    send('project-tree-request', { fingerprint: snapshot.fingerprint })
  }
  const tree = state.projectTree
  const current = tree && tree.fingerprint === snapshot.fingerprint
  // The README summary stands in until an AI glance arrives; then the glance replaces it.
  if (snapshot.overview && !(current && tree.glance)) {
    const introduction = element('div', 'project-intro')
    introduction.append(element('p', 'view-summary', snapshot.overview.summary), locationButton(snapshot.overview.source))
    app.append(introduction)
  }
  if (!current) return
  renderProjectGlance(tree)

  const notice = element('div', 'project-tree-notice')
  notice.setAttribute('role', 'status')
  notice.append(element('span', 'tree-notice-text', treeNoticeText(tree.status || {})))
  if (tree.status?.state === 'running') notice.append(button('Stop', () => send('project-tree-stop')))
  else if (tree.status?.state === 'done') notice.append(button('Rewrite', () => send('project-tree-rewrite', { fingerprint: snapshot.fingerprint })))
  else if (['stopped', 'failed'].includes(tree.status?.state)) notice.append(button('Retry', () => send('project-tree-request', { fingerprint: snapshot.fingerprint })))
  app.append(notice)

  const box = element('div', 'project-tree')
  const lines = new Map()
  // A folder without subfolders starts closed, so its first click opens it to show its file rows.
  const hasSubfolders = row => (row.children ?? []).some(child => child.kind !== 'file')
  const isOpen = row => state.treeOpen.has(row.path) ? state.treeOpen.get(row.path) : !!row.open && hasSubfolders(row)
  const sentenceOf = row => tree.sentences?.[row.path]
  function appendRow(parent, row, { go = true } = {}) {
    if (row.kind === 'file') {
      const line = element('div', 'tree-row tree-row-file')
      line.dataset.path = row.path
      line.dataset.kind = 'file'
      const name = element('button', 'tree-name tree-file-name')
      name.type = 'button'
      name.title = `Open ${row.path}`
      const icon = element('span', 'tree-icon tree-icon-file')
      icon.setAttribute('aria-hidden', 'true')
      name.append(element('span', 'tree-twisty tree-twisty-spacer', ''), icon, element('span', 'tree-label-name tree-file-label', row.name))
      const sentence = sentenceOf(row)
      const hasText = Boolean(sentence && sentence.text && sentence.from !== 'none')
      const mean = element('span', 'tree-mean' + (hasText ? '' : ' tree-none'), hasText ? sentence.text : '—')
      if (sentence?.from === 'docstring') {
        mean.setAttribute('title', 'from docstring')
        mean.append(element('span', 'tree-code tree-docstring', 'from docstring'))
      } else if (sentence?.sources?.length) {
        mean.setAttribute('title', sentence.sources.join(' · '))
      }
      line.append(name, mean)
      const openFile = () => openPosition({ file: row.path, line: 1 })
      line.addEventListener('click', openFile)
      name.addEventListener('click', event => { event?.stopPropagation?.(); openFile() })
      lines.set(row.path, name)
      parent.append(line)
      return
    }
    const line = element('div', 'tree-row' + (row.test ? ' tree-row-test' : ''))
    line.dataset.path = row.path
    line.dataset.kind = 'folder'
    const open = isOpen(row)
    const name = element('button', 'tree-name tree-toggle')
    name.type = 'button'
    const folderIcon = element('span', 'tree-icon tree-icon-folder')
    folderIcon.setAttribute('aria-hidden', 'true')
    name.append(element('span', 'tree-twisty', open ? '▾' : '▸'), folderIcon)
    if (row.boxKind) name.append(element('i', 'tree-dot tree-dot-' + row.boxKind))
    name.append(element('span', 'tree-label-name', row.name))
    if (row.chain) name.append(element('span', 'tree-chain', row.chain))
    const sentence = sentenceOf(row)
    const mean = element('span', 'tree-mean' + (!sentence || sentence.from === 'none' ? ' tree-none' : ''), sentence?.text ?? 'no description')
    if (sentence?.sources?.length) {
      mean.setAttribute('title', sentence.sources.join(' · ') + (sentence.readmeOutdated ? ' · the README looks out of date' : ''))
    }
    if (sentence?.readmeOutdated) mean.append(element('span', 'tree-code', 'code'))
    // Routes show on the folder that handles them; its parents keep their file counts.
    const showRoutes = row.routes && !(row.children ?? []).some(child => child.routes === row.routes)
    const count = element('span', 'tree-count', showRoutes ? `${row.routes} routes` : `${row.files} ${row.files === 1 ? 'file' : 'files'}`)
    line.append(name, mean, count)
    const bad = row.boxId ? unifiedView?.contradicted(row.boxId) ?? 0 : 0
    if (bad > 0) line.append(contradictedButton(`! ${bad} contradicted`, bad, row.name, row.boxId, 'tree-bad'))
    if (go && row.boxId) {
      line.append(button('Architecture ›', event => { event?.stopPropagation?.(); showNode(row.boxId) }, 'tree-go'))
    } else if (go) {
      line.append(button('Open ›', event => { event?.stopPropagation?.(); send('project-tree-open', { path: row.path }) }, 'tree-go'))
    }
    const toggle = () => {
      const opening = !isOpen(row)
      state.treeOpen.set(row.path, opening)
      // Levels past the first three are written by the AI only when the reader opens their parent.
      const needsAi = item => {
        const s = sentenceOf(item)
        return !s || !['ai', 'docstring', 'model'].includes(s.from)
      }
      const deeper = opening ? [row, ...(row.children ?? [])].filter(item =>
        (item.kind === 'file' ? item.depth > 3 : item.depth > 2) && needsAi(item)
      ).map(item => item.path) : []
      if (deeper.length) send('project-tree-explain', { paths: deeper })
      paint()
      lines.get(row.path)?.focus?.()
    }
    if (row.children?.length) name.setAttribute('aria-expanded', String(open))
    // The whole row stays clickable for the mouse; the name button is the keyboard and screen-reader control.
    line.addEventListener('click', toggle)
    name.addEventListener('click', event => { event?.stopPropagation?.(); toggle() })
    lines.set(row.path, name)
    parent.append(line)
    if (!open) return
    // The sentence's evidence appears when the user opens the folder, on its own line.
    if (state.treeOpen.get(row.path) === true) {
      const sources = [...new Map((sentence?.sources || []).map(sourceLocation).filter(Boolean).map(source => [locationLabel(source), source])).values()]
      if (sources.length) {
        const basis = element('div', 'tree-basis')
        basis.append(element('span', 'tree-basis-label', 'Explanation based on'))
        for (const source of sources) basis.append(locationButton(source))
        parent.append(basis)
      }
    }
    if (!row.children?.length) return
    const kids = element('div', 'tree-kids')
    for (const child of row.children) appendRow(kids, child)
    const fileKids = row.children.filter(child => child.kind === 'file').length
    if (row.directCount && row.directCount > fileKids) {
      kids.append(element('div', 'tree-row-more', `… ${row.directCount - fileKids} more files`))
    }
    parent.append(kids)
  }
  function paint() {
    box.replaceChildren()
    lines.clear()
    const apps = tree.rows.filter(row => row.app)
    const supporting = tree.rows.filter(row => !row.app)
    for (const row of apps) appendRow(box, row)
    const root = tree.rootFiles?.count ? { path: 'root files', name: 'root files', files: tree.rootFiles.count, sample: [], children: [], open: false } : undefined
    if (supporting.length || root || tree.dotFolders) box.append(element('div', 'tree-label', 'Supporting'))
    for (const row of supporting) appendRow(box, row)
    if (root) {
      tree.sentences = { ...tree.sentences, [root.path]: { text: tree.rootFiles.names.join(', '), sources: [], from: 'files' } }
      appendRow(box, root, { go: false })
    }
    if (tree.dotFolders) appendRow(box, tree.dotFolders, { go: false })
  }
  paint()
  app.append(box)
}

function renderProject() {
  const snapshot = state.snapshot
  const cited = new Set((snapshot.requirements || []).flatMap(requirement => requirement.evidence.map(locationLabel)))
  const facts = new Map()
  for (const edge of snapshot.edges) {
    if (edge.kind !== 'http' || !edge.method || !edge.route || !state.nodes.has(edge.source) || !state.nodes.has(edge.target)) continue
    const caller = ancestors(edge.source).find(node => node.kind === 'component')
    const handler = ancestors(edge.target).find(node => node.kind === 'component')
    const key = JSON.stringify([edge.method, edge.route, caller?.id, handler?.id])
    if (!facts.has(key) || cited.has(locationLabel(edge))) facts.set(key, { edge, caller, handler })
  }

  renderProjectTree()
  if (!facts.size) return

  const flows = [...facts.values()].sort((a, b) => Number(cited.has(locationLabel(b.edge))) - Number(cited.has(locationLabel(a.edge))))
  const section = element('section', 'guide-section')
  section.append(element('h2', '', 'HTTP workflows'))
  const search = element('input', 'search')
  search.type = 'search'
  search.placeholder = 'Filter HTTP paths'
  search.setAttribute('aria-label', 'Filter HTTP paths')
  const results = element('div', 'guide-flows')
  section.append(search, results)
  app.append(section)

  function showFlows() {
    results.replaceChildren()
    const query = search.value.trim().toLowerCase()
    const found = flows.filter(({ edge }) => (edge.method + ' ' + edge.route).toLowerCase().includes(query))
    for (const { edge, caller, handler } of found.slice(0, 12)) {
      const item = element('details', 'guide-card')
      const source = state.nodes.get(edge.source)
      const target = state.nodes.get(edge.target)
      item.append(
        element('summary', '', edge.method + ' ' + edge.route),
        element('p', '', (caller?.overview?.title || caller?.label || source.label) + ' → ' +
          (handler?.overview?.title || handler?.label || target.label)),
        element('p', 'muted', 'Static HTTP match · runtime destination needs verification'),
      )
      for (const [label, node, position] of [
        ['Caller', source, edge], ['Handler', target, { file: edge.targetFile, line: edge.targetLine }]
      ]) {
        const row = element('div', 'evidence')
        row.append(element('span', 'muted', label), button(node.label, () => showNode(node.id)))
        if (position.file) row.append(locationButton(position))
        item.append(row)
      }
      if (edge.registrationFile) {
        const row = element('div', 'evidence')
        row.append(element('span', 'muted', 'Router registration'),
          locationButton({ file: edge.registrationFile, line: edge.registrationLine }))
        item.append(row)
      }
      results.append(item)
    }
    if (found.length > 12) results.append(element('p', 'muted', `Showing 12 of ${found.length}. Filter by HTTP path to find more.`))
    else if (!found.length) results.append(element('p', 'muted', 'No matching HTTP paths.'))
  }
  search.addEventListener('input', showFlows)
  showFlows()
}

function renderBreadcrumb() {
  const nav = element('nav', 'breadcrumbs')
  nav.setAttribute('aria-label', 'Map location')
  const trail = [{ id: null, label: state.snapshot.project }, ...ancestors(state.scope)]
  trail.forEach(({ id, label }, index) => {
    if (index) nav.append(element('span', 'crumb-divider', '/'))
    const crumb = button(label, () => drill(id), 'crumb')
    if (index === trail.length - 1) crumb.setAttribute('aria-current', 'location')
    nav.append(crumb)
  })
  return nav
}

const turnChanges = { added: 'Added', changed: 'Changed', removed: 'Removed' }
const turnSources = { agent: 'Agent', human: 'Human', mixed: 'Mixed', unconfirmed: 'Unconfirmed' }

function nodeOverlay(id) {
  const entry = state.lastTurnVisible && state.turnNodes.get(id)
  return entry?.change === 'removed' && state.nodes.has(id) ? undefined : entry
}

function turnSourceLabel({ source, ambiguous }) {
  return turnSources[source] + (ambiguous ? ' · session ambiguous' : '')
}

function inspectRemoval(id) {
  state.inspectedRemoval = id
  updateSelection()
}

function renderLastTurn(turn) {
  const panel = element('section', 'last-turn')
  panel.setAttribute('aria-label', 'Last turn')
  if (!turn || turn.error) {
    panel.append(element('p', 'muted', turn?.error ? 'Could not read the last turn. ' + turn.error : 'No completed agent turn yet.'))
    return panel
  }
  const removedNodes = turn.nodes.filter(entry => entry.change === 'removed')
  const counts = { added: 0, changed: 0, removed: removedNodes.length }
  for (const { change } of turn.nodes) if (change !== 'removed') counts[change]++
  panel.append(element('h3', '', 'Turn ' + turn.index))
  if (turn.fingerprint !== state.snapshot.fingerprint) {
    panel.append(element('p', 'muted', 'The map has changed since this turn.'))
  }
  const changes = element('ul', 'turn-legend')
  changes.setAttribute('aria-label', 'Node changes')
  for (const [change, label] of Object.entries(turnChanges)) {
    changes.append(element('li', 'turn-change-' + change, label + ' · ' + counts[change]))
  }
  const sources = element('ul', 'turn-legend')
  sources.setAttribute('aria-label', 'Attribution')
  for (const [source, label] of Object.entries(turnSources)) {
    sources.append(element('li', 'turn-source-' + source, label))
  }
  panel.append(changes, sources)
  if (removedNodes.length) {
    const removed = element('details', 'turn-details')
    removed.append(element('summary', '', 'Removed nodes · ' + removedNodes.length))
    const list = element('ul')
    for (const entry of removedNodes) {
      const { node } = entry
      const row = element('li')
      row.append(button(node.label, () => {
        inspectRemoval(node.id)
        state.inspector.querySelector('h3')?.focus()
      }, 'source'))
      row.append(element('span', 'muted', [node.file && locationLabel(node), turnSourceLabel(entry)].filter(Boolean).join(' · ')))
      list.append(row)
    }
    removed.append(list)
    panel.append(removed)
  }
  if (turn.files.length) {
    const files = element('details', 'turn-details')
    files.append(element('summary', '', 'Attributed files · ' + turn.files.length))
    const list = element('ul')
    for (const entry of turn.files) {
      const row = element('li')
      row.append(element('code', '', entry.file), element('span', 'muted', turnSourceLabel(entry)))
      list.append(row)
    }
    files.append(list)
    panel.append(files)
  }
  return panel
}

function renderMap() {
  const focus = state.snapshot.focus
  const scope = state.nodes.get(state.scope)
  const heading = element('div', 'view-header')
  if (!focus) heading.append(renderBreadcrumb())
  const name = element('h2', '', focus?.title || scope?.label || 'Project map')
  name.id = 'scope-heading'
  name.tabIndex = -1
  heading.append(name)
  if (focus?.summary) {
    const summary = element('div', 'view-summary')
    appendMarkdown(summary, focus.summary)
    heading.append(summary)
  }
  const notes = [...new Set(focus?.notes || [])].filter(note => note.trim() && note !== focus.summary)
  if (notes.length) {
    const list = element('ul', 'focus-notes')
    for (const note of notes) {
      const item = element('li')
      appendMarkdown(item, note)
      list.append(item)
    }
    heading.append(list)
  }
  app.append(heading)

  const grid = element('div', 'map-layout')
  const map = element('section', 'map')
  map.setAttribute('aria-labelledby', name.id)
  const tools = element('div', 'map-tools')
  const search = element('input', 'search')
  search.type = 'search'
  search.placeholder = 'Filter nodes'
  search.setAttribute('aria-label', 'Filter nodes')
  search.value = state.query
  const zoom = factor => {
    const graph = state.graph
    if (graph) graph.zoom({ level: graph.zoom() * factor, renderedPosition: { x: graph.width() / 2, y: graph.height() / 2 } })
  }
  const zoomOut = button('−', () => zoom(1 / 1.25))
  const zoomIn = button('+', () => zoom(1.25))
  zoomOut.setAttribute('aria-label', 'Zoom out')
  zoomIn.setAttribute('aria-label', 'Zoom in')
  const fit = button('Fit map', () => state.fitGraph?.())
  const navigation = element('div', 'map-navigation')
  navigation.append(zoomOut, zoomIn, fit)
  const selection = element('div', 'map-selection')
  const multiple = button('Select multiple', () => {
    state.multiple = !state.multiple
    multiple.setAttribute('aria-pressed', String(state.multiple))
  })
  multiple.setAttribute('aria-pressed', String(state.multiple))
  state.clearSelection = button('Clear selection', () => {
    clearSelection()
    updateSelection()
    multiple.focus()
  })
  state.selectionStatus = element('span', 'muted')
  state.selectionStatus.setAttribute('role', 'status')
  const lastTurn = button('Last turn', () => {
    state.lastTurnVisible = !state.lastTurnVisible
    if (!state.lastTurnVisible) state.inspectedRemoval = null
    lastTurn.setAttribute('aria-pressed', String(state.lastTurnVisible))
    turnPanel.hidden = !state.lastTurnVisible
    refreshMap()
  }, 'button last-turn-toggle')
  lastTurn.setAttribute('aria-pressed', String(state.lastTurnVisible))
  selection.append(multiple, state.clearSelection, state.selectionStatus)
  if (state.snapshot.intent) selection.append(lastTurn)
  tools.append(search, navigation, selection)
  const turnPanel = renderLastTurn(state.snapshot.lastTurn)
  turnPanel.hidden = !state.lastTurnVisible || !state.snapshot.intent
  const graphArea = element('div', 'canvas')
  graphArea.setAttribute('aria-hidden', 'true')
  const nodeList = element('div', 'node-list')
  const gallery = element('details', 'node-index')
  gallery.open = true
  const gallerySummary = element('summary')
  gallery.append(gallerySummary, nodeList)
  map.append(tools, turnPanel, graphArea, gallery)
  const inspector = element('aside', 'inspector')
  inspector.setAttribute('aria-label', 'Node details')
  grid.append(map, inspector)
  app.append(grid)
  state.inspector = inspector
  state.nodeList = nodeList

  const currentNodes = focus
    ? [...new Set(focus.nodes || [])].map(id => state.nodes.get(id)).filter(Boolean)
    : state.children.get(state.scope) || []
  const highlights = new Set(focus?.nodes)
  const removed = focus ? [] : [...state.turnNodes.values()].filter(({ node, change }) => (
    change === 'removed' && !state.nodes.has(node.id) && (node.parent || null) === state.scope
  )).map(entry => entry.node)
  const limit = 65
  state.scopeRelations = focus ? focusEdges(currentNodes) : projectEdges(currentNodes)

  function refreshMap() {
    destroyGraph()
    graphArea.replaceChildren()
    nodeList.replaceChildren()
    const query = search.value.toLocaleLowerCase().trim()
    const allNodes = state.lastTurnVisible ? [...currentNodes, ...removed] : currentNodes
    const matches = allNodes.filter(node => (
      `${node.label} ${node.kind} ${node.file || ''}`.toLocaleLowerCase().includes(query)
    ))
    const visible = matches.slice(0, limit)
    gallerySummary.textContent = `Nodes · ${matches.length} of ${allNodes.length}`
    for (const [control, label] of [[fit, 'Fit map'], [zoomIn, 'Zoom in'], [zoomOut, 'Zoom out']]) {
      control.disabled = !visible.length
      control.title = control.disabled ? 'There are no visible nodes.' : label
    }
    for (const node of visible) {
      const entry = nodeOverlay(node.id)
      const item = button(node.label, () => chooseDisplayedNode(node.id), 'node-button')
      item.dataset.node = node.id
      if (entry) item.classList.add('turn-change-' + entry.change, 'turn-source-' + entry.source)
      if (highlights.has(node.id)) item.classList.add('is-highlighted')
      const detail = [kindLabel(node), highlights.has(node.id) && 'Agent highlight',
        entry && turnChanges[entry.change], entry && turnSourceLabel(entry)].filter(Boolean).join(' · ')
      item.setAttribute('aria-label', node.label + ', ' + detail)
      item.append(element('small', '', detail))
      nodeList.append(item)
    }
    if (matches.length > limit) {
      nodeList.append(element('p', 'muted', `Showing the first ${limit}. Filter by name to find other nodes.`))
    }
    if (!matches.length) {
      const empty = query ? 'No matching nodes' : 'No nodes in this view'
      nodeList.append(element('p', 'muted', empty))
      graphArea.append(element('p', 'canvas-empty', empty))
    } else {
      const visibleIds = new Set(visible.map(node => node.id))
      const edges = state.scopeRelations.filter(edge => visibleIds.has(edge.source) && visibleIds.has(edge.target))
      state.graphFrame = requestAnimationFrame(() => {
        state.graphFrame = null
        if (!graphArea.isConnected) return
        try {
          mountGraph(graphArea, visible, edges, highlights)
          updateGraphSelection()
        } catch {
          graphArea.replaceChildren(element('p', 'canvas-empty', 'Graph unavailable. Explore the node list below.'))
          fit.disabled = true
          fit.title = 'The graph is unavailable.'
        }
      })
    }
    updateSelection()
  }

  search.addEventListener('input', () => {
    state.query = search.value
    refreshMap()
  })
  refreshMap()
}

function chooseDisplayedNode(id) {
  if (nodeOverlay(id)?.change === 'removed') inspectRemoval(id)
  else chooseNode(id)
}

function focusEdges(visible) {
  const ids = new Set(visible.map(node => node.id))
  return groupEdges(edge => [ids.has(edge.source) && edge.source, ids.has(edge.target) && edge.target])
}

function projectEdges(visible) {
  const ids = new Set(visible.map(node => node.id))
  const memo = new Map()
  function project(id) {
    if (!memo.has(id)) {
      const path = ancestors(id)
      const child = path.find(node => parentOf(node) === state.scope)
      memo.set(id, child && ids.has(child.id) ? child.id : null)
    }
    return memo.get(id)
  }
  return groupEdges(edge => [project(edge.source), project(edge.target)])
}

function groupEdges(endpoints) {
  const groups = new Map()
  for (const edge of state.snapshot.edges) {
    const [source, target] = endpoints(edge)
    if (!source || !target || source === target) continue
    const pair = JSON.stringify([source, target])
    const entry = groups.get(pair) || { source, target, count: 0, kinds: new Set() }
    entry.count++
    entry.kinds.add(edge.kind)
    if (!entry.file && edge.file) {
      entry.file = edge.file
      entry.line = edge.line
    }
    groups.set(pair, entry)
  }
  return [...groups.values()].map(({ kinds, ...edge }) => ({
    ...edge,
    kind: [...kinds].filter(Boolean).join(' · '),
  }))
}

function kindLabel(node) {
  return String(node.kind || 'element').replace(/[_-]/g, ' ')
}

function mountGraph(container, nodes, edges, highlights) {
  const css = getComputedStyle(container)
  const color = token => css.getPropertyValue(token).trim()
  const elements = nodes.map((node, index) => {
    const entry = nodeOverlay(node.id)
    return { data: { id: `node-${index}`, nodeId: node.id, label: node.label },
      classes: [highlights.has(node.id) && 'is-highlighted',
        entry && 'turn-change-' + entry.change, entry && 'turn-source-' + entry.source].filter(Boolean) }
  })
  const graphIds = new Map(elements.map(({ data }) => [data.nodeId, data.id]))
  edges.forEach((edge, index) => {
    elements.push({
      data: {
        id: `edge-${index}`,
        source: graphIds.get(edge.source),
        target: graphIds.get(edge.target),
      },
    })
  })
  const layout = elements.length > nodes.length && nodes.length <= 30
    ? { name: 'breadthfirst', directed: true, spacingFactor: 1.25, avoidOverlap: true }
    : { name: 'grid', avoidOverlap: true, spacingFactor: 1.5 }
  const graph = cytoscape({
    container,
    elements,
    layout: { ...layout, padding: 26, animate: false },
    autounselectify: true,
    autoungrabify: true,
    boxSelectionEnabled: false,
    minZoom: 0.12,
    maxZoom: 2.6,
    style: [
      { selector: 'node', style: {
        shape: 'round-rectangle',
        'background-color': color('--surface'),
        'border-color': color('--node-border'),
        'border-width': 1.4,
        width: 136,
        height: 48,
        'text-valign': 'center',
        'text-halign': 'center',
        label: 'data(label)',
        color: color('--ink'),
        'font-size': 13,
        'font-weight': 600,
        'text-wrap': 'ellipsis',
        'text-max-width': 119,
      } },
      { selector: 'node.is-selected', style: {
        'background-color': color('--selected'),
        'border-color': color('--accent'),
        'border-width': 2.4,
      } },
      { selector: 'node.is-highlighted', style: {
        'border-color': color('--accent'),
        'border-width': 3,
        'border-style': 'double',
      } },
      ...[['added', '--added', 'solid'], ['changed', '--modified', 'dashed'], ['removed', '--deleted', 'dotted']]
        .map(([change, token, style]) => ({ selector: 'node.turn-change-' + change, style: {
          'border-color': color(token), 'border-width': 3, 'border-style': style,
        } })),
      ...Object.keys(turnSources).map(source => ({ selector: 'node.turn-source-' + source, style: {
        'underlay-color': color('--turn-' + source), 'underlay-opacity': 0.28,
        'underlay-padding': 5, 'underlay-shape': 'round-rectangle',
      } })),
      { selector: 'edge', style: {
        width: 1.4,
        'curve-style': 'bezier',
        'line-color': color('--edge'),
        'target-arrow-color': color('--edge'),
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.8,
      } },
      { selector: 'edge.is-selected', style: {
        width: 2.2,
        'line-color': color('--accent'),
        'target-arrow-color': color('--accent'),
      } },
    ],
  })
  state.graph = graph
  state.fitGraph = () => graph.fit(graph.elements(), 26)
  state.graphObserver = new ResizeObserver(() => graph.resize())
  state.graphObserver.observe(container)
  graph.on('tap', 'node', event => chooseDisplayedNode(event.target.data('nodeId')))
}

function updateGraphSelection() {
  if (!state.graph) return
  state.graph.elements().removeClass('is-selected')
  const selected = state.graph.nodes().filter(node => state.selectedIds.has(node.data('nodeId')))
  selected.connectedEdges().addClass('is-selected')
  selected.addClass('is-selected')
  state.graph.nodes().filter(node => node.data('nodeId') === state.inspectedRemoval).addClass('is-selected')
}

function updateSelection() {
  persist()
  for (const item of state.nodeList.querySelectorAll('[data-node]')) item.setAttribute('aria-pressed',
    String(state.selectedIds.has(item.dataset.node) || item.dataset.node === state.inspectedRemoval))
  const count = state.selectedIds.size
  state.clearSelection.disabled = !count && !state.inspectedRemoval
  state.clearSelection.title = state.clearSelection.disabled ? 'Select a node first.' : ''
  state.selectionStatus.textContent = count ? `${count} selected` : ''
  updateGraphSelection()
  renderInspector()
}

function renderInspector() {
  const panel = state.inspector
  panel.replaceChildren()
  const removal = state.turnNodes.get(state.inspectedRemoval)
  if (removal) {
    const name = element('h3', '', removal.node.label)
    name.tabIndex = -1
    panel.append(element('p', 'eyebrow', 'REMOVED'), name, element('p', 'muted', turnSourceLabel(removal)))
    if (removal.node.file) panel.append(element('p', 'muted', 'Previous location · ' + locationLabel(removal.node)))
    return
  }
  const selected = state.nodes.get(state.selected)
  if (!selected) {
    panel.append(
      element('p', 'eyebrow', 'NODE DETAILS'),
      element('h3', '', 'Select a node'),
      element('p', 'muted', 'Explore its children, relationships and source locations.'),
    )
    const coverage = state.snapshot.coverage || {}
    if (typeof coverage.filesAnalyzed === 'number') {
      const results = [`${coverage.filesAnalyzed} files analyzed`]
      if (coverage.filesSkipped) results.push(`${coverage.filesSkipped} skipped`)
      if (coverage.unresolvedImports) results.push(`${coverage.unresolvedImports} unresolved imports`)
      if (coverage.unresolvedCalls) results.push(`${coverage.unresolvedCalls} unresolved calls`)
      panel.append(element('p', 'coverage', results.join(' · ')))
    }
    const warnings = state.snapshot.warnings || []
    if (warnings.length) {
      const details = element('details', 'analysis-notes')
      details.append(element('summary', '', `Analysis notes · ${warnings.length}`))
      for (const warning of warnings) details.append(element('p', '', warning))
      panel.append(details)
    }
    return
  }
  panel.append(element('p', 'eyebrow', kindLabel(selected).toUpperCase()), element('h3', '', selected.label))
  const entry = nodeOverlay(selected.id)
  if (entry) panel.append(element('p', 'muted', turnChanges[entry.change] + ' · ' + turnSourceLabel(entry)))
  if (selected.description) panel.append(element('p', 'description', selected.description))
  if (selected.signature) panel.append(element('pre', 'signature', selected.signature))
  const controls = element('div', 'inspector-actions')
  const childCount = state.children.get(selected.id)?.length || 0
  if (childCount) controls.append(button(`Explore ${childCount} ${childCount === 1 ? 'child' : 'children'}`, () => drill(selected.id), 'button primary'))
  if (selected.file) controls.append(locationButton(selected))
  panel.append(controls)

  const relations = state.edgeIndex.get(selected.id) || []
  if (childCount) {
    const projected = state.scopeRelations.filter(edge => edge.source === selected.id || edge.target === selected.id)
    panel.append(
      renderRelations('Outgoing in this view', projected.filter(edge => edge.source === selected.id), 'target'),
      renderRelations('Incoming in this view', projected.filter(edge => edge.target === selected.id), 'source'),
    )
    if (!relations.length) return
  }
  const outgoing = relations.filter(edge => edge.source === selected.id)
  const incoming = relations.filter(edge => edge.target === selected.id)
  panel.append(renderRelations('Outgoing', outgoing, 'target'), renderRelations('Incoming', incoming, 'source'))
}

function renderRelations(heading, edges, property) {
  const details = element('details', 'relations')
  details.open = edges.length > 0
  details.append(element('summary', '', `${heading} · ${edges.length}`))
  if (!edges.length) details.append(element('p', 'muted', 'No relationships in this snapshot.'))
  const limit = 100
  for (const edge of edges.slice(0, limit)) {
    const target = state.nodes.get(edge[property])
    const row = element('div', 'relation-row')
    row.append(
      element('span', 'relation-kind', edge.count > 1 ? `${edge.kind} · ${edge.count} links` : edge.kind),
      button(target.label, () => showNode(target.id), 'relation-target'),
    )
    if (edge.file) row.append(locationButton(edge))
    if (edge.description) row.append(element('p', 'relation-description', edge.description))
    details.append(row)
  }
  if (edges.length > limit) details.append(element('p', 'muted', `Showing the first ${limit} relationships.`))
  return details
}

function panelHeading(title, description, action) {
  const header = element('div', 'view-header')
  const text = element('div')
  text.append(element('h2', '', title))
  if (description) text.append(element('p', 'view-summary', description))
  header.append(text)
  if (action) header.append(action)
  return header
}

const changeLabels = {
  A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged', '?': 'Untracked'
}

function reviewPath(change, canDiff) {
  const row = element('li', 'review-path')
  const status = String(change.status || '')
  const marker = element('span', 'status', changeLabels[status[0]] || status || 'Changed')
  marker.dataset.change = status[0] || ''
  row.append(
    marker,
    element('code', '', locationLabel(change)),
  )
  const role = { requirement: 'Requirement', implementation: 'Implementation', test: 'Test source', verification: 'Verification artifact' }[change.role]
  if (role) row.append(element('span', 'muted', role))
  if (change.evidenceUnavailable) row.append(element('span', 'muted', 'Configured location unavailable'))
  if (canDiff) row.append(diffButton(change))
  return row
}

function renderReview() {
  const review = state.snapshot.review
  const canDiff = !!review?.baseCommit && !state.refreshing && !state.error
  const actions = element('div', 'review-actions')
  actions.append(button('Choose baseline', () => send('compare'), 'button primary'))
  if (review?.baseCommit) {
    const copy = button('Copy Markdown report', () => send('copy-review'))
    copy.disabled = !canDiff
    if (copy.disabled) copy.title = state.refreshing ? 'Wait for the review to finish refreshing.' : 'Resolve the review error to copy the report.'
    actions.append(copy)
  }
  const scope = review?.baseCommit ? `Working tree against ${review.base || review.baseCommit.slice(0, 12)}` : ''
  app.append(panelHeading('Change Review', scope, actions))
  if (!review) {
    app.append(element('p', 'empty', 'Open a Git workspace to review changes.'))
    return
  }
  if (state.error) app.append(element('p', 'muted', 'Showing the last successful comparison. Choose a baseline to update it.'))

  const summary = element('dl', 'review-metrics')
  for (const [label, value] of [
    ['Changed paths', review.counts.files], ['Mapped to components', review.counts.mapped],
    ['Top-level dependency changes', review.topologyCompared ? review.dependencyChanges.length : 'Unavailable'],
  ]) {
    const metric = element('div')
    metric.append(element('dt', '', label), element('dd', '', String(value)))
    summary.append(metric)
  }
  app.append(summary)

  const grid = element('div', 'review-grid')
  const impact = element('section', 'review-section')
  impact.append(element('h3', '', 'Affected components'))
  if (!review.components.length) impact.append(element('p', 'muted', 'No changed paths mapped to components.'))
  for (const component of review.components) {
    const details = element('details', 'review-card')
    const status = { added: 'Added', removed: 'Removed', modified: 'Modified' }[component.status]
    details.append(element('summary', '', `${component.label} · ${status} · ${component.files.length} changed paths`))
    if (state.nodes.has(component.id)) details.append(button('Explore ' + component.label + ' on map', () => showNode(component.id)))
    const paths = element('ul', 'review-paths')
    for (const change of component.files) paths.append(reviewPath(change, canDiff))
    details.append(paths)
    impact.append(details)
  }
  if (review.unmapped.length) {
    const details = element('details', 'review-card')
    details.append(element('summary', '', `Paths outside mapped components · ${review.unmapped.length}`))
    details.append(element('p', 'muted', 'The map could not assign these changed paths to a component. You can still inspect each Git diff.'))
    const paths = element('ul', 'review-paths')
    for (const change of review.unmapped) paths.append(reviewPath(change, canDiff))
    details.append(paths)
    impact.append(details)
  }

  const checks = element('section', 'review-section')
  checks.append(element('h3', '', 'Dependency changes'))
  if (!review.dependencyChanges.length) {
    checks.append(element('p', 'muted', review.topologyCompared
      ? 'No top-level dependency pairs changed in the analyzed graphs.'
      : review.topologyNotice || 'The baseline architecture could not be compared.'))
  }
  if (review.coverage) checks.append(element('p', 'muted',
    `${review.coverage.mapped} of ${review.coverage.inventory} Git inventory paths appear in the working-tree map.` +
    (review.topologyCompared ? ' Dependency results cover the analyzed source.' : '')))
  const changedFiles = new Set((state.snapshot.changes?.files || []).map(change => change.file))
  for (const edge of review.dependencyChanges) {
    const card = element('div', 'review-card')
    card.append(element('p', 'status', edge.status === 'added' ? 'Added dependency' : 'Removed dependency'),
      element('p', '', edge.sourceLabel + ' → ' + edge.targetLabel))
    if (edge.kind || edge.confidence === 'inferred') card.append(element('p', 'muted',
      [edge.kind, edge.confidence === 'inferred' ? 'Inferred from static source' : ''].filter(Boolean).join(' · ')))
    if (edge.evidence?.file) {
      if (edge.status === 'added') card.append(locationButton(edge.evidence))
      else {
        card.append(element('code', '', locationLabel(edge.evidence) + ' · baseline'))
        if (canDiff) card.append(button('Open baseline source', () => send('open-baseline', edge.evidence)))
      }
      if (canDiff && changedFiles.has(edge.evidence.file)) card.append(diffButton({ file: edge.evidence.file }))
    }
    checks.append(card)
  }
  checks.append(element('h3', '', 'Requirements to review'))
  const relevant = review.requirements.filter(requirement => requirement.linkedChanges.length)
  if (!relevant.length) checks.append(element('p', 'muted', review.requirementsStatus === 'unavailable'
    ? 'The configured requirement mapping could not be read.'
    : review.requirementsStatus === 'absent' ? 'No requirement mapping configured.' : 'No changed paths match the configured links.'))
  for (const requirement of relevant) {
    const card = element('div', 'review-card')
    card.append(element('p', 'status', requirement.id), element('h4', '', requirement.title),
      element('p', 'muted', requirement.status))
    if (requirement.reviewNotes) card.append(element('p', '', requirement.reviewNotes))
    const paths = element('ul', 'review-paths')
    for (const change of requirement.linkedChanges) paths.append(reviewPath(change, canDiff))
    card.append(paths)
    checks.append(card)
  }
  grid.append(impact, checks)
  app.append(grid)
}

function renderAssessment() {
  const requirements = state.snapshot.requirements || []
  app.append(panelHeading('Assessment', 'Review requirement links and open their code evidence.'))
  if (!requirements.length) {
    app.append(element('p', 'empty', 'No requirements were found for this snapshot.'))
    return
  }
  const list = element('ul', 'requirement-list')
  const changes = state.snapshot.changes
  const changedFiles = new Set(changes?.commit ? changes.files.map(change => change.file) : [])
  const files = new Map()
  const symbols = new Map()
  const callers = new Map()
  for (const node of state.nodes.values()) {
    if (!node.file) continue
    if (node.kind === 'file' && !files.has(node.file)) files.set(node.file, node.id)
    else if (node.kind !== 'file' && node.line !== undefined) symbols.set(locationLabel(node), node.id)
  }
  for (const edge of state.snapshot.edges) {
    if (edge.kind === 'http' && edge.file && edge.line) callers.set(locationLabel(edge), edge.source)
  }
  for (const requirement of requirements) {
    const item = element('li', 'requirement')
    const heading = element('header')
    heading.append(
      element('p', 'eyebrow', [requirement.id, requirement.kind].filter(Boolean).join(' · ')),
      element('h3', '', requirement.title),
    )
    const status = element('p', 'status', String(requirement.status || 'Unknown').replace(/[_-]/g, ' '))
    heading.append(status)
    if (requirement.reviewNotes) heading.append(element('p', 'muted', requirement.reviewNotes))
    item.append(heading)
    if (requirement.source?.file) {
      const source = element('div', 'evidence')
      source.append(element('span', 'muted', 'Requirement'), requirement.source.exists === false
        ? element('p', 'muted', `Missing requirement source · ${locationLabel(requirement.source)}`)
        : locationButton(requirement.source))
      if (changedFiles.has(requirement.source.file)) source.append(diffButton(requirement.source))
      item.append(source)
    }
    const evidence = requirement.evidence || []
    if (!evidence.length) item.append(element('p', 'muted', 'No evidence links'))
    for (const position of evidence) {
      const row = element('div', 'evidence')
      const label = { implementation: 'Implementation', test: 'Test source · result pending', verification: 'Verification artifact' }[position.role]
      row.append(
        element('span', 'muted', position.exists ? label || 'Evidence' : 'Missing evidence'),
        position.exists ? locationButton(position) : element('code', '', locationLabel(position) || 'Unknown path'),
      )
      const node = callers.get(locationLabel(position)) || symbols.get(locationLabel(position)) || files.get(position.file)
      if (position.exists && node) row.append(button('Show on map', () => showNode(node)))
      if (changedFiles.has(position.file)) {
        row.append(element('span', 'muted', 'Changed against baseline'), diffButton(position))
      }
      item.append(row)
    }
    list.append(item)
  }
  app.append(list)
}

// Every host message the unified map view handles. A type missing here is silently dropped (test-guarded).
const UNIFIED_MESSAGES = ['unified', 'unified-missing', 'unified-error', 'unified-compare-status', 'unified-explain',
  'unified-explain-status', 'unified-journeys', 'unified-update-status', 'unified-show-feature', 'unified-anatomy-docs']

window.addEventListener('message', ({ data }) => {
  if (typeof data?.type === 'string' && data.type.startsWith('git-')) {
    gitView.receive(data)
  } else if (data?.type === 'unified-tour-seen') {
    unifiedView?.receive(data)
  } else if (UNIFIED_MESSAGES.includes(data?.type)) {
    if (['unified', 'unified-missing', 'unified-error'].includes(data.type)) unifiedImport = !!data.imported
    if ((data.reveal || data.type === 'unified-show-feature') && unifiedView) {
      state.tab = 'architecture'
      state.query = ''
      showLegacyArchitecture = false
      persist()
    }
    unifiedView?.receive(data)
    if (data.type === 'unified' && pendingUnifiedFocus && revealUnifiedFocus(pendingUnifiedFocus)) {
      pendingUnifiedFocus = undefined
    }
  } else if (data?.type === 'snapshot') {
    state.refreshing = false
    state.error = null
    state.notice = null
    if (data.revealImport) {
      state.tab = 'architecture'
      state.query = ''
      showLegacyArchitecture = true
      pendingUnifiedFocus = undefined
    }
    updateSnapshot(data.snapshot)
  } else if (data?.type === 'agent-focus' && data.target && unifiedView) {
    // An agent's show_feature / show_file request: the unified map switches lens and opens it.
    state.tab = 'architecture'
    state.query = ''
    showLegacyArchitecture = false
    persist()
    unifiedView.receive(data)
  } else if (data?.type === 'agent-focus' && data.focus) {
    if (data.focus.analysisFingerprint || !state.snapshot) {
      pendingUnifiedFocus = revealUnifiedFocus(data.focus) ? undefined : data.focus
    } else {
      updateSnapshot({ ...state.snapshot, focus: data.focus })
    }
  } else if (data?.type === 'project-tree') {
    // A tree built for an older snapshot must not replace the current one.
    if (data.fingerprint !== state.snapshot?.fingerprint) return
    state.projectTree = data
    if (state.tab === 'overview') render()
  } else if (data?.type === 'system-building') {
    state.buildingSystem = !!data.active
    render()
  } else if (data?.type === 'error') {
    state.refreshing = false
    state.error = data.message || 'The analysis could not be completed.'
    render()
  } else if (data?.type === 'loading') {
    state.refreshing = true
    state.error = null
    state.notice = null
    render()
  } else if (data?.type === 'notice') {
    state.notice = data.message
    render()
  }
})

window.addEventListener('keydown', event => {
  if (state.tab === 'architecture' && state.snapshot?.system &&
      (showLegacyArchitecture || !unifiedView?.hasModel())) architecture.key(event)
})
window.addEventListener('resize', () => {
  if (state.tab === 'architecture' && state.snapshot?.system &&
      (showLegacyArchitecture || !unifiedView?.hasModel())) architecture.fit()
})

render()
send('ready', unifiedView && unifiedTourSeen ? { unifiedTourSeen: true } : {})
