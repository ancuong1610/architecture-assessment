const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { boardingData, boardingDiff } = require('./boarding-data.cjs');

const EXTENSION_ID = 'CodeBoarding.codeboarding';
const RENDERER_VERSION = '0.14.3';
const REQUIRED_ASSETS = ['index.js', 'index.css', 'flow-vendor.js', 'react-vendor.js', 'elk-worker.min.js'];

async function renderer(vscode) {
  const extension = vscode.extensions.getExtension(EXTENSION_ID);
  if (extension?.packageJSON.version !== RENDERER_VERSION) return undefined;
  const assets = vscode.Uri.joinPath(extension.extensionUri, 'dist', 'dist', 'webview-ui', 'dist', 'assets');
  try {
    await Promise.all(REQUIRED_ASSETS.map(name => fs.access(path.join(assets.fsPath, name))));
    return assets;
  } catch {
    return undefined;
  }
}

function boardingPage(webview, assets, vscode, { exportComparison = false } = {}) {
  const resource = file => webview.asWebviewUri(vscode.Uri.joinPath(assets, file));
  const csp = webview.cspSource;
  const nonce = randomBytes(16).toString('base64');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp} 'nonce-${nonce}'; style-src ${csp} 'unsafe-inline'; img-src ${csp} data: blob:; font-src ${csp} data:; connect-src ${csp}; worker-src ${csp} blob:;">
<title>Architecture Map</title>
<link rel="stylesheet" href="${resource('index.css')}">
<script nonce="${nonce}">window.vscode = acquireVsCodeApi();</script>
<script type="module" src="${resource('index.js')}"></script>
<style>
body { display: grid; grid-template-rows: auto minmax(0, 1fr); }
#root { min-height: 0; }
.assessment-topbar { padding: 5px 14px; border-bottom: 1px solid var(--vscode-panel-border); }
.assessment-topbar button { background: transparent; color: var(--vscode-textLink-foreground); border: 0; padding: 6px 4px; cursor: pointer; }
.assessment-topbar button:hover { text-decoration: underline; }
.assessment-topbar button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
${exportComparison ? `
#root .commit-picker, #root .analysis-controls, #root [data-testid="btn-show-global-modifications"],
#root [data-testid="btn-show-global-warnings"], #root button.nav-link:has(.tabler-icon-git-branch),
#root button.nav-link:has(.tabler-icon-alert-triangle) { display: none; }
#assessment-diff { margin: 4px 0; }
#assessment-diff summary { cursor: pointer; color: var(--vscode-textLink-foreground); }
#assessment-diff summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
#assessment-diff-content { max-height: min(220px, 28vh); overflow: auto; }
#assessment-diff-content ul { padding-inline-start: 22px; margin: 4px 0 10px; overflow-wrap: anywhere; }
#assessment-diff-content h2 { margin: 6px 0 3px; font: inherit; font-weight: 600; }
` : ''}
</style>
</head>
<body>
<nav class="assessment-topbar" aria-label="Architecture Assessment">
  ${exportComparison ? `
  <button type="button" id="assessment-reload">Reload exports</button>
  <span>Export comparison · Matches component IDs and directed endpoint pairs. Source and Git actions are unavailable.</span>
  <div id="assessment-status" role="status"></div>
  <details id="assessment-diff" hidden><summary>Show export changes</summary><div id="assessment-diff-content"></div></details>` : `
  <button type="button" id="assessment-map">Open workspace map</button>
  <button type="button" id="assessment-guide">Project guide and evidence</button>
  <button type="button" id="assessment-review">Review changes</button>
  <button type="button" id="assessment-prs">Pull requests</button>
  <button type="button" id="assessment-history">Architecture history</button>
  <button type="button" id="assessment-agent">Ask Codex</button>`}
</nav>
<div id="root"></div>
<script nonce="${nonce}">
${exportComparison ? `
document.getElementById('assessment-reload').addEventListener('click', () => window.vscode.postMessage({type:'refresh-analysis'}));
window.addEventListener('message', event => {
  if (event.data?.type === 'export-comparison-status') {
    document.getElementById('assessment-status').textContent = event.data.status;
    const panel = document.getElementById('assessment-diff');
    const content = document.getElementById('assessment-diff-content');
    const changes = event.data.details;
    content.replaceChildren();
    panel.hidden = !changes || !(changes.componentCount || changes.relationCount);
    if (panel.hidden) panel.open = false;
    if (changes) for (const [title, list, total] of [
      ['Components', changes.components, changes.componentCount],
      ['Directed relations', changes.relations, changes.relationCount]
    ]) {
      if (!total) continue;
      const heading = document.createElement('h2');
      heading.textContent = title + ' · ' + total;
      const entries = document.createElement('ul');
      for (const item of list) {
        const row = document.createElement('li');
        row.textContent = ({ added: 'Added', modified: 'Modified', deleted: 'Removed' })[item.status] + ' · ' + item.label;
        entries.append(row);
      }
      content.append(heading, entries);
      if (total > list.length) {
        const limit = document.createElement('p');
        limit.textContent = 'Showing the first ' + list.length + ' changes in this group.';
        content.append(limit);
      }
    }
  }
});` : `
document.getElementById('assessment-map').addEventListener('click', () => window.vscode.postMessage({type:'open-workspace-map'}));
document.getElementById('assessment-guide').addEventListener('click', () => window.vscode.postMessage({type:'open-project-guide'}));
document.getElementById('assessment-review').addEventListener('click', () => window.vscode.postMessage({type:'open-review'}));
document.getElementById('assessment-prs').addEventListener('click', () => window.vscode.postMessage({type:'open-pull-requests'}));
document.getElementById('assessment-history').addEventListener('click', () => window.vscode.postMessage({type:'open-history'}));
document.getElementById('assessment-agent').addEventListener('click', () => window.vscode.postMessage({type:'open-agent'}));`}
</script>
</body>
</html>`;
}

function componentAt(components, id) {
  for (const component of components) {
    if (component.component_id === id) return component;
    const child = componentAt(component.components, id);
    if (child) return child;
  }
}

function renderBridge(panel, vscode, actions) {
  let graph;
  let data;
  let running = false;
  const detached = actions.exportComparison === true;
  let exportResult;
  let exportError;
  const post = (type, fields = {}) => panel.webview.postMessage({ type, ...fields });

  async function sendMap() {
    if (detached) {
      if (exportError) {
        await post('error', { error: exportError });
        await post('export-comparison-status', { status: exportError });
      } else if (exportResult) {
        await post('commit-diff-result', { diffResult: null });
        await post('analysis-loaded', { data, repoName: 'CodeBoarding exports', hasWorkspace: false,
          hasGit: false, isDemoAnalysis: false, isOutdatedAnalysis: false });
        await post('commit-diff-result', { diffResult: exportResult.diff });
        await post('export-comparison-status', { status: exportResult.status, details: exportResult.details });
      }
      return;
    }
    if (data) {
      await post('analysis-loaded', { data, repoName: graph.project, hasWorkspace: true,
        hasGit: !!graph.revision, isDemoAnalysis: false, isOutdatedAnalysis: false });
      if (graph.fileCoverage) await post('file-coverage-data', { data: graph.fileCoverage });
      if (graph.changes?.base !== 'HEAD' && graph.changes?.commit) {
        const baseline = graph.baseline && boardingData(graph.baseline);
        await post('commit-diff-result', { diffResult: boardingDiff(data, graph.changes.commit, baseline, graph.changes.files) });
      }
    }
  }

  async function receive(message) {
    switch (message?.type) {
      case 'load-analysis':
        if (detached && exportError) await actions.refresh();
        else if (!data && !running) await actions.refresh();
        else if (!running) await sendMap();
        break;
      case 'request-analysis-state':
        post('analysis-state-changed', { isRunning: running });
        break;
      case 'view-ready':
      case 'get-theme': {
        const dark = [vscode.ColorThemeKind.Dark, vscode.ColorThemeKind.HighContrast].includes(vscode.window.activeColorTheme.kind);
        post('theme-changed', { isDark: dark, extractColors: true });
        break;
      }
      case 'open-project-guide':
        await actions.openGuide?.();
        break;
      case 'open-workspace-map':
        await actions.openMap?.();
        break;
      case 'open-review':
        await actions.openReview?.();
        break;
      case 'open-pull-requests':
        await actions.openPullRequests?.();
        break;
      case 'open-history':
        await actions.openHistory?.();
        break;
      case 'open-agent':
        await actions.openAgent?.();
        break;
      case 'run-analysis':
      case 'refresh-analysis':
        await actions.refresh(true);
        break;
      case 'open-file':
        if (detached) break;
        if (message.openGitDiff === true && actions.openDiff && graph?.changes?.files.some(change => change.file === message.filePath)) {
          await actions.openDiff(message.filePath, message.line);
        } else await actions.openSource(message.filePath, message.line);
        break;
      case 'expand-component': {
        const component = data && componentAt(data.components, message.nodeId);
        if (component) {
          post('component-analysis-loaded', { componentId: component.component_id,
            subComponents: component.components, subRelations: component.components_relations });
        }
        break;
      }
      case 'copy-context': {
        const component = data && componentAt(data.components, message.componentId ?? message.component?.component_id);
        if (data) {
          await vscode.env.clipboard.writeText(JSON.stringify(component || data, null, 2));
          post('copy-context-success');
        }
        break;
      }
      case 'get-versions':
        post('versions-result', { versions: [] });
        break;
      case 'get-commit-history':
        post('commit-history-result', { commits: detached ? [] : await actions.history(message.limit) });
        break;
      case 'get-commit-diff':
        if (!detached && typeof message.baseCommit === 'string' && /^[a-f0-9]{40,64}$/i.test(message.baseCommit)) actions.compare(message.baseCommit);
        break;
      case 'load-file-coverage':
        post('file-coverage-data', { data: graph?.fileCoverage ?? null });
        break;
      case 'load-global-warnings':
        post('global-warnings-data', { warningsData: { availability: 'unavailable', totalWarningCount: 0, warningsByComponent: [] } });
        break;
      case 'save-image-to-file': {
        if (typeof message.dataUrl !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(message.dataUrl) ||
            message.dataUrl.length > 25_000_000) break;
        const selected = await vscode.window.showSaveDialog({ filters: { 'PNG image': ['png'] } });
        if (selected) {
          await vscode.workspace.fs.writeFile(selected, Buffer.from(message.dataUrl.split(',')[1], 'base64'));
          post('image-saved');
        }
        break;
      }
    }
  }

  function update(type, value) {
    running = type === 'loading';
    post('analysis-state-changed', { isRunning: running });
    if (detached) {
      if (type === 'export-comparison') {
        exportResult = value;
        exportError = undefined;
        data = value.current;
        return sendMap();
      }
      if (type === 'error') {
        exportError = value;
        data = undefined;
        return sendMap();
      }
      if (running) return post('export-comparison-status', { status: 'Reading the selected exports…' });
    } else if (type === 'snapshot') {
      graph = value;
      data = boardingData(value);
      sendMap();
    } else if (type === 'error') {
      post('error', { error: value });
    }
  }

  return { receive, update };
}

module.exports = { renderer, boardingPage, renderBridge, EXTENSION_ID, RENDERER_VERSION };
