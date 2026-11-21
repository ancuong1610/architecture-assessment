/* global acquireVsCodeApi */
'use strict'

const vscode = acquireVsCodeApi()
const refresh = document.querySelector('#refresh')
const status = document.querySelector('#dashboard-status')
const repositoryCount = document.querySelector('#repository-count')
const content = document.querySelector('#dashboard-content')
const groups = [
  ['needs-you', 'Needs you'],
  ['ready-to-merge', 'Ready to merge'],
  ['blocked', 'Blocked'],
  ['waiting-on-others', 'Waiting on others'],
]

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function action(label, title, type, { repository, number }) {
  const control = element('button', 'button', label)
  control.type = 'button'
  control.setAttribute('aria-label', `${label} ${title}`)
  control.addEventListener('click', () => vscode.postMessage({ type, repository, number }))
  return control
}

function renderRows(pullRequests) {
  for (const [category, label] of groups) {
    const items = pullRequests.filter(entry => entry.category === category)
    const section = element('section', 'pr-section')
    section.dataset.category = category
    const header = element('h2', 'pr-heading')
    header.append(element('span', '', label), element('span', 'status', String(items.length)))
    section.append(header)
    if (!items.length) section.append(element('p', 'pr-empty', 'No pull requests'))
    const list = element('ul', 'pr-list')
    for (const entry of items) {
      const item = element('li', 'pr-row')
      const description = element('div', 'pr-description')
      description.append(element('h3', '', entry.title), element('p', 'muted', `${entry.repository} #${entry.number} · ${entry.reason}`))
      const controls = element('div', 'actions')
      controls.append(action('Open on GitHub', entry.title, 'open-pr', entry), action('Open in CodeBoarding', entry.title, 'open-diagram', entry))
      item.append(description, controls)
      list.append(item)
    }
    if (items.length) section.append(list)
    content.append(section)
  }
}

window.addEventListener('message', ({ data }) => {
  if (!['loading', 'result'].includes(data?.type)) return
  const repositories = data.repositories || []
  const loading = data.type === 'loading'
  refresh.disabled = loading
  repositoryCount.textContent = repositories.join(' · ')
  content.replaceChildren()
  if (loading) {
    status.textContent = 'Loading open pull requests…'
    return
  }
  const pullRequests = data.pullRequests || []
  const errors = data.errors || []
  const loaded = repositories.length ? `${pullRequests.length} open pull requests loaded` : 'Choose repositories to see their open pull requests.'
  status.textContent = loaded + (errors.length ? ` · ${errors.length} load errors` : '')
  if (errors.length) {
    const problems = element('ul', 'notice error')
    problems.setAttribute('aria-label', 'Load errors')
    for (const { repository, message } of errors) problems.append(element('li', '', repository ? `${repository} · ${message}` : message))
    content.append(problems)
  }
  if (pullRequests.length) content.append(element('p', 'view-summary', 'CodeBoarding opens a diagram when the pull request has an available analysis.'))
  if (repositories.length && (pullRequests.length || !errors.length)) renderRows(pullRequests)
})

document.querySelector('#repositories').addEventListener('click', () => vscode.postMessage({ type: 'repositories' }))
refresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }))
vscode.postMessage({ type: 'ready' })
