const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { historyRefs, historyCommits, localGit } = require('./architecture-history.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { askArchitecture, draftArchitecture, openCodexSidebar } = require('./codex-view.cjs');
const { HISTORY_VIEW, historyFingerprint, historyFocus } = require('./visual-focus.cjs');
const { buildHistoryPatch } = require('./history-patch.cjs');
const { selectEngine } = require('./engine-select.cjs');

const DIFF_SCHEME = 'architecture-assessment-git';
const historyDocuments = new Map();

function historyDocument(vscode, file, content) {
  if (historyDocuments.size >= 60) throw new Error('Close a historical editor before opening more revisions.');
  const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: '/' + file, query: randomUUID() });
  historyDocuments.set(uri.query, content);
  return uri;
}

function historyPage(webview, extensionUri, vscode, engine = 'codex') {
  const resource = (...parts) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline';">
<title>Architecture History</title>
<link rel="stylesheet" href="${resource('media', 'map.css')}">
<link rel="stylesheet" href="${resource('media', 'history.css')}">
</head>
<body>
<main id="app" data-engine="${engine === 'claude' ? 'claude' : 'codex'}"></main>
<script src="${resource('node_modules', 'cytoscape', 'dist', 'cytoscape.min.js')}"></script>
<script src="${resource('media', 'markdown.js')}"></script>
<script src="${resource('media', 'history.js')}"></script>
</body>
</html>`;
}

function analyzeFrame(root, head, base, mode, pythonOptions) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'history-worker.cjs'), { workerData: { root, head, base, mode, pythonOptions } });
    worker.once('message', ({ result, error }) => error ? reject(new Error(error)) : resolve(result));
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('The history worker closed before returning a frame.')));
  });
}

// One History panel per workspace root: opening it again reveals the existing panel instead of a duplicate.
const openHistoryPanels = new Map();

function openHistoryPanel(vscode, context, root, historyDocument, options = {}) {
  const existing = openHistoryPanels.get(root);
  if (existing) {
    existing.reveal?.();
    return existing;
  }
  const panel = createHistoryPanel(vscode, context, root, historyDocument, options);
  openHistoryPanels.set(root, panel);
  panel.onDidDispose(() => { if (openHistoryPanels.get(root) === panel) openHistoryPanels.delete(root); });
  return panel;
}

function createHistoryPanel(vscode, context, root, historyDocument, { showArchitecture } = {}) {
  const panel = vscode.window.createWebviewPanel('architectureAssessmentHistory', 'Architecture History', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media'),
      vscode.Uri.joinPath(context.extensionUri, 'node_modules', 'cytoscape', 'dist')]
  });
  let version = 0;
  let refs = [];
  let timeline;
  let frame;
  let pending;
  let analyzing = false;
  let disposed = false;
  let agentRun;
  let expanding;
  let draftOpen = false;
  let focusRequest = 0;
  const frames = new Map();
  const post = (type, fields) => { if (!disposed) void panel.webview.postMessage({ type, ...fields }); };
  const readSource = (sha, file) => readBaselineText(root, sha, file, { exactLocal: true });

  async function loadHarnessAnswer(announce = false) {
    const selected = frame;
    if (!selected) return;
    const active = ++focusRequest;
    try {
      const focus = await historyFocus(root, selected);
      if (active !== focusRequest || frame !== selected || disposed) return;
      if (focus) post('agent-focus', { focus, source: 'harness' });
      else {
        post('agent-focus-clear', { source: 'harness' });
        if (announce) post('error', { scope: 'agent', message: 'No published coding-agent answer matches this revision and comparison.' });
      }
    } catch (error) {
      if (active !== focusRequest || frame !== selected || disposed) return;
      post('agent-focus-clear', { source: 'harness' });
      if (announce) post('error', { scope: 'agent', message: error.message });
    }
  }

  // Opens the Architecture tab comparing the selected commit with the checked-out HEAD commit (the Git tab's
  // two-commit flow). An uncommitted working tree is not part of that comparison. At HEAD itself the commit is
  // compared with its first parent so the map shows what the commit changed.
  async function openInMap() {
    const selected = frame;
    const commit = selected?.history?.head;
    if (!showArchitecture || !commit) return;
    try {
      if (vscode.workspace.isTrusted === false) throw new Error('Trust this workspace before running CodeBoarding analysis.');
      const head = (await localGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
      let base = commit;
      let headLabel = 'HEAD · ' + head.slice(0, 7);
      let baseLabel = 'Commit · ' + commit.slice(0, 7);
      let target = head;
      if (head === commit) {
        const parent = (selected.history.base ?? '').trim();
        if (!parent) throw new Error('This commit has no parent to compare with.');
        base = parent;
        baseLabel = 'Parent · ' + parent.slice(0, 7);
        headLabel = 'Commit · ' + commit.slice(0, 7);
      }
      const controller = new AbortController();
      await vscode.window.withProgress({ title: 'Comparing a commit on the architecture map',
        location: vscode.ProgressLocation.Notification, cancellable: true }, async (progress, token) => {
        const registration = token.onCancellationRequested(() => controller.abort());
        try {
          await showArchitecture({ base, head: target, baseLabel, headLabel },
            { signal: controller.signal, onProgress: text => progress.report({ message: text }) });
        } finally {
          registration.dispose();
        }
      });
    } catch (error) {
      if (!disposed) post('error', { scope: 'agent', message: error.message });
    }
  }

  async function draftInHarness(nodeIds) {
    const selected = frame;
    if (!selected || draftOpen) return;
    if (selected.history.comparison === 'unavailable') {
      post('error', { scope: 'agent', message: 'Select a revision with an available comparison before drafting for the coding agent.' });
      return;
    }
    draftOpen = true;
    const isCurrent = () => !disposed && frame === selected;
    try {
      await draftArchitecture(vscode, { ...selected, fingerprint: historyFingerprint(selected) }, {
        root, cliPath: path.join(context.extensionPath, 'bin', 'assessment.cjs'),
        nodeIds: Array.isArray(nodeIds) ? nodeIds : [], storageDirectory: context.globalStorageUri.fsPath, isCurrent
      });
    } catch (error) {
      if (isCurrent()) post('error', { scope: 'agent', message: error.message });
    } finally {
      draftOpen = false;
    }
  }

  async function processFrames() {
    if (analyzing) return;
    analyzing = true;
    try {
      while (pending && !disposed) {
        const request = pending;
        pending = undefined;
        try {
          const pythonExecutable = vscode.workspace.getConfiguration('architectureAssessment').get('pythonExecutable');
          const key = JSON.stringify([request.head, request.base, request.mode, pythonExecutable]);
          const cached = frames.get(key);
          const raw = cached ?? await analyzeFrame(root, request.head, request.base, request.mode, { pythonExecutable });
          if (request.version !== version || disposed) continue;
          frames.delete(key);
          frames.set(key, raw);
          if (frames.size > 6) frames.delete(frames.keys().next().value);
          const data = { ...raw };
          if (request.unavailable) {
            data.history = { ...data.history, base: null, comparison: 'unavailable' };
            data.changes = { ...data.changes, base: 'Branch point unavailable', commit: undefined, files: [] };
            data.review = { ...data.review, topologyCompared: false, topologyNotice: 'Git could not determine the branch point.' };
          }
          if (request.defaultBranch) data.history = { ...data.history, comparison: 'default-branch' };
          if (request.integrated) data.history = { ...data.history, comparison: 'integrated' };
          frame = data;
          // Historical graphs include their baseline for analysis, but the UI
          // needs only the compact change report and the selected graph.
          const { baseline, ...visible } = data;
          post('frame', { data: { ...visible, history: { ...data.history, aggregate: request.aggregate } } });
          void loadHarnessAnswer();
        } catch (error) {
          if (request.version === version) post('error', { scope: 'frame', message: error.message });
        }
      }
    } finally {
      analyzing = false;
    }
  }

  function selectFrame(sha, parent) {
    if (!timeline) return;
    const commit = timeline.commits.find(entry => entry.sha === sha);
    if (sha !== null && !commit) return;
    if (parent !== undefined && (!commit || !commit.parents.includes(parent))) return;
    ++version;
    agentRun?.abort();
    frame = undefined;
    post('loading', { scope: 'frame' });
    pending = { version, head: sha ?? timeline.head, base: sha === null ? (timeline.branchBase ?? timeline.head) : parent,
      mode: parent === undefined ? undefined : 'parent',
      aggregate: sha === null, unavailable: sha === null && timeline.branchBaseStatus === 'unavailable',
      defaultBranch: sha === null && timeline.branchBaseStatus === 'default-branch',
      integrated: sha === null && timeline.branchBaseStatus === 'integrated' };
    void processFrames();
  }

  async function loadOlder() {
    const selected = timeline;
    if (!selected?.truncated || selected.limit >= 500 || expanding === selected) return;
    expanding = selected;
    post('older-loading');
    try {
      const data = await historyCommits(root, selected.ref, { limit: Math.min(500, selected.limit + 100) });
      if (timeline !== selected || disposed) return;
      if (data.head !== selected.head) throw new Error('The branch moved while loading older commits. Refresh Git history to see its new tip.');
      timeline = data;
      post('commits', { data: { ...data, preserveSelection: true } });
    } catch (error) {
      if (timeline === selected) post('error', { scope: 'older', message: error.message });
    } finally {
      if (expanding === selected) expanding = undefined;
    }
  }

  async function selectBranch(ref) {
    if (!refs.some(row => row.ref === ref)) return;
    const active = ++version;
    agentRun?.abort();
    timeline = undefined;
    frame = undefined;
    pending = undefined;
    post('loading', { scope: 'branch' });
    try {
      const data = await historyCommits(root, ref);
      if (active !== version || disposed) return;
      timeline = data;
      post('commits', { data });
      selectFrame(null);
    } catch (error) {
      if (active === version) post('error', { scope: 'branch', message: error.message });
    }
  }

  const receive = panel.webview.onDidReceiveMessage(async message => {
    if (message?.type === 'ready') {
      const active = ++version;
      const prior = timeline?.ref;
      frame = undefined;
      timeline = undefined;
      pending = undefined;
      frames.clear();
      agentRun?.abort();
      post('loading', { scope: 'branch' });
      try {
        const data = await historyRefs(root);
        if (active !== version || disposed) return;
        refs = data.refs;
        const initial = refs.some(row => row.ref === prior) ? prior : refs.find(row => row.current)?.ref ?? data.defaultRef;
        post('refs', { data: { ...data, defaultRef: initial } });
        if (initial) await selectBranch(initial);
      } catch (error) {
        if (active === version) post('error', { scope: 'branch', message: error.message });
      }
      return;
    }
    if (message?.type === 'branch') return selectBranch(message.ref);
    if (message?.type === 'commit') return selectFrame(message.sha, message.parent);
    if (message?.type === 'older') return loadOlder();
    if (message?.type === 'open-in-map') return openInMap();
    if (message?.type === 'draft-in-harness') return draftInHarness(message.nodeIds);
    if (message?.type === 'import-harness-answer') return loadHarnessAnswer(true);
    if (message?.type === 'open-codex-sidebar') {
      await openCodexSidebar(vscode).catch(error => vscode.window.showWarningMessage('Codex sidebar: ' + error.message));
      return;
    }
    if (message?.type === 'preview-change' && frame) {
      const selected = frame;
      const requestId = message.requestId;
      if (!Number.isSafeInteger(requestId) || requestId < 0) return;
      try {
        const preview = await buildHistoryPatch(root, selected, message.file, message.symbolId);
        if (frame === selected) post('change-preview', { requestId, preview });
      } catch (error) {
        if (frame === selected) post('change-preview', { requestId, error: error.message });
      }
      return;
    }
    if (['ask-codex', 'explain-change', 'continue-codex'].includes(message?.type) && frame && !agentRun) {
      const selected = frame;
      const controller = new AbortController();
      agentRun = controller;
      try {
        const resumed = message.type === 'continue-codex';
        const withPreview = message.type === 'explain-change' || (resumed && message.file !== undefined);
        const preview = withPreview ? await buildHistoryPatch(root, selected, message.file, message.symbolId) : undefined;
        if (frame !== selected || controller.signal.aborted) return;
        if (preview && !preview.hunks.some(hunk => hunk.lines.some(line => line.kind !== 'context'))) throw new Error('This selection has no text changes available for explanation.');
        const choice = await selectEngine(vscode, vscode.Uri.file(root));
        if (choice.engine === 'claude' && resumed) return;
        const focus = await askArchitecture(vscode, selected, controller, () => post('agent-loading'), preview, resumed ? root : undefined, choice);
        if (frame === selected && focus) post('agent-focus', { focus, source: resumed ? 'session' : undefined });
      } catch (error) {
        if (frame === selected) post('error', { scope: 'agent', message: error.message });
      } finally {
        agentRun = undefined;
        if (frame === selected) post('agent-settled');
      }
      return;
    }
    if (!frame || !['source', 'diff'].includes(message?.type)) return;
    const selected = frame;
    const { head, base } = selected.history;
    const { file, line } = message;
    const change = selected.changes.files.find(entry => entry.file === file);
    const short = sha => sha?.slice(0, 7) ?? 'Empty tree';
    const range = index => new vscode.Range(new vscode.Position(index, 0), new vscode.Position(index, 0));
    try {
      if (message.type === 'diff' && change) {
        const [before, after] = await Promise.all([
          !base || change.status === 'A' ? '' : readSource(base, file),
          change.status === 'D' ? '' : readSource(head, file)
        ]);
        if (before === null || after === null) throw new Error('A revision of this path is binary or unavailable as text.');
        if (frame !== selected || disposed) return;
        await vscode.commands.executeCommand('vscode.diff', historyDocument(file, before), historyDocument(file, after),
          `${path.basename(file)} (${short(base)} ↔ ${short(head)})`, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      } else if (message.type === 'source') {
        const prior = message.side === 'baseline';
        const nodes = prior ? selected.baseline?.nodes : selected.nodes;
        if (!nodes?.some(node => node.file === file)) return;
        const sha = prior ? base : head;
        const text = await readSource(sha, file);
        if (text === null) throw new Error('Historical source is unavailable as text.');
        if (frame !== selected || disposed) return;
        const document = await vscode.workspace.openTextDocument(historyDocument(file, text));
        if (frame !== selected || disposed) return;
        const index = Number.isSafeInteger(line) && line > 0 ? Math.min(line - 1, document.lineCount - 1) : 0;
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true, selection: range(index) });
      }
    } catch (error) {
      if (frame === selected && !disposed) void vscode.window.showWarningMessage('Architecture History: ' + error.message);
    }
  });
  const watch = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, HISTORY_VIEW));
  watch.onDidCreate(() => void loadHarnessAnswer());
  watch.onDidChange(() => void loadHarnessAnswer());
  watch.onDidDelete(() => void loadHarnessAnswer());
  panel.onDidDispose(() => { disposed = true; pending = undefined; agentRun?.abort(); receive.dispose(); watch.dispose(); });
  selectEngine(vscode, vscode.Uri.file(root)).catch(() => ({ engine: 'codex' })).then(({ engine }) => {
    if (!disposed) panel.webview.html = historyPage(panel.webview, context.extensionUri, vscode, engine);
  });
  return panel;
}

module.exports = { openHistoryPanel, historyDocument, historyDocuments, DIFF_SCHEME };
