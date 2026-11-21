const { git } = require('./snapshot.cjs');
const { fetchPullRequestDashboard, isGitHubRepository } = require('./pull-requests.cjs');

let dashboard;

async function activeRepository(vscode) {
  const folder = vscode.workspace.workspaceFolders?.find(entry => entry.uri.scheme === 'file');
  if (!folder) return undefined;
  const remote = (await git(folder.uri.fsPath, ['remote', 'get-url', 'origin']).catch(() => '')).trim();
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(remote);
  return isGitHubRepository(match?.[1]) ? match[1] : undefined;
}

function page(webview, extensionUri, vscode) {
  const resource = file => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource};">
<title>Pull Requests</title>
<link rel="stylesheet" href="${resource('map.css')}">
<link rel="stylesheet" href="${resource('pr-dashboard.css')}">
</head>
<body>
<main id="app" class="pr-dashboard">
  <header class="masthead">
    <div><h1>Pull Requests</h1><p class="view-summary" id="repository-count"></p></div>
    <div class="actions"><button type="button" class="button" id="repositories">Repositories</button><button type="button" class="button primary" id="refresh">Refresh</button></div>
  </header>
  <p role="status" id="dashboard-status" class="view-summary"></p>
  <div id="dashboard-content"></div>
</main>
<script src="${resource('pr-dashboard.js')}"></script>
</body>
</html>`;
}

async function openPullRequestDashboard(vscode, context) {
  if (dashboard) {
    dashboard.reveal();
    return;
  }
  const panel = vscode.window.createWebviewPanel('architectureAssessmentPullRequests', 'Pull Requests', vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    retainContextWhenHidden: true
  });
  dashboard = panel;
  let revision = 0;
  let repositories;
  let controller;
  let entries = new Map();
  const ref = (repository, number) => `${repository}#${number}`;
  const post = (type, fields) => panel.webview.postMessage({ type, ...fields });

  async function refresh() {
    const active = ++revision;
    controller?.abort();
    controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
    entries = new Map();
    if (!repositories) {
      const configured = vscode.workspace.getConfiguration('architectureAssessment').get('githubRepositories', []);
      const origin = await activeRepository(vscode);
      if (active !== revision) return;
      repositories = Array.isArray(configured) && configured.length ? configured.filter(isGitHubRepository).slice(0, 10) : origin ? [origin] : [];
    }
    void post('loading', { repositories });
    if (!repositories.length) {
      void post('result', { repositories, pullRequests: [], errors: [] });
      return;
    }
    const result = await fetchPullRequestDashboard(repositories, { signal });
    if (active !== revision) return;
    if (signal.aborted) result.errors.push({ message: 'The dashboard timed out. Some results may be missing.' });
    entries = new Map(result.pullRequests.map(entry => [ref(entry.repository, entry.number), entry]));
    void post('result', { repositories, pullRequests: result.pullRequests, errors: result.errors });
  }

  const receive = panel.webview.onDidReceiveMessage(async message => {
    try {
      if (message?.type === 'ready' || message?.type === 'refresh') await refresh();
      if (message?.type === 'repositories') {
        const list = value => value.split(/[\s,]+/).filter(Boolean);
        const value = await vscode.window.showInputBox({
          title: 'GitHub repositories for this dashboard',
          prompt: 'Enter up to 10 owner/repo names, separated by spaces or commas',
          value: (repositories ?? []).join(', '),
          validateInput: text => list(text).length <= 10 && list(text).every(isGitHubRepository)
            ? undefined : 'Use up to 10 github.com owner/repo names.'
        });
        if (value === undefined) return;
        repositories = [...new Map(list(value).map(repo => [repo.toLowerCase(), repo])).values()];
        await refresh();
      }
      if (message?.type === 'open-pr' || message?.type === 'open-diagram') {
        const entry = entries.get(ref(message.repository, message.number));
        if (!entry) return;
        const url = message.type === 'open-pr' ? entry.url : `https://app.codeboarding.org/${entry.repository}/pull/${entry.number}`;
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }
    } catch {
      void post('result', { repositories, pullRequests: [], errors: [{ message: 'Could not load pull requests. Check GitHub CLI setup and try again.' }] });
    }
  });
  panel.onDidDispose(() => {
    ++revision;
    controller?.abort();
    receive.dispose();
    dashboard = undefined;
  });
  panel.webview.html = page(panel.webview, context.extensionUri, vscode);
}

module.exports = { openPullRequestDashboard };
