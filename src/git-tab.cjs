'use strict';

const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { GIT_OPTIONS, localGit } = require('./architecture-history.cjs');
const { resolveTarget, assertKnownRef, branchOverview, compareRefs, mergeBase } = require('./branch-overview.cjs');
const { modelAt } = require('./model-at.cjs');
const { FILE_LIMIT, changedFilesFromNameStatus, claimStrength, testOnlyEdge } = require('./model-diff.cjs');
const { loadModel } = require('./system-model.cjs');
const { composeUnified } = require('./unified-model.cjs');
const { createBoxResolver } = require('./unified-boxes.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { historyDocument, historyDocuments } = require('./history-view.cjs');
const { selectEngine } = require('./engine-select.cjs');
const { summariseWithEngine, readAgentSummary, GIT_FOCUS_FILE, readBranchArtifact, SHA } = require('./branch-summary.cjs');
const { readGraph } = require('./git-graph.cjs');
const { runEngine } = require('./extract.cjs');
const { runForecast, readForecast } = require('./forecast.cjs');
const { fileClass } = require('./forecast-input.cjs');
const { forecastSchema } = require('./forecast-llm.cjs');

// The unified map of the working tree, as the Architecture tab shows it. Undefined when it cannot be built.
async function unifiedBoxResolver(root, model) {
  try {
    const { loadAnalysis } = require('./unified-tab.cjs');
    const analysis = await loadAnalysis(root);
    const stored = await loadModel(root);
    if (!analysis) return undefined;
    return createBoxResolver(composeUnified({ model: stored ?? model, analysis }));
  } catch {
    return undefined;
  }
}

async function overview(root, signal) {
  const target = await resolveTarget(root);
  signal.throwIfAborted();
  const model = await loadModel(root) ?? await modelAt(root, target.commit);
  signal.throwIfAborted();
  const boxResolver = await unifiedBoxResolver(root, model);
  signal.throwIfAborted();
  const result = await branchOverview(root, { target: target.ref, model, boxResolver });
  signal.throwIfAborted();
  if (result.branches.some(branch => !branch.lastCommit)) {
    const dates = await localGit(root, ['for-each-ref', '--format=%(objectname)%00%(committerdate:iso-strict)',
      'refs/heads', 'refs/remotes'], { signal });
    const byCommit = new Map(dates.trimEnd().split('\n').map(line => line.split('\0')));
    const staleBefore = Date.now() - 14 * 24 * 60 * 60 * 1000;
    for (const branch of result.branches) {
      branch.lastCommit ||= byCommit.get(branch.head) || null;
      branch.stale = Date.parse(branch.lastCommit) < staleBefore;
    }
  }
  const packageTitles = Object.fromEntries(model.nodes.map(node => [node.id, node.title]));
  return { ...result, boxView: boxResolver ? 'map' : 'package', boxTitles: { ...packageTitles, ...result.mapTitles } };
}

async function comparisonFiles(root, { base, head, diff }, signal) {
  const mapped = new Map(diff.boxes.flatMap(box => box.files.map(file => [file.path, file])));
  if (mapped.size === diff.summary.counts.files && mapped.size <= FILE_LIMIT) return [...mapped.values()];
  const args = ['-M', '-z', '--no-ext-diff', '--no-textconv', '--relative', base, head, '--'];
  const options = { maxBuffer: 64 * 1024 * 1024, signal };
  const [names, numstat] = await Promise.all([
    localGit(root, ['diff', '--name-status', ...args], options),
    localGit(root, ['diff', '--numstat', ...args], options)
  ]);
  // The semantic diff owns mapped files. Keep the same display limit for files outside its boxes.
  const stats = new Map();
  const fields = numstat.split('\0');
  for (let i = 0; i < fields.length - 1; i++) {
    const [, add, del, file] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    stats.set(file || fields[i += 2], { add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) });
  }
  return changedFilesFromNameStatus(names).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .slice(0, FILE_LIMIT).map(file => mapped.get(file.path) ?? { ...file, ...stats.get(file.path) });
}

async function compare(root, message, signal) {
  const { branch, other, mode, focus } = message;
  await Promise.all([branch, other, message.target].filter(ref => ref !== undefined).map(ref => assertKnownRef(root, ref)));
  const target = message.target ?? (other === undefined ? (await resolveTarget(root)).ref : undefined);
  signal.throwIfAborted();
  const result = await compareRefs(root, { target, branch, other, mode });
  signal.throwIfAborted();
  if (focus && (result.base !== focus.base || result.head !== focus.head || !result.diff.boxes.some(box => box.id === focus.id))) {
    throw new Error('The Git comparison has changed. Ask the agent to compare the current branches again.');
  }
  const [before, model, files, counts] = await Promise.all([
    modelAt(root, result.base), modelAt(root, result.head), comparisonFiles(root, result, signal),
    localGit(root, ['rev-list', '--left-right', '--count', `${result.fork}...${result.head}`], { signal })
  ]);
  // The left side's boxes, kept small: the side-by-side panes need titles and the tree, not code lists.
  const baseNodes = before.nodes.map(({ id, title, role, kind, level, children }) => ({ id, title, role, kind, level, children }));
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
  signal.throwIfAborted();
  const headIds = new Set(model.nodes.map(node => node.id));
  const parents = new Map(before.nodes.flatMap(node => node.children.map(id => [id, node.id])));
  const ghostNodes = before.nodes.filter(node => !headIds.has(node.id)).map(node => ({ ...node, parent: parents.get(node.id) }));
  const boxes = Object.fromEntries(result.diff.boxes.filter(box => box.status !== 'unchanged').map(box => {
    const { mark, text } = claimStrength(box);
    return [box.id, { status: mark === 'hatched' ? 'unanalysed' : box.status, text, kinds: box.kinds, testsOnly: box.testsOnly }];
  }));
  const productionMap = { ...model, edges: model.edges.filter(edge => !testOnlyEdge(edge)) };
  const baseEdges = (before.edges ?? []).filter(edge => !testOnlyEdge(edge)).map(({ from, to, kind, label }) => ({ from, to, kind, label }));
  return { ...result, target, branch, other, ahead, behind, baseNodes, baseEdges, model: productionMap, files, ghostNodes, overlay: { boxes, flows: result.diff.flows } };
}

async function runRead(root, message, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { gitTab: true, root, message } });
    const cancel = () => {
      // Let the current history stage release its subprocesses and finish atomic cache writes.
      worker.postMessage('cancel');
      reject(signal.reason);
    };
    let response;
    let failure;
    worker.once('message', result => { response = result; });
    worker.once('error', error => { failure = error; });
    worker.once('exit', () => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) return;
      if (failure) reject(failure);
      else if (!response || response.error) reject(new Error(response?.error || 'Git analysis ended before returning a result.'));
      else resolve(response.data);
    });
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function runWorker() {
  const { root, message } = workerData;
  const controller = new AbortController();
  const { signal } = controller;
  parentPort.once('message', () => controller.abort());
  try {
    const data = await (message.type === 'git-compare' ? compare(root, message, signal) : overview(root, signal));
    if (!signal.aborted) parentPort.postMessage({ data });
  } catch (failure) {
    if (!signal.aborted) parentPort.postMessage({ error: failure.message });
  } finally {
    parentPort.close();
  }
}

function selectedFiles(result) {
  const head = new Set(result.model.nodes.flatMap(node => node.code));
  const base = new Set(result.ghostNodes.flatMap(node => node.code));
  for (const { evidence } of result.model.edges) {
    for (const site of evidence ?? []) head.add(site.file);
  }
  for (const { evidence } of result.diff.flows) {
    for (const [paths, sites] of [[base, evidence.base], [head, evidence.head]]) {
      for (const site of sites) paths.add(site.file);
    }
  }
  for (const box of result.diff.boxes) {
    for (const fact of box.facts.added) head.add(fact.file);
    for (const fact of box.facts.removed) base.add(fact.file);
  }
  return { head, base };
}

// The Git repository for an opened folder: the folder or one of its parents, else the only repository directly inside it
// (people often open the folder that holds their clone). `nested` lists the repositories found when there are several.
function findRepository(folder) {
  const fs = require('node:fs');
  const path = require('node:path');
  for (let at = folder; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return { root: folder };
    if (path.dirname(at) === at) break;
  }
  let nested = [];
  try {
    nested = fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(folder, entry.name, '.git')))
      .map(entry => path.join(folder, entry.name));
  } catch {}
  return nested.length === 1 ? { root: nested[0], inside: path.basename(nested[0]) } : { root: undefined, nested };
}

// Git's own "not a git repository" error, said so a person can act on it.
function notRepositoryMessage(folder, nested = []) {
  const path = require('node:path');
  return `${path.basename(folder)} is not a Git repository, so there are no branches to show. ` +
    (nested.length ? `Open one of these cloned folders instead: ${nested.map(item => path.basename(item)).join(', ')}.`
      : 'Open the folder you cloned with "git clone" (a ZIP download has no Git history), or run "git init" here.');
}

function createGitTab({ root, panel, vscode, folderUri, onShowArchitecture }) {
  const opened = root;
  const repository = findRepository(opened);
  root = repository.root ?? opened;
  let lastCompare;
  let active;
  let summaryRun;
  let forecastRun;
  let seenFocus;
  let disposed = false;
  const post = (type, fields) => { if (!disposed) void panel.webview.postMessage({ type, ...fields }); };
  const error = (operation, failure) => post('git-error', { operation,
    message: /not a git repository/i.test(failure?.message ?? '') ? notRepositoryMessage(opened, repository.nested) : failure.message });

  const summaryOptions = () => selectEngine(vscode, folderUri);

  async function runSummary(message) {
    const selected = lastCompare;
    if (summaryRun || !selected || selected.base !== message.base || selected.head !== message.head) return;
    const controller = new AbortController();
    const { signal } = controller;
    summaryRun = controller;
    const compare = selected.data;
    const isCurrent = () => !disposed && !signal.aborted && lastCompare === selected;
    const status = (state, extra = {}) => {
      if (isCurrent()) post('git-summary-status', { state, base: compare.base, head: compare.head, runId: message.runId, ...extra });
    };
    try {
      if (vscode.workspace.isTrusted === false) throw new Error('Trust this workspace before summarising branches.');
      const { engine, executable } = await summaryOptions();
      if (!isCurrent()) return;
      if (!executable) throw new Error('Install or sign in to the Codex or Claude CLI to summarise.');
      const log = await localGit(root, ['log', '-50', '-z', '--encoding=UTF-8', '--no-color', '--no-notes',
        '--no-show-signature', '--no-decorate',
        // Tips compare the two branches as they are: the left side's own commits count too, marked < (left) or > (right).
        ...(compare.mode === 'tips' ? ['--left-right', '--format=%m %s'] : ['--format=%s']),
        `${compare.base}${compare.mode === 'tips' ? '...' : '..'}${compare.head}`, '--'], { signal });
      const result = await summariseWithEngine(compare, { engine, executable, root, signal, commits: log.split('\0').filter(Boolean),
        includeCode: message.includeCode === true,
        onConsent: async ({ engine, bytes, includesCode }) => {
          const detail = [`Engine: ${engine}`, `Request size: ${bytes.toLocaleString()} bytes`,
            `Includes code excerpts: ${includesCode ? 'Yes' : 'No'}`].join('\n');
          const answer = await vscode.window.showWarningMessage('Summarise this branch?', { modal: true, detail }, 'Summarise');
          if (answer !== 'Summarise' || !isCurrent()) return false;
          status('running', { agent: `${engine === 'codex' ? 'Codex' : 'Claude'} CLI`, startedAt: Date.now() });
          return true;
        }
      });
      if (result) status('ready', result);
      else status('idle');
    } catch (failure) {
      status('error', { message: failure.message });
    } finally {
      if (summaryRun === controller) summaryRun = undefined;
    }
  }

  // The product LLM engine is the one the summary uses; the consent modal, clock and Cancel follow the same pattern.
  async function runForecastMessage(message) {
    const selected = lastCompare;
    const method = message.method;
    if (forecastRun || !selected || selected.base !== message.base || selected.head !== message.head ||
        !['baseline', 'llm'].includes(method)) return;
    const controller = new AbortController();
    const { signal } = controller;
    forecastRun = controller;
    const compare = selected.data;
    const isCurrent = () => !disposed && !signal.aborted && lastCompare === selected;
    const status = (state, extra = {}) => {
      if (isCurrent()) post('git-forecast-status', { state, base: compare.base, head: compare.head, method, runId: message.runId, ...extra });
    };
    let declined = false;
    try {
      status('preparing');
      let run;
      if (method === 'llm') {
        if (vscode.workspace.isTrusted === false) throw new Error('Trust this workspace before forecasting branches.');
        const { engine, executable } = await summaryOptions();
        if (!isCurrent()) return;
        if (!executable) throw new Error('Install or sign in to the Codex or Claude CLI to forecast.');
        run = async prompt => {
          const detail = [`Engine: ${engine}`, `Request size: ${Buffer.byteLength(prompt).toLocaleString()} bytes`,
            'Includes code excerpts: No'].join('\n');
          const answer = await vscode.window.showWarningMessage('Forecast this branch from its docs and tests?', { modal: true, detail }, 'Forecast');
          if (answer !== 'Forecast' || !isCurrent()) { declined = true; throw new Error('Forecast declined.'); }
          status('running', { agent: `${engine === 'codex' ? 'Codex' : 'Claude'} CLI`, startedAt: Date.now() });
          return { text: JSON.stringify(await runEngine(engine, prompt, { executable, signal, schema: forecastSchema })) };
        };
      }
      const branch = (compare.other ?? compare.branch);
      const record = await runForecast(root, { base: compare.base, head: compare.head, method, run, branch, signal });
      status('ready', { forecast: record.forecast, dropped: record.dropped, createdAt: record.createdAt,
        ...(record.reason ? { reason: record.reason } : {}) });
    } catch (failure) {
      if (declined) status('idle');
      else status('error', { message: failure.message });
    } finally {
      if (forecastRun === controller) forecastRun = undefined;
    }
  }

  function stopForecast() {
    forecastRun?.abort();
    forecastRun = undefined;
  }

  // A summary the coding agent already posted through the MCP server for exactly this comparison shows in the tab.
  async function showPostedSummary(selected) {
    const posted = await readAgentSummary(root, selected.data, 0).catch(() => undefined);
    if (posted?.sentences?.length && !disposed && lastCompare === selected && !summaryRun) {
      post('git-summary-status', { state: 'ready', base: selected.base, head: selected.head, ...posted, posted: true });
    }
  }

  // Forecasts stored for exactly this branch, base and head show again without a new run (a moved head has none).
  async function showStoredForecasts(selected) {
    const { base, head } = selected.data;
    const branch = selected.data.other ?? selected.data.branch;
    for (const method of ['baseline', 'llm']) {
      const record = await readForecast(root, { base, head, method, branch }).catch(() => undefined);
      if (!record?.forecast || disposed || lastCompare !== selected || forecastRun) continue;
      post('git-forecast-status', { state: 'ready', stored: true, base, head, method, forecast: record.forecast,
        dropped: record.dropped ?? [], createdAt: record.createdAt, ...(record.reason ? { reason: record.reason } : {}) });
    }
  }

  function stopSummary() {
    summaryRun?.abort();
    summaryRun = undefined;
  }

  // The comparison lists at most FILE_LIMIT files; forecast evidence may cite a docs or test file past that limit.
  async function changedDocOrTest(selected, file) {
    if (typeof file !== 'string' || !['doc', 'test'].includes(fileClass(file))) return false;
    const listed = await localGit(root, ['diff', '--name-only', '--no-renames', '--relative', selected.base, selected.head, '--', file]); // localGit passes --literal-pathspecs
    return listed.split('\n').includes(file);
  }

  async function openComparison(message) {
    const selected = lastCompare;
    if (message.type === 'git-open-diff') {
      if (!selected || message.base !== selected.base || message.head !== selected.head) {
        throw new Error('Open a diff from the latest Git comparison.');
      }
      const file = selected.changed.get(message.file);
      if (!file) throw new Error('Select a file from the latest Git comparison.');
      const basePath = file.from ?? file.path;
      const [before, after] = await Promise.all([
        file.status === 'A' ? '' : readBaselineText(root, selected.base, basePath, { exactLocal: true }),
        file.status === 'D' ? '' : readBaselineText(root, selected.head, file.path, { exactLocal: true })
      ]);
      if (before === null || after === null) throw new Error('A committed version of this file is unavailable as text.');
      if (disposed || lastCompare !== selected) return;
      const documents = [];
      try {
        documents.push(historyDocument(vscode, basePath, before));
        documents.push(historyDocument(vscode, file.path, after));
        const title = `${path.basename(file.path)} (${selected.base.slice(0, 7)} ↔ ${selected.head.slice(0, 7)})`;
        await vscode.commands.executeCommand('vscode.diff', ...documents, title, {
          viewColumn: vscode.ViewColumn.Beside, preview: true
        });
      } catch (failure) {
        for (const uri of documents) historyDocuments.delete(uri.query);
        throw failure;
      }
      return;
    }

    const side = message.side ?? 'head';
    if (!selected || message.commit !== selected.head || !['head', 'base'].includes(side)) {
      throw new Error('Open evidence from the latest Git comparison.');
    }
    // Forecast evidence is a docs or test file the comparison changed, read at the head commit.
    const known = message.type === 'git-open-file'
      ? side === 'head' && (selected.changed.has(message.path) || await changedDocOrTest(selected, message.path))
      : selected.source[side].has(message.path);
    if (!known) throw new Error('Select evidence from the latest Git comparison.');
    const text = await readBaselineText(root, selected[side], message.path, { exactLocal: true });
    if (text === null) throw new Error('The committed source is unavailable as text.');
    if (disposed || lastCompare !== selected) return;
    const uri = historyDocument(vscode, message.path, text);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (disposed || lastCompare !== selected) return;
      const index = Number.isSafeInteger(message.line) && message.line > 0 ? Math.min(message.line - 1, document.lineCount - 1) : 0;
      const position = new vscode.Position(index, 0);
      await vscode.window.showTextDocument(document, {
        viewColumn: vscode.ViewColumn.Beside, preview: true, selection: new vscode.Range(position, position)
      });
    } catch (failure) {
      historyDocuments.delete(uri.query);
      throw failure;
    }
  }

  async function fetch(signal) {
    const { env } = GIT_OPTIONS;
    // Local reads disable every transport. Explicit Fetch restores the caller's configured protocols.
    const { GIT_ALLOW_PROTOCOL: _disabled, ...localEnv } = env;
    await localGit(root, ['-c', 'core.askPass=', 'fetch', '--prune'], {
      signal, timeout: 120_000, env: { ...localEnv,
        ...(process.env.GIT_ALLOW_PROTOCOL === undefined ? {} : { GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL }),
        GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never' }
    });
  }

  async function showArchitecture(message, signal, progress) {
    if (vscode.workspace.isTrusted === false) throw new Error('Trust this workspace before running CodeBoarding analysis.');
    const selected = lastCompare;
    if (!onShowArchitecture || !selected || message.base !== selected.base || message.head !== selected.head) {
      throw new Error('Open the architecture map from the latest Git comparison.');
    }
    const { data } = selected;
    const base = data.mode === 'two-dot' ? await mergeBase(root, data.fork, data.head) : data.base;
    if (!base) throw new Error('The selected Git branches have no available merge base.');
    signal.throwIfAborted();
    const ref = (data.other ?? data.branch).replace(/^refs\/(?:heads|remotes)\//, '');
    const baseName = data.mode === 'tips' ? data.branch.replace(/^refs\/(?:heads|remotes)\//, '') : 'Merge base';
    await onShowArchitecture({ base, head: data.head, baseLabel: baseName + ' · ' + base.slice(0, 7),
      headLabel: ref + ' · ' + data.head.slice(0, 7) }, { signal, onProgress: message => progress.report({ message }) });
  }

  async function receive(message) {
    if (disposed) return;
    const type = message?.type;
    if (type === 'git-summarise') return runSummary(message);
    if (type === 'git-summary-cancel') return stopSummary();
    if (type === 'git-forecast') return runForecastMessage(message);
    if (type === 'git-forecast-cancel') return stopForecast();
    if (type === 'git-open-diff' || type === 'open-code' || type === 'git-open-file') {
      try { await openComparison(message); }
      catch (failure) { error(type, failure); }
      return;
    }
    const title = { 'git-overview': 'Reading Git branches', 'git-compare': 'Comparing Git branches',
      'git-fetch': 'Fetching Git branches', 'git-graph': 'Reading Git history',
      'git-show-architecture': 'Comparing Git on the architecture map' }[type];
    if (!title) {
      error(type, new Error('Unsupported Git action.'));
      return;
    }
    if (active?.type === 'git-fetch') return;
    active?.controller.abort();
    const controller = new AbortController();
    const operation = { type, controller };
    active = operation;
    if (type === 'git-compare') {
      stopSummary();
      stopForecast();
      lastCompare = undefined;
    }
    const { signal } = controller;
    try {
      if (type === 'git-fetch') {
        if (vscode.workspace?.isTrusted === false) throw new Error('Trust this workspace before fetching Git branches.');
        const confirmed = await vscode.window.showWarningMessage('Fetch remote Git branches and prune stale remote-tracking refs?',
          { modal: true }, 'Fetch');
        if (confirmed !== 'Fetch') {
          post('git-cancelled', { operation: type });
          return;
        }
      }
      signal.throwIfAborted();
      const readsGraph = type === 'git-graph' || type === 'git-fetch';
      // Reading the graph is one cheap `git log`: no notification for it, unless a fetch comes first.
      const withProgress = type === 'git-graph' ? (_options, task) => task({}, { isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose() {} }) }) : (...args) => vscode.window.withProgress(...args);
      const data = await withProgress({ title, location: vscode.ProgressLocation.Notification, cancellable: true },
        async (progress, token) => {
          const registration = token.onCancellationRequested(() => controller.abort());
          try {
            if (token.isCancellationRequested) controller.abort();
            if (type === 'git-fetch') await fetch(signal);
            if (type === 'git-show-architecture') return await showArchitecture(message, signal, progress);
            if (readsGraph) return await readGraph(root, { signal });
            return await runRead(root, message, signal);
          } finally {
            registration.dispose();
          }
        });
      if (active !== operation || disposed) return;
      if (type === 'git-show-architecture') {
        post(signal.aborted ? 'git-cancelled' : 'git-architecture-ready', { operation: type });
        return;
      }
      if (signal.aborted) return;
      if (type === 'git-compare') {
        const { executable } = await summaryOptions();
        if (signal.aborted || active !== operation || disposed) return;
        lastCompare = { base: data.base, head: data.head, data,
          source: selectedFiles(data), changed: new Map(data.files.map(file => [file.path, file])) };
        data.summaryOptions = { cli: !!executable };
        data.architectureMapAvailable = !!onShowArchitecture;
        data.focusId = message.focus?.id;
      }
      post(type === 'git-compare' ? 'git-compare-result' : readsGraph ? 'git-graph-result' : 'git-overview-result', { data });
      if (type === 'git-compare') await Promise.all([showPostedSummary(lastCompare), showStoredForecasts(lastCompare)]);
    } catch (failure) {
      if (active !== operation) return;
      if (signal.aborted) post('git-cancelled', { operation: type });
      else error(type, failure);
    } finally {
      if (active === operation) {
        active = undefined;
        if (type === 'git-fetch') void focus();
      }
    }
  }

  async function focus() {
    if (disposed || active?.type === 'git-fetch') return;
    const draft = await readBranchArtifact(root, GIT_FOCUS_FILE);
    const id = draft?.nodes?.[0];
    if (disposed || active?.type === 'git-fetch' || draft?.view !== 'git' || draft.version !== 1 ||
        draft.action !== 'focus' || !Number.isSafeInteger(draft.publishedAt) || !SHA.test(draft.base) || !SHA.test(draft.head) ||
        typeof id !== 'string' || !id.startsWith('box:') || typeof draft.branch !== 'string' ||
        !['two-dot', 'three-dot'].includes(draft.mode)) return;
    const key = JSON.stringify(draft);
    if (key === seenFocus) return;
    seenFocus = key;
    const { branch, other, target, mode, base, head } = draft;
    post('git-focus-start', { branch, other, target, mode });
    await receive({ type: 'git-compare', branch, other, target, mode, focus: { base, head, id } });
  }

  return { receive, focus, dispose() { disposed = true; active?.controller.abort(); stopSummary(); stopForecast(); } };
}

if (!isMainThread && workerData?.gitTab) runWorker();
module.exports = { findRepository, notRepositoryMessage, createGitTab };
