const path = require('node:path');
const { realpath } = require('node:fs/promises');
const { Worker } = require('node:worker_threads');
const vscode = require('vscode');
const { localFile, localStat, INTENT, VIEW, git } = require('./snapshot.cjs');
const { CLAIMS, STATE } = require('./turns.cjs');
const { selectionPayload, writeSelection, intentFixPrompt } = require('./map-state.cjs');
const { renderer, boardingPage, renderBridge } = require('./boarding-view.cjs');
const { readExportComparison } = require('./export-comparison.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { runUpstream } = require('./upstream.cjs');
const { reviewMarkdown } = require('./slice-review.cjs');
const { openPullRequestDashboard } = require('./pr-dashboard.cjs');
const { renderBoardingDocs } = require('./boarding-docs.cjs');
const { openHistoryPanel, historyDocument: committedDocument, historyDocuments, DIFF_SCHEME } = require('./history-view.cjs');
const { createGitTab } = require('./git-tab.cjs');
const { createUnifiedTab } = require('./unified-tab.cjs');
const { branchComparison } = require('./unified-compare.cjs');
const { runNativeEngine, GENERATOR } = require('./engine/index.cjs');
const { aiNamingHook } = require('./engine/ai-names.cjs');
const agentLink = require('./agent-link.cjs');
const { GIT_FOCUS_FILE } = require('./branch-summary.cjs');
const { askArchitecture } = require('./codex-view.cjs');
const { selectEngine } = require('./engine-select.cjs');
const { createProjectTreeHost } = require('./project-tree-host.cjs');
const { buildSystemModel } = require('./architect.cjs');
const { MODEL_PATH } = require('./system-model.cjs');

const selectionWrites = new Map();
const selectionOwners = new Map();
const systemBuilds = new Set();
const ANALYZE_CODEBOARDING = 'architectureAssessment.analyzeCodeBoarding';
const codeboardingRuns = new Map();
let codeboardingOutput;
function outputChannel(context) {
  if (!codeboardingOutput) {
    codeboardingOutput = vscode.window.createOutputChannel('Alpha Architecture: CodeBoarding');
    context.subscriptions.push(codeboardingOutput);
  }
  return codeboardingOutput;
}

const unifiedTabs = new Map();

function mapSelection(graph, ids) {
  const boxes = (graph.system?.nodes ?? []).map(box => ({
    id: box.id, label: box.title, file: box.code?.[0]
  }));
  return selectionPayload({ ...graph, nodes: [...graph.nodes, ...boxes] }, ids);
}

function publishSelection(root, payload) {
  const pending = (selectionWrites.get(root) ?? Promise.resolve()).catch(() => {})
    .then(() => writeSelection(root, payload));
  selectionWrites.set(root, pending);
  return pending.finally(() => {
    if (selectionWrites.get(root) === pending) selectionWrites.delete(root);
  });
}

const historyDocument = committedDocument.bind(null, vscode);

function page(webview, extensionUri, startView, unified, engine = 'codex') {
  const resource = (...parts) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts));
  const csp = webview.cspSource;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp}; style-src ${csp} 'unsafe-inline'; img-src ${csp} data:">
<title>Alpha Architecture</title>
<link rel="stylesheet" href="${resource('media', 'map.css')}">
<link rel="stylesheet" href="${resource('media', 'architecture.css')}">
<link rel="stylesheet" href="${resource('media', 'git.css')}">
${unified ? `<link rel="stylesheet" href="${resource('media', 'unified.css')}">` : ''}
</head>
<body>
<main id="app" data-start-view="${startView}" data-engine="${engine === 'claude' ? 'claude' : 'codex'}"></main>
<script src="${resource('node_modules', 'cytoscape', 'dist', 'cytoscape.min.js')}"></script>
<script src="${resource('media', 'markdown.js')}"></script>
<script src="${resource('media', 'architecture-view.js')}"></script>
<script src="${resource('node_modules', 'elkjs', 'lib', 'elk.bundled.js')}"></script>
<script src="${resource('media', 'map-layout.js')}"></script>
<script src="${resource('media', 'git-panes.js')}"></script>
<script src="${resource('media', 'git-graph.js')}"></script>
<script src="${resource('media', 'git-maps.js')}"></script>
<script src="${resource('media', 'git-view.js')}"></script>
${unified ? `<script src="${resource('src', 'unified-model.cjs')}"></script>
<script src="${resource('src', 'structural-model.cjs')}"></script>
<script src="${resource('src', 'file-anatomy.cjs')}"></script>
<script src="${resource('src', 'layers.cjs')}"></script>
<script src="${resource('src', 'insights.cjs')}"></script>
<script src="${resource('media', 'unified-view.js')}"></script>` : ''}
<script src="${resource('media', 'map.js')}"></script>
</body>
</html>`;
}

async function workspace() {
  const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === 'file') ?? [];
  if (folders.length === 0) {
    vscode.window.showInformationMessage('Open a local repository folder to map its architecture.');
    return undefined;
  }
  if (folders.length === 1) return folders[0];
  const options = folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder }));
  return (await vscode.window.showQuickPick(options, { placeHolder: 'Select a workspace folder to analyze' }))?.folder;
}

// The generator that wrote the workspace analysis, '' when it names none, undefined when there is no file.
async function existingGenerator(root) {
  const file = await localFile(root, '.codeboarding/analysis.json').catch(() => null);
  if (!file) return await localStat(root, '.codeboarding/analysis.json').catch(() => null) ? '' : undefined;
  try {
    const generator = JSON.parse(await require('node:fs/promises').readFile(file, 'utf8'))?.metadata?.generator;
    return typeof generator === 'string' ? generator : '';
  } catch {
    return '';
  }
}

async function analyzeCodeBoarding(context, selectedFolder, output) {
  if (!vscode.workspace.isTrusted) throw new Error('Trust the workspace before analyzing structure.');
  const folder = selectedFolder ? vscode.workspace.workspaceFolders?.find(candidate =>
    candidate.uri.scheme === 'file' && candidate.uri.fsPath === selectedFolder.uri?.fsPath) : await workspace();
  if (!folder) return;
  const root = await realpath(folder.uri.fsPath);
  if (codeboardingRuns.has(root)) {
    vscode.window.showInformationMessage('Structure analysis is already running for this workspace folder.');
    return;
  }
  const controller = new AbortController();
  codeboardingRuns.set(root, controller);
  let failure;
  let published = false;
  try {
    const config = vscode.workspace.getConfiguration('architectureAssessment', folder.uri);
    // An analysis made by another generator (CodeBoarding) is never replaced silently.
    const existing = await existingGenerator(root);
    if (existing !== undefined && !existing.startsWith('alpha-native@')) {
      const approval = await vscode.window.showWarningMessage(
        "Replace the existing CodeBoarding analysis with Alpha's native analysis?", { modal: true,
          detail: 'The map will use Alpha native ' + GENERATOR.slice('alpha-native@'.length) + ' until you analyze again.' }, 'Replace');
      if (approval !== 'Replace') return;
    }
    if (controller.signal.aborted) return;
    // Local, rule-based names are the default. AI names need this choice and then a consent modal before anything is sent.
    const picked = await vscode.window.showQuickPick([
      { label: 'Local names (no AI)', description: 'Rule-based; nothing leaves this machine' },
      { label: 'Name boxes with AI', description: 'Asks again before sending box, file and function names' }],
    { placeHolder: 'How should the boxes be named?' });
    if (!picked) return;
    const withAi = picked.label === 'Name boxes with AI';
    const { engine, executable: found } = withAi ? await selectEngine(vscode, folder.uri) : {};
    const executable = withAi ? found ?? config.get(engine === 'claude' ? 'claudeExecutable' : 'codexExecutable', engine) : undefined;
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: withAi ? 'Analyzing structure' : 'Analyzing structure (local, no AI)',
      cancellable: true
    }, async (progress, token) => {
      const cancellation = token.onCancellationRequested(() => controller.abort());
      try {
        if (token.isCancellationRequested) controller.abort();
        const { signal } = controller;
        const naming = withAi ? aiNamingHook({ vscode, root, signal, engine, executable,
          storageDirectory: context.globalStorageUri?.fsPath,
          onWaiting: target => progress.report({ message: `Waiting for ${target.name} to name the boxes` }),
          onRunning: () => progress.report({ message: 'Naming the boxes' }) }) : undefined;
        // An explicit Analyze is a full run, so the naming choice (AI or local) applies to every box.
        const run = await runNativeEngine(root, { signal, python: config.get('pythonExecutable', '') || undefined, naming, full: true,
          onProgress: message => progress.report({ message }) });
        published = true;
        for (const warning of run?.warnings ?? []) {
          output().appendLine(`[${folder.name ?? path.basename(root)}] ${warning}`);
          vscode.window.showInformationMessage(warning);
        }
        try {
          if (!signal.aborted && !await localStat(root, MODEL_PATH)) {
            progress.report({ message: 'Building the running-system layer' });
            await buildSystemModel(root, { llm: false, signal, createOnly: true });
          }
        } catch (error) {
          if (!signal.aborted) output().appendLine(`[${folder.name ?? path.basename(root)}] Could not build the running-system layer. ${error.message}`);
        }
      } finally {
        cancellation.dispose();
      }
    });
  } catch (error) {
    failure = error;
  } finally {
    codeboardingRuns.delete(root);
  }
  if (controller.signal.aborted && !published) return;
  if (!failure) {
    const tabs = [...unifiedTabs].filter(([tab, entry]) => tab.root === root && entry.isLocal());
    const selected = tabs.find(([, { panel }]) => panel.active) ?? tabs.at(-1);
    if (selected) {
      selected[1].panel.reveal();
      await Promise.allSettled(tabs.map(([tab]) => tab.reload(tab === selected[0])));
    } else if (await vscode.window.showInformationMessage('Structure analysis complete.', 'Open map') === 'Open map') {
      await openPanel(context, 'map', folder);
    }
    return;
  }
  const channel = output();
  channel.appendLine(`[${folder.name ?? path.basename(root)}] ${failure.message}`);
  for (const line of failure.logLines ?? []) channel.appendLine(line);
  if (await vscode.window.showErrorMessage(failure.message, 'Show Output') === 'Show Output') channel.show(true);
}

async function openHistory(context, selectedFolder) {
  const folder = selectedFolder ?? await workspace();
  if (!folder) return;
  const root = await realpath(folder.uri.fsPath);
  async function showArchitecture(pair, options) {
    const config = vscode.workspace.getConfiguration('architectureAssessment', folder.uri);
    const sides = await branchComparison(root, pair, {
      pythonOptions: { pythonExecutable: config.get('pythonExecutable', '') }, ...options });
    options.signal.throwIfAborted();
    // Reuse the workspace's open map instead of adding a second map tab.
    const open = [...unifiedTabs].filter(([, entry]) => entry.root === root && entry.isLocal());
    const [existing, entry] = open.find(([, { panel }]) => panel.active) ?? open.at(-1) ?? [];
    if (existing) {
      entry.panel.reveal();
      await existing.showComparison(sides, true);
    } else await openPanel(context, 'map', folder, undefined, sides);
  }
  openHistoryPanel(vscode, context, root, historyDocument, { showArchitecture });
}

async function extractWorkspaceClaims(selectedFolder) {
  if (!vscode.workspace.isTrusted) throw new Error('Trust the workspace before extracting intent claims.');
  const folder = selectedFolder ? vscode.workspace.workspaceFolders?.find(candidate =>
    candidate.uri.scheme === 'file' && candidate.uri.fsPath === selectedFolder.uri?.fsPath) : await workspace();
  if (!folder) return;
  const config = vscode.workspace.getConfiguration('architectureAssessment', folder.uri);
  const { engine, executable: found } = await selectEngine(vscode, folder.uri);
  const executable = found ?? config.get(engine === 'claude' ? 'claudeExecutable' : 'codexExecutable', engine);
  const { discoverDocuments, extractClaims } = require('./extract.cjs');
  const root = await realpath(folder.uri.fsPath);
  const discovered = await discoverDocuments(root);
  const { documents } = discovered;
  const requests = Math.max(1, documents.length);
  const size = (documents.reduce((total, doc) => total + doc.bytes, 0) / 1000).toFixed(1);
  const paths = documents.slice(0, 5).map(({ doc }) => doc.replace(/[\u0000-\u001f\u007f]/g,
    character => JSON.stringify(character).slice(1, -1)));
  if (documents.length > 5) paths.push(`+${documents.length - 5} more`);
  const detail = [
    `${requests} ${requests === 1 ? 'request' : 'requests'} to ${engine}`,
    `${documents.length} ${documents.length === 1 ? 'document' : 'documents'} · ${size} KB`,
    ...paths,
    '',
    `These documents are sent to ${engine} to extract claims. Code is not sent; the file list is.`
  ].join('\n');
  const approval = await vscode.window.showWarningMessage(`Extract claims using ${engine}?`, { modal: true, detail }, 'Extract');
  if (approval !== 'Extract') return;
  const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
    title: 'Extracting intent claims from docs', cancellable: true }, async (progress, token) => {
    // A ticking line shows the run is alive; the CLI gives no progress of its own.
    const startedAt = Date.now();
    const what = `${engine} is reading ${documents.length} ${documents.length === 1 ? 'document' : 'documents'} in the background`;
    const tick = () => progress.report({ message: `${what} · ${Math.round((Date.now() - startedAt) / 1000)} s (usually 1–3 min)` });
    tick();
    const ticker = setInterval(tick, 1000);
    const controller = new AbortController();
    const cancellation = token.onCancellationRequested(() => controller.abort());
    if (token.isCancellationRequested) controller.abort();
    try {
      return await extractClaims(root, { engine, executable, discovered, signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      clearInterval(ticker);
      cancellation.dispose();
    }
  });
  if (!result) return;
  // Open working-tree maps already watch the claims file and refresh on publication.
  const { report, skippedDocuments, failedDocuments } = result.generated;
  const details = [[report.dropped.length, 'dropped'], [report.downgraded, 'downgraded'], [report.unanchored, 'unanchored'],
    [report.duplicates, 'duplicates'], [report.capped, 'over the cap'], [skippedDocuments.length, 'documents skipped'],
    [failedDocuments.length, failedDocuments.length === 1 ? 'document failed' : 'documents failed']]
    .filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`);
  const summary = `Kept ${report.kept} of ${report.proposed} proposed intent claims`;
  vscode.window.showInformationMessage(`${summary}${details.length ? ` (${details.join(', ')})` : ''}.`);
}

async function selectExport(folder, title = 'Select a CodeBoarding analysis.json export') {
  const result = await vscode.window.showOpenDialog({
    defaultUri: folder && vscode.Uri.joinPath(folder.uri, '.codeboarding'),
    filters: { JSON: ['json'] },
    title,
    canSelectMany: false
  });
  return result?.[0]?.scheme === 'file' ? result[0].fsPath : undefined;
}

async function renderDocumentation() {
  const analysis = await selectExport(undefined, 'Select the CodeBoarding export to render');
  if (!analysis) return;
  const choices = [{ label: 'Markdown + Mermaid', format: 'md' }, { label: 'HTML', format: 'html' },
    { label: 'MDX', format: 'mdx' }, { label: 'reStructuredText', format: 'rst' }];
  const choice = await vscode.window.showQuickPick(choices, { title: 'Choose documentation format' });
  if (!choice) return;
  const selection = await vscode.window.showOpenDialog({ title: 'Choose a parent folder for a new documentation directory',
    canSelectFiles: false, canSelectFolders: true, canSelectMany: false });
  if (selection?.[0]?.scheme !== 'file') return;
  const executable = vscode.workspace.getConfiguration('architectureAssessment').get('codeboardingRenderExecutable');
  const rendered = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
    title: 'Rendering CodeBoarding documentation', cancellable: true }, async (_progress, cancellation) => {
    const controller = new AbortController();
    const listener = cancellation.onCancellationRequested(() => controller.abort());
    try {
      if (cancellation.isCancellationRequested) controller.abort();
      return await renderBoardingDocs(analysis, selection[0].fsPath, { format: choice.format, executable, signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return undefined;
    } finally {
      listener.dispose();
    }
  });
  if (rendered && await vscode.window.showInformationMessage('CodeBoarding documentation generated.', 'Open overview') === 'Open overview') {
    await vscode.window.showTextDocument(vscode.Uri.file(rendered.overview));
  }
}

async function openExportComparison() {
  const assets = await renderer(vscode);
  if (!assets) throw new Error('Comparing exports requires the installed CodeBoarding 0.14.3 renderer.');
  const baseline = await selectExport(undefined, 'Select the baseline CodeBoarding export');
  if (!baseline) return;
  const current = await selectExport(undefined, 'Select the current CodeBoarding export');
  if (!current) return;
  const panel = vscode.window.createWebviewPanel('architectureAssessmentExportComparison', 'Compare CodeBoarding Exports',
    vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [assets] });

  let busy = false;
  let disposed = false;
  const bridge = renderBridge(panel, vscode, { exportComparison: true, refresh });
  async function refresh() {
    if (busy || disposed) return;
    busy = true;
    try {
      await bridge.update('loading');
      const comparison = await readExportComparison(baseline, current);
      if (!disposed) await bridge.update('export-comparison', comparison);
    } catch (error) {
      if (!disposed) await bridge.update('error', error.message);
    } finally {
      busy = false;
    }
  }

  const receiver = panel.webview.onDidReceiveMessage(message => bridge.receive(message).catch(error => {
    if (!disposed) vscode.window.showErrorMessage('Alpha Architecture: ' + error.message);
  }));
  panel.onDidDispose(() => {
    disposed = true;
    receiver.dispose();
  });
  panel.webview.html = boardingPage(panel.webview, assets, vscode, { exportComparison: true });
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function openPanel(context, mode, selectedFolder, initialBase, initialComparison, initialFeature) {
  const folder = selectedFolder ?? await workspace();
  if (!folder) return;
  const root = await realpath(folder.uri.fsPath);
  let importFile = mode === 'import' ? await selectExport(folder) : undefined;
  if (mode === 'import' && !importFile) return;
  const rendererAssets = ['compare', 'generated', 'import'].includes(mode) ? await renderer(vscode) : undefined;
  const unified = mode === 'map';
  if (mode === 'compare' && !rendererAssets) throw new Error('Comparison requires installed CodeBoarding 0.14.3.');
  const { engine: askEngine } = await selectEngine(vscode, folder.uri);
  const title = { guide: 'Project Guide', assessment: 'Evidence and Requirements', review: 'Change Review' }[mode] ?? 'Alpha Architecture';
  const panel = vscode.window.createWebviewPanel('architectureAssessment', title,
    vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: rendererAssets ? [rendererAssets] : [
        vscode.Uri.joinPath(context.extensionUri, 'media'),
        vscode.Uri.joinPath(context.extensionUri, 'node_modules', 'cytoscape', 'dist'),
        vscode.Uri.joinPath(context.extensionUri, 'node_modules', 'elkjs', 'lib'),
        ...(unified ? [vscode.Uri.joinPath(context.extensionUri, 'src')] : [])
      ]
    });

  let base = typeof initialBase === 'string' && initialBase.trim() ? initialBase.trim() : undefined;
  let active;
  let current;
  let previousMapFingerprint;
  let reviewReady = false;
  let ready = false;
  let gitFocusReady = false;
  let scheduled;
  let officialRun;
  let agentRun;
  let systemRun;
  let harnessDraftOpen = false;
  let analysisDocument;
  let revealImport = false;
  let useUpstream = mode === 'generated';
  const bridge = rendererAssets && renderBridge(panel, vscode, { refresh, openSource, openDiff, compare, history,
    openMap: () => openPanel(context, 'map', folder),
    openGuide: () => openPanel(context, 'guide', folder),
    openPullRequests: () => openPullRequestDashboard(vscode, context),
    openHistory: () => openHistory(context, folder),
    openReview: () => openPanel(context, 'review', folder, base) });
  const gitTab = bridge ? undefined : createGitTab({ root, panel, vscode, folderUri: folder.uri,
    onShowArchitecture: showBranchArchitecture });

  function engineOptions() {
    const config = vscode.workspace.getConfiguration('architectureAssessment', folder.uri);
    return { pythonOptions: { pythonExecutable: config.get('pythonExecutable', '') } };
  }

  async function showBranchArchitecture(pair, options) {
    // The Git tab may have found the clone inside the opened folder; compare in that repository.
    const sides = await branchComparison(require('./git-tab.cjs').findRepository(root).root ?? root, pair, { ...engineOptions(), ...options });
    options.signal.throwIfAborted();
    if (unifiedTab) await unifiedTab.showComparison(sides, true);
    else await openPanel(context, 'map', folder, undefined, sides);
  }

  function update(type, value) {
    if (type === 'snapshot') projectTree.snapshotChanged();
    if (bridge) bridge.update(type, value);
    else {
      const snapshot = type === 'snapshot';
      panel.webview.postMessage({ type, ...(snapshot ? { snapshot: value, ...(revealImport && { revealImport }) }
        : type === 'error' ? { message: value } : {}) });
      if (snapshot) revealImport = false;
      if (ready && !gitFocusReady && (type === 'snapshot' || type === 'error')) {
        gitFocusReady = true;
        gitFocusChanged();
      }
    }
  }

  async function compare(selected) {
    let value = selected;
    if (value === undefined && mode === 'review') {
      const commits = await history(40);
      const choice = await vscode.window.showQuickPick([
        { label: 'Enter a branch, tag, or commit…' },
        { label: 'HEAD', description: 'Current commit', ref: 'HEAD' },
        ...commits.map(commit => ({ label: commit.message, description: commit.shortHash, ref: commit.hash }))
      ], { title: 'Choose a baseline for this review', matchOnDescription: true });
      if (!choice) return;
      value = choice.ref;
    }
    value ??= await vscode.window.showInputBox({ title: 'Compare workspace with a Git revision',
      value: base ?? 'HEAD', prompt: 'Enter a branch, tag, or commit SHA' });
    if (value?.trim()) {
      base = value.trim();
      refresh();
    }
  }

  async function history(limit) {
    const count = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
    const rows = await git(root, ['log', '-z', '-n', String(count), '--format=%H%x00%aI%x00%an%x00%s']).catch(() => '');
    const values = rows.split('\0');
    const commits = [];
    for (let i = 0; i + 3 < values.length; i += 4) {
      const [hash, date, author, message] = values.slice(i, i + 4);
      commits.push({ hash, shortHash: hash.slice(0, 7), date, author, message, hasAnalysis: true });
    }
    return commits;
  }

  async function generateOfficial() {
    if (officialRun) return;
    const worker = active;
    active = undefined;
    worker?.terminate();
    const controller = new AbortController();
    officialRun = controller;
    update('loading');
    const config = vscode.workspace.getConfiguration('architectureAssessment');
    const localModel = config.get('codeboardingLocalModel') || undefined;
    try {
      const result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: 'CodeBoarding analysis', cancellable: true
      }, async (progress, cancellation) => {
        const stop = cancellation.onCancellationRequested(() => controller.abort());
        try {
          if (!localModel) progress.report({ message: 'The configured model provider may receive source excerpts.' });
          return await runUpstream(root, {
            executable: config.get('codeboardingExecutable'),
            localModel,
            depthCap: config.get('codeboardingDepth'),
            signal: controller.signal,
            onOutput: message => progress.report({
              message: !localModel && message.startsWith('Running') ? message + ' The provider may receive source excerpts.' : message
            })
          });
        } finally {
          stop.dispose();
        }
      });
      if (officialRun !== controller) return;
      analysisDocument = result.analysis;
      officialRun = undefined;
      refresh();
    } catch (error) {
      if (officialRun === controller) update('error', error.message);
    } finally {
      if (officialRun === controller) officialRun = undefined;
    }
  }

  async function buildArchitecture() {
    if ((!unified && (!current || active)) || agentRun || systemBuilds.has(root)) return;
    if (!vscode.workspace.isTrusted) throw new Error('Trust the workspace before building its architecture map.');
    const controller = new AbortController();
    const title = current?.system ? 'Update architecture map' : 'Build architecture map';
    const config = vscode.workspace.getConfiguration('architectureAssessment', folder.uri);
    const { engine, executable: found } = await selectEngine(vscode, folder.uri);
    const executable = found ?? config.get(engine === 'claude' ? 'claudeExecutable' : 'codexExecutable', engine);
    systemRun = controller;
    systemBuilds.add(root);
    panel.webview.postMessage({ type: 'system-building', active: true });
    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title, cancellable: true
      }, async (progress, cancellation) => {
        const stop = cancellation.onCancellationRequested(() => controller.abort());
        try {
          if (cancellation.isCancellationRequested) controller.abort();
          progress.report({ message: 'Reading workspace structure' });
          await buildSystemModel(root, { engine, executable, signal: controller.signal,
            onConsent: async ({ requests, units }) => {
              const unitNames = units.slice(0, 8).map(unit => unit.name.replace(/[\u0000-\u001f\u007f]/g, ' '));
              if (units.length > 8) unitNames.push(`+${units.length - 8} more`);
              const detail = [
                `Engine: ${engine}`,
                `${requests} ${requests === 1 ? 'request' : 'requests'} · ${units.length} ${units.length === 1 ? 'unit' : 'units'}`,
                ...unitNames,
                '',
                requests ? `Document and code excerpts are sent to ${engine} when you choose Build.` : 'This build sends no requests.'
              ].join('\n');
              const build = { title: 'Build' };
              const local = { title: 'Build without AI' };
              const cancel = { title: 'Cancel', isCloseAffordance: true };
              const approval = await vscode.window.showWarningMessage(title, { modal: true, detail }, build, local, cancel);
              if (approval !== build && approval !== local) controller.abort();
              controller.signal.throwIfAborted();
              progress.report({ message: approval === build && requests ? 'Building with ' + engine : 'Saving architecture map' });
              return approval === build;
            }
          });
        } finally {
          stop.dispose();
        }
      });
      if (ready && !controller.signal.aborted) {
        refresh();
        await unifiedTab?.reload();
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      systemBuilds.delete(root);
      systemRun = undefined;
      if (ready) panel.webview.postMessage({ type: 'system-building', active: false });
    }
  }

  function refresh(regenerate = false) {
    if (officialRun) return;
    agentRun?.abort();
    if (useUpstream && (!analysisDocument || regenerate)) {
      generateOfficial();
      return;
    }
    active?.terminate();
    reviewReady = false;
    update('loading');
    const pythonExecutable = vscode.workspace.getConfiguration('architectureAssessment').get('pythonExecutable');
    const worker = new Worker(path.join(__dirname, 'worker.cjs'), { workerData: {
      root, includeMapState: !bridge && !importFile && !analysisDocument,
      options: { base, importFile, analysisDocument, pythonExecutable, fileCoverage: !!bridge,
        compareArchitecture: !!bridge && !!base && base !== 'HEAD', includeReview: mode === 'review' }
    } });
    active = worker;
    const timeout = setTimeout(() => {
      worker.terminate();
      complete({ error: 'Analysis exceeded 60 seconds. Try a smaller workspace folder.' });
    }, 60000);

    function complete({ result, error }) {
      clearTimeout(timeout);
      if (active !== worker) return;
      active = undefined;
      if (error) update('error', error);
      else {
        const selection = selectionOwners.get(root);
        if (result.intent && current?.intent && current.fingerprint !== result.fingerprint) {
          previousMapFingerprint = current.fingerprint;
        } else if (!result.intent || !current?.intent) {
          previousMapFingerprint = undefined;
        }
        if (current?.intent && selection?.panel === panel) {
          const payload = mapSelection(result, result.intent ? selection.ids : []);
          const previous = mapSelection(current, selection.ids);
          if (JSON.stringify(payload) !== JSON.stringify(previous)) {
            selection.ids = payload.nodes.map(node => node.id);
            if (!selection.ids.length) selectionOwners.delete(root);
            publishSelection(root, payload).catch(error => {
              if (ready) vscode.window.showErrorMessage('Alpha Architecture: ' + error.message);
            });
          }
        }
        current = result;
        reviewReady = !!result.review?.baseCommit;
        update('snapshot', result);
      }
    }
    worker.once('message', complete);
    worker.once('error', error => complete({ error: error.message }));
    worker.once('exit', () => complete({ error: 'Analysis worker closed before returning a result.' }));
  }

  const watched = bridge ? [VIEW, INTENT] : [VIEW, INTENT, CLAIMS, MODEL_PATH, STATE + '/turn-*.json'];
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '{' + watched.join(',') + '}'));
  const changed = () => {
    agentRun?.abort();
    clearTimeout(scheduled);
    if (ready && (!useUpstream || analysisDocument)) scheduled = setTimeout(refresh, 350);
  };
  watcher.onDidChange(changed);
  watcher.onDidCreate(changed);
  watcher.onDidDelete(changed);
  const gitFocusWatcher = gitTab && vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, GIT_FOCUS_FILE));
  const gitFocusChanged = () => {
    if (ready && gitFocusReady) gitTab.focus().catch(error => vscode.window.showErrorMessage('Alpha Architecture: ' + error.message));
  };
  gitFocusWatcher?.onDidCreate(gitFocusChanged);
  gitFocusWatcher?.onDidChange(gitFocusChanged);
  const unifiedTab = unified ? createUnifiedTab({ vscode, root, post: message => panel.webview.postMessage(message),
    engineOptions, initialComparison, isVisible: () => panel.visible, isBusy: () => codeboardingRuns.has(root),
    log: line => outputChannel(context).appendLine(`[${path.basename(root)}] ${line}`), globalState: context.globalState, workspaceState: context.workspaceState,
    storageDirectory: context.globalStorageUri?.fsPath,
    onTourSeen: () => Promise.allSettled([...unifiedTabs.keys()].map(tab => tab.notifyTourSeen())),
    onAnalyze: () => vscode.commands.executeCommand(ANALYZE_CODEBOARDING, folder),
    revealPanel: () => panel.reveal(panel.viewColumn, true) }) : undefined;
  const projectTree = createProjectTreeHost({ root, post: message => panel.webview.postMessage(message), snapshot: () => current,
    engine: async () => selectEngine(vscode, folder.uri),
    revealFolder: absolute => vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(absolute)) });
  if (unifiedTab) unifiedTabs.set(unifiedTab, { panel, root, isLocal: () => !importFile && unifiedTab.isLocal() });
  const saves = vscode.workspace.onDidSaveTextDocument(document => {
    if (document.uri.scheme !== 'file') return;
    const relative = path.relative(root, document.uri.fsPath);
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      changed();
      unifiedTab?.sourceChanged(relative.split(path.sep).join('/'));
    }
  });

  async function openSource(file, line, revealLine = true) {
    const target = await localFile(root, file);
    if (!target) {
      vscode.window.showWarningMessage('The source file is unavailable in this workspace.');
      return;
    }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    if (!revealLine) {
      await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside });
      return;
    }
    const index = Number.isSafeInteger(line) && line > 0 ? line - 1 : 0;
    if (index >= document.lineCount) {
      vscode.window.showWarningMessage('That source line is outside the current file. Refresh the map.');
      return;
    }
    const position = new vscode.Position(index, 0);
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside,
      selection: new vscode.Range(position, position) });
  }

  async function openDiff(file, line) {
    if (mode === 'review' && !reviewReady) return;
    const changes = current?.changes;
    const change = changes?.files.find(row => row.file === file);
    if (!change || !changes.commit) return openSource(file, line);
    const prior = await readBaselineText(root, changes.commit, file);
    if (prior === null && !['A', '?'].includes(change.status)) {
      vscode.window.showWarningMessage('The Git baseline has no readable text for this file.');
      return;
    }
    const target = change.status === 'D' ? null : await localFile(root, file);
    if (!target && change.status !== 'D') return openSource(file, line);
    if (historyDocuments.size > 30) {
      vscode.window.showWarningMessage('Close an architecture diff to open more historical files.');
      return;
    }
    const left = historyDocument(file, prior ?? '');
    const right = target ? vscode.Uri.file(target) : historyDocument(file, '');
    const title = path.basename(file) + ' (' + changes.commit.slice(0, 7) + ' ↔ Working Tree)';
    const options = { viewColumn: vscode.ViewColumn.Beside, preview: true };
    if (target && Number.isSafeInteger(line) && line > 0) {
      const position = new vscode.Position(line - 1, 0);
      options.selection = new vscode.Range(position, position);
    }
    try {
      await vscode.commands.executeCommand('vscode.diff', left, right, title, options);
    } catch (error) {
      historyDocuments.delete(left.query);
      if (!target) historyDocuments.delete(right.query);
      throw error;
    }
  }

  async function openBaselineSource(file, line) {
    if (!reviewReady || !current?.review?.dependencyChanges.some(edge =>
      edge.status === 'removed' && edge.evidence?.file === file && edge.evidence?.line === line)) return;
    const prior = await readBaselineText(root, current.review.baseCommit, file);
    if (prior === null) {
      vscode.window.showWarningMessage('The Git baseline has no readable text for this file.');
      return;
    }
    if (historyDocuments.size > 30) {
      vscode.window.showWarningMessage('Close an architecture diff to open more historical files.');
      return;
    }
    const uri = historyDocument(file, prior);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const index = Number.isSafeInteger(line) && line > 0 ? Math.min(line - 1, document.lineCount - 1) : 0;
      const position = new vscode.Position(index, 0);
      await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside,
        selection: new vscode.Range(position, position), preview: true });
    } catch (error) {
      historyDocuments.delete(uri.query);
      throw error;
    }
  }

  panel.webview.onDidReceiveMessage(async message => {
    try {
      if (bridge) {
        ready = true;
        await bridge.receive(message);
        return;
      }
      switch (message?.type) {
        case 'ready':
          ready = true;
          if (current) update('snapshot', current);
          else refresh();
          await unifiedTab?.receive({ type: 'unified-ready', tourSeen: message.unifiedTourSeen === true });
          if (initialFeature) {
            const target = initialFeature;
            initialFeature = undefined;
            panel.webview.postMessage({ type: 'unified-show-feature', ...target });
          }
          break;
        case 'unified-ready':
        case 'unified-tour-seen':
        case 'unified-open-code':
        case 'unified-open-doc':
        case 'unified-open-doc-structure':
        case 'unified-analyze':
        case 'unified-compare':
        case 'unified-swap':
        case 'unified-stop':
        case 'unified-anatomy-docs':
        case 'unified-explain':
        case 'unified-explain-cancel':
        case 'unified-journeys':
        case 'unified-view-state':
          await unifiedTab?.receive(message);
          break;
        case 'project-tree-request':
        case 'project-tree-rewrite':
        case 'project-tree-explain':
        case 'project-tree-stop':
        case 'project-tree-open':
          await projectTree.receive(message);
          break;
        case 'refresh':
          refresh(true);
          break;
        case 'local':
          useUpstream = false;
          analysisDocument = undefined;
          officialRun?.abort();
          officialRun = undefined;
          importFile = undefined;
          revealImport = false;
          await unifiedTab?.useLocal();
          refresh();
          break;
        case 'compare':
          await compare();
          break;
        case 'import': {
          const selected = await selectExport(folder);
          if (selected) {
            if (await unifiedTab?.importAnalysis(selected)) {
              if (importFile) {
                importFile = undefined;
                revealImport = false;
                refresh();
              }
              break;
            }
            useUpstream = false;
            analysisDocument = undefined;
            officialRun?.abort();
            officialRun = undefined;
            importFile = selected;
            revealImport = true;
            refresh();
          }
          break;
        }
        case 'open':
          await openSource(message.file, message.line);
          break;
        case 'open-code':
          if (message.commit !== undefined) await gitTab?.receive(message);
          else await openSource(message.path, message.line, message.line !== undefined);
          break;
        case 'build-system':
          await buildArchitecture();
          break;
        case 'map-selection': {
          if (!current?.intent || typeof message.fingerprint !== 'string' ||
              (current.fingerprint !== message.fingerprint && previousMapFingerprint !== message.fingerprint) ||
              !Array.isArray(message.ids) ||
              message.ids.some(id => typeof id !== 'string')) break;
          const payload = mapSelection(current, message.ids);
          if (message.fingerprint === current.fingerprint && message.ids.length && !payload.nodes.length) break;
          if (payload.nodes.length) selectionOwners.set(root, { panel, ids: payload.nodes.map(node => node.id) });
          else selectionOwners.delete(root);
          await publishSelection(root, payload);
          break;
        }
        case 'open-claim': {
          const claim = current?.intent?.groups?.flatMap(group => group.claims).find(item => item.id === message.id);
          if (claim?.doc) await openSource(claim.doc, claim.line, claim.line !== undefined);
          break;
        }
        case 'copy-fix-prompt': {
          const claim = current?.intent?.groups?.flatMap(group => group.claims).find(item => item.id === message.id);
          const prompt = claim && intentFixPrompt(claim, claim);
          if (prompt) {
            await vscode.env.clipboard.writeText(prompt);
            vscode.window.showInformationMessage('Fix prompt copied');
          }
          break;
        }
        case 'extract-claims':
          if (unifiedTab || current?.intent) await vscode.commands.executeCommand('architectureAssessment.extractClaims', folder);
          break;
        case 'diff':
          await openDiff(message.file, message.line);
          break;
        case 'open-review':
          await openPanel(context, 'review', folder, base);
          break;
        case 'open-history':
          await openHistory(context, folder);
          break;
        case 'explain': {
          if (!current || active || officialRun || agentRun || systemRun) break;
          const graph = current;
          const box = graph?.system?.nodes.find(node => node.id === message.id);
          if (!box) break;
          let api = vscode;
          if (box) {
            const file = box.code?.[0];
            const subject = (file && file !== box.title ? `${box.title} (${file})` : box.title).slice(0, 250);
            const value = `Explain ${subject}. What does it do, and how does it connect to the rest of the architecture? Cite relevant source locations.`;
            api = { ...vscode, window: {
              ...vscode.window, showInputBox: options => vscode.window.showInputBox({ ...options, value })
            } };
          }
          const choice = await selectEngine(vscode, folder.uri);
          const controller = new AbortController();
          agentRun = controller;
          try {
            const focus = await askArchitecture(api, graph, controller, undefined, undefined, undefined, choice);
            if (focus && !controller.signal.aborted && !active && graph.fingerprint === current?.fingerprint) {
              current = { ...current, focus };
              await panel.webview.postMessage({ type: 'agent-focus', focus });
            } else if (focus && !controller.signal.aborted) {
              vscode.window.showInformationMessage('The architecture changed during the run. Ask again to use the latest map.');
            }
          } finally {
            agentRun = undefined;
          }
          break;
        }
        case 'copy-review':
          if (reviewReady && current?.review) {
            await vscode.env.clipboard.writeText(reviewMarkdown(current.review));
            vscode.window.showInformationMessage('Copied the architecture review as Markdown.');
          }
          break;
        case 'open-baseline':
          await openBaselineSource(message.file, message.line);
          break;
        case 'copy': {
          if (useUpstream) {
            if (current) await vscode.env.clipboard.writeText(JSON.stringify(current, null, 2));
            break;
          }
          const cli = shellQuote(path.join(context.extensionPath, 'bin', 'assessment.cjs'));
          const project = shellQuote(root);
          const source = importFile ? ' --codeboarding ' + shellQuote(importFile) : '';
          const comparison = base ? ' --base ' + shellQuote(base) : '';
          const subject = await vscode.window.showInputBox({
            title: 'Focus an architecture investigation',
            prompt: 'Enter a question for your agent or leave it blank for general instructions',
            validateInput: value => value.length > 1000 ? 'Use 1000 characters or fewer.' : undefined
          });
          if (subject === undefined) break;
          await vscode.env.clipboard.writeText([
            'Investigate the current workspace and return an Alpha Architecture focus view.',
            subject && 'Question: ' + subject,
            'Read the current graph with: node ' + cli + ' snapshot ' + project + comparison + source,
            'Use existing node IDs from the snapshot. Cite source files and lines in your summary and label any inference.',
            'Write a temporary JSON object with version: 1, fingerprint from the snapshot, title, optional summary, and nodes (1 to 40 IDs). Pass it to:',
            'node ' + cli + ' focus ' + project + ' /path/to/temporary-focus.json' + source,
            'Do not modify application code or mark acceptance criteria as passed.'
          ].filter(Boolean).join('\n'));
          vscode.window.showInformationMessage('Copied investigation instructions for your coding agent.');
          break;
        }
        default:
          if (typeof message?.type === 'string' && message.type.startsWith('git-')) await gitTab?.receive(message);
      }
    } catch (error) {
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message);
    }
  });

  panel.onDidDispose(() => {
    gitTab?.dispose();
    unifiedTab?.dispose();
    projectTree.dispose();
    unifiedTabs.delete(unifiedTab);
    ready = false;
    if (selectionOwners.get(root)?.panel === panel) selectionOwners.delete(root);
    clearTimeout(scheduled);
    watcher.dispose();
    gitFocusWatcher?.dispose();
    saves.dispose();
    const worker = active;
    active = undefined;
    const controller = officialRun;
    officialRun = undefined;
    controller?.abort();
    agentRun?.abort();
    systemRun?.abort();
    worker?.terminate();
  });
  const startView = { guide: 'overview', assessment: 'assessment', review: 'review' }[mode] ?? 'architecture';
  panel.webview.html = rendererAssets ? boardingPage(panel.webview, rendererAssets, vscode) :
    page(panel.webview, context.extensionUri, startView, unified, askEngine);
  if (mode === 'compare' && !base) await compare();
}

const SERVER_CLI = path.join(__dirname, '..', 'bin', 'assessment.cjs');

// One action gives the user's coding agent the architecture MCP server for this project.
async function connectCodingAgent(context) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error('Open a folder first.');
  const root = folder.uri.fsPath;
  const cliPath = SERVER_CLI;
  const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
    title: 'Connecting your coding agent to the architecture map…' },
  () => agentLink.connectAgents({ root, cliPath }));
  if (result.connected.length) {
    await context.workspaceState.update(agentLink.STATE_KEY, agentLink.linkSignature({ cliPath }));
    const names = result.connected.map(agent => agentLink.NAMES[agent]).join(' and ');
    vscode.window.showInformationMessage(`Coding agent connected: ${names}. Start a new agent session to load the architecture tools.`);
  }
  for (const { agent, message, manual } of result.failed) {
    const choice = await vscode.window.showErrorMessage(`Could not connect ${agentLink.NAMES[agent]}: ${message}`, 'Copy command');
    if (choice === 'Copy command') await vscode.env.clipboard.writeText(manual);
  }
  if (!result.connected.length && !result.failed.length) {
    vscode.window.showWarningMessage('No coding agent CLI was found. Install Claude Code or Codex, then run "Connect Coding Agent".');
  }
}

function startAgentLink(context) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;
  const cliPath = SERVER_CLI;
  Promise.resolve().then(() => agentLink.ensureAgentLink(context, { root: folder.uri.fsPath, cliPath }))
    .then(result => {
      if (!result?.failed?.length) return;
      // A silent reconnect that fails must not leave the agent pointing at a removed extension folder unnoticed.
      vscode.window.showWarningMessage('Alpha Architecture could not reconnect your coding agent after an update: ' +
        result.failed.map(item => item.message).join('; '), 'Connect Coding Agent')
        .then(choice => choice && connectCodingAgent(context)).catch(() => {});
    })
    .then(() => agentLink.offerAgentLink(context, {
      ask: (message, ...actions) => vscode.window.showInformationMessage(message, ...actions),
      connect: () => connectCodingAgent(context)
    }))
    .catch(error => console.error('Alpha Architecture: agent link', error));
}

async function showFeaturesThroughFunction(context) {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document?.uri?.scheme !== 'file') {
    vscode.window.showInformationMessage('Alpha Architecture: Open a source file and place the cursor inside a function first.');
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri) ?? await workspace();
  if (!folder) return;
  const root = await realpath(folder.uri.fsPath);
  const filePath = await realpath(editor.document.uri.fsPath);
  const relFile = path.relative(root, filePath).split(path.sep).join('/');
  if (!relFile || relFile.startsWith('..')) {
    vscode.window.showInformationMessage('Alpha Architecture: The active file is outside the workspace folder.');
    return;
  }
  const line = (editor.selection?.active?.line ?? 0) + 1;
  const existing = [...unifiedTabs.values()].find(entry => entry.root === root && entry.isLocal());
  if (existing) {
    existing.panel.reveal();
    existing.panel.webview.postMessage({ type: 'unified-show-feature', file: relFile, line });
    return;
  }
  await openPanel(context, 'map', folder, undefined, undefined, { file: relFile, line });
}

function activateFull(context) {
  function register(name, mode) {
    return vscode.commands.registerCommand(name, () => openPanel(context, mode).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message)));
  }
  // One visible entry point: a new user should not need to know command names.
  const entry = vscode.window.createStatusBarItem?.(vscode.StatusBarAlignment?.Left, 100);
  if (entry) {
    entry.text = '$(type-hierarchy) Architecture';
    entry.tooltip = 'Open the architecture map';
    entry.command = 'architectureAssessment.open';
    entry.show();
    context.subscriptions.push(entry);
  }
  const output = () => outputChannel(context);
  startAgentLink(context);
  context.subscriptions.push(
    { dispose() { for (const controller of codeboardingRuns.values()) controller.abort(); } },
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
      provideTextDocumentContent: uri => historyDocuments.get(uri.query) ?? ''
    }),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === DIFF_SCHEME) historyDocuments.delete(document.uri.query);
    }),
    register('architectureAssessment.open', 'map'),
    register('architectureAssessment.openAssessment', 'assessment'),
    register('architectureAssessment.openProjectGuide', 'guide'),
    vscode.commands.registerCommand('architectureAssessment.connectAgent', () => connectCodingAgent(context).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    vscode.commands.registerCommand('architectureAssessment.extractClaims', folder => extractWorkspaceClaims(folder).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    vscode.commands.registerCommand('architectureAssessment.openHistory', () => openHistory(context).catch(error =>
      vscode.window.showErrorMessage('Architecture History: ' + error.message))),
    vscode.commands.registerCommand('architectureAssessment.openPullRequests', () => openPullRequestDashboard(vscode, context).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    vscode.commands.registerCommand('architectureAssessment.openReview', ref => openPanel(context, 'review', undefined, ref).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    register('architectureAssessment.generateCodeBoarding', 'generated'),
    vscode.commands.registerCommand(ANALYZE_CODEBOARDING, folder => analyzeCodeBoarding(context, folder, output).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    register('architectureAssessment.compare', 'compare'),
    register('architectureAssessment.importCodeBoarding', 'import'),
    vscode.commands.registerCommand('architectureAssessment.renderCodeBoardingDocs', () => renderDocumentation().catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    vscode.commands.registerCommand('architectureAssessment.compareCodeBoardingExports', () => openExportComparison().catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message))),
    vscode.commands.registerCommand('architectureAssessment.showFeaturesThroughFunction', () => showFeaturesThroughFunction(context).catch(error =>
      vscode.window.showErrorMessage('Alpha Architecture: ' + error.message)))
  );
}

// Restricted Mode: the map runs local analysis tools, so only a hint is offered until the folder is trusted.
function activate(context) {
  if (vscode.workspace.isTrusted !== false) return activateFull(context);
  const disposables = [];
  const item = vscode.window.createStatusBarItem?.(vscode.StatusBarAlignment?.Left, 100);
  if (item) {
    item.text = '$(shield) Architecture: trust this folder';
    item.tooltip = 'The architecture map runs local analysis tools, so it needs a trusted folder. Select to manage workspace trust.';
    item.command = 'workbench.trust.manage';
    item.show();
    disposables.push(item);
  }
  const commands = require('../package.json').contributes?.commands ?? [];
  for (const { command } of commands) {
    disposables.push(vscode.commands.registerCommand(command, () => vscode.commands.executeCommand('workbench.trust.manage')));
  }
  const grant = vscode.workspace.onDidGrantWorkspaceTrust?.(() => {
    grant.dispose();
    for (const disposable of disposables.splice(0)) disposable.dispose();
    activateFull(context);
  });
  context.subscriptions.push(...disposables, grant ?? { dispose() {} });
}

module.exports = { activate, page };
