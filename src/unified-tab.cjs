'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { readAnalysis, readAnalysisText, unifiedFingerprints } = require('./cb-analysis.cjs');
const { localFile, localStat } = require('./snapshot.cjs');
const { loadModel, MODEL_PATH } = require('./system-model.cjs');
const { loadUnifiedIntent } = require('./unified-intent.cjs');
const { CLAIMS, STATE } = require('./turns.cjs');
const { composeUnified } = require('./unified-model.cjs');
const { composeComparison, branchComparison, reverseComparisonLines } = require('./unified-compare.cjs');
const { comparisonCommits, listBranches } = require('./branch-overview.cjs');
const { readBaselineText } = require('./git-evidence.cjs');
const { historyDocument, historyDocuments } = require('./history-view.cjs');

const ANALYSIS_PATH = '.codeboarding/analysis.json';
const MAX_MODEL_BYTES = 8 * 1024 * 1024;
const DOCUMENT_SAMPLE_SIZE = 20;
const SOURCE_HASH = /^[a-f0-9]{16}$/;

function sourceHash(text) {
  const normalized = text.replace(/\r\n?|[\v\f\x1c-\x1e\x85\u2028\u2029]/g, '\n').replace(/\n$/, '');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function matchesAnalysisText(document, expected) {
  if (!SOURCE_HASH.test(expected ?? '')) return false;
  const text = document.getText();
  // CodeBoarding hashes the UTF-8 source by joining Python splitlines() with LF.
  // Python also counts these separators as lines, while the editor does not.
  if (/[\v\f\x1c-\x1e\x85\u2028\u2029\uFFFD]/u.test(text)) return false;
  return sourceHash(text) === expected;
}

async function verifiesWorkspaceImport(root, { analysis, importPath }) {
  if (!importPath) return true;
  if (path.resolve(importPath) === await localFile(root, ANALYSIS_PATH).catch(() => null)) return true;
  const required = Math.min(analysis.files.size, DOCUMENT_SAMPLE_SIZE);
  const candidates = [...analysis.files.keys()].filter(file => SOURCE_HASH.test(analysis.files.get(file).contentHash ?? '')).sort();
  if (!required || candidates.length < required) return false;
  for (let index = 0; index < required; index++) {
    // Spread the sample over the sorted paths and keep it independent of export order.
    const file = candidates[Math.floor(index * candidates.length / required)];
    try {
      const target = await localFile(root, file);
      if (!target) return false;
      const text = await readAnalysisText(target, { preserveBOM: true });
      if (!text || sourceHash(text) !== analysis.files.get(file).contentHash) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function loadAnalysis(root) {
  const file = await localFile(root, ANALYSIS_PATH);
  if (!file) {
    if (await localStat(root, ANALYSIS_PATH)) {
      throw new Error('analysis.json document must be a readable regular file in the workspace.');
    }
    return null;
  }
  try {
    return await readAnalysis(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('analysis.json document must contain valid JSON.');
    if (error.message.startsWith('CodeBoarding analysis: ')) throw error;
    throw new Error('Could not read the analysis.json document.');
  }
}

function indexedFiles(analysis, model) {
  const files = new Set(analysis.files.keys());
  for (const node of model?.nodes ?? []) {
    for (const file of node.code ?? []) files.add(file);
    for (const file of node.runtimeEvidence ?? []) files.add(file);
    for (const site of node.establishingSites ?? []) files.add(site.file);
  }
  for (const edge of model?.edges ?? []) {
    for (const site of edge.evidence ?? []) files.add(site.file);
  }
  return files;
}

function createUnifiedTab({ vscode, root, post, onAnalyze, engineOptions, initialComparison }) {
  let ready = false;
  let disposed = false;
  let revision = 0;
  let scheduled;
  let files = new Set();
  let claimLinks = new Map();
  let hasClaims = false;
  let comparison;
  let comparisonId = 0;
  let publishedComparisonId;
  let source;
  let imported;
  let revealMap = false;
  let selectionRun;

  async function publish(message, current, nextFiles = new Set(), nextSource) {
    if (disposed || current !== revision) return;
    files = nextFiles;
    source = nextSource;
    publishedComparisonId = message.comparisonId;
    hasClaims = !!(message.intent || message.intentError || message.intentNote);
    const entries = message.intent ? [...Object.values(message.intent.byBox).flat(), ...message.intent.unlinked] : [];
    claimLinks = new Map(entries.map(entry => [entry.claimId, entry]));
    await post(message);
  }

  async function intentData(model, modelBytes, sides) {
    for (const side of sides) {
      if (!await verifiesWorkspaceImport(root, side)) {
        return { intentNote: 'Document checks omitted because we could not verify the imported analysis against this workspace.' };
      }
    }
    try {
      const intent = await loadUnifiedIntent(root, model, engineOptions?.().pythonOptions);
      if (intent && modelBytes + Buffer.byteLength(JSON.stringify(intent)) > MAX_MODEL_BYTES) {
        return { intentError: 'The document claims exceed the 8 MiB map limit.' };
      }
      return intent ? { intent } : {};
    } catch (error) {
      return { intentError: 'Could not check document claims. ' + error.message };
    }
  }

  async function refresh(current) {
    let analysis;
    try {
      analysis = imported?.analysis ?? await loadAnalysis(root);
    } catch (error) {
      return publish({ type: 'unified-missing', reason: error.message + ' Run Analyze with CodeBoarding engine again.' }, current);
    }
    if (disposed || current !== revision) return;
    if (!analysis) {
      return publish({ type: 'unified-missing', reason: 'analysis.json is missing. Run Analyze with CodeBoarding engine.' }, current);
    }

    let model;
    let evidence;
    let bytes;
    let stored;
    try {
      stored = imported ? null : await loadModel(root);
      if (disposed || current !== revision) return;
      model = composeUnified({ model: stored, analysis });
      bytes = Buffer.byteLength(JSON.stringify(model));
      if (bytes > MAX_MODEL_BYTES) {
        return publish({ type: 'unified-error',
          reason: 'The unified map is ' + bytes.toLocaleString('en-US') +
            ' bytes. The limit is 8 MiB. Run analysis on a smaller workspace folder.' }, current);
      }
      evidence = indexedFiles(analysis, stored);
    } catch {
      return publish({ type: 'unified-error', reason: 'Could not build the unified view. Rebuild the map and run analysis again.' }, current);
    }
    const documents = await intentData(model, bytes, imported ? [imported] : []);
    if (disposed || current !== revision) return;
    const reveal = revealMap;
    revealMap = false;
    const nextSource = imported ? { ...imported, model: stored } : { root, label: ANALYSIS_PATH, analysis, model: stored };
    return publish({ type: 'unified', model, imported: !!imported, ...(reveal && { reveal }), ...documents,
      ...unifiedFingerprints(analysis, stored) }, current, evidence, nextSource);
  }

  function schedule(refreshMap) {
    if (!ready || disposed || (refreshMap && comparison)) return;
    if (refreshMap) files.clear();
    claimLinks.clear();
    const current = ++revision;
    clearTimeout(scheduled);
    scheduled = setTimeout(() => {
      (comparison ? refreshComparison(current) : refresh(current)).catch(() => {});
    }, 100);
  }

  const watchers = [ANALYSIS_PATH, MODEL_PATH, CLAIMS, STATE + '/turn-*.json'].map(file => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), file));
    const changed = () => schedule(file === ANALYSIS_PATH || file === MODEL_PATH);
    watcher.onDidCreate(changed);
    watcher.onDidChange(changed);
    watcher.onDidDelete(changed);
    return watcher;
  });

  function sourceChanged() {
    if (hasClaims) schedule(false);
  }

  async function reload(reveal = false) {
    if (!ready || disposed || comparison) return;
    revealMap ||= reveal;
    files.clear();
    claimLinks.clear();
    clearTimeout(scheduled);
    await refresh(++revision);
  }

  async function importAnalysis(file) {
    let analysis;
    try {
      analysis = await readAnalysis(file);
    } catch (error) {
      if (/^CodeBoarding analysis: metadata(?:\.format_version)? must be /.test(error.message)) return false;
      throw error;
    }
    if (disposed) return true;
    const folder = path.dirname(file);
    imported = { analysis, label: file, importPath: file,
      root: path.basename(folder) === '.codeboarding' ? path.dirname(folder) : root };
    comparison = undefined;
    selectionRun?.abort();
    await reload(true);
    return true;
  }

  async function useLocal() {
    imported = undefined;
    comparison = undefined;
    selectionRun?.abort();
    await reload(true);
  }

  function compareStatus(state, message) {
    return post({ type: 'unified-compare-status', state, message });
  }

  async function refreshComparison(current) {
    const selected = comparison;
    const { model, bytes } = selected;
    const documents = await intentData(model, bytes, [selected.base, selected.head]);
    if (disposed || current !== revision || selected !== comparison) return;
    const { reveal } = selected;
    selected.reveal = false;
    await publish({ type: 'unified', model, reveal, imported: !!imported, comparisonId: selected.id, ...documents }, current);
  }

  async function showComparison(sides, reveal = false) {
    if (disposed) return;
    const model = composeComparison(sides.base, sides.head, sides.lines);
    const bytes = Buffer.byteLength(JSON.stringify(model));
    if (bytes > MAX_MODEL_BYTES) {
      throw new Error('The comparison exceeds the 8 MiB map limit. Compare a smaller workspace folder.');
    }
    if (reveal) selectionRun?.abort();
    revealMap = false;
    clearTimeout(scheduled);
    comparison = { ...sides, id: ++comparisonId, model, bytes, reveal, evidence: {
      base: indexedFiles(sides.base.analysis, sides.base.model),
      head: indexedFiles(sides.head.analysis, sides.head.model)
    } };
    claimLinks.clear();
    await refreshComparison(++revision);
  }

  function labelFor(commit, ref) {
    return (ref ? ref + ' · ' : '') + commit.slice(0, 7);
  }

  async function pickComparison() {
    if (selectionRun) return;
    const controller = new AbortController();
    const { signal } = controller;
    selectionRun = controller;
    const active = () => !disposed && !signal.aborted && selectionRun === controller;
    let errorMessage;
    try {
      const choice = await vscode.window.showQuickPick(['Analysis file', 'Git branch'], { title: 'Compare with…' });
      if (!choice || !active()) return;
      let sides;
      if (choice === 'Analysis file') {
        const [selected] = await vscode.window.showOpenDialog({
          title: 'Select analysis.json', defaultUri: vscode.Uri.file(root), canSelectMany: false, filters: { JSON: ['json'] }
        }) ?? [];
        if (!selected || !active()) return;
        await compareStatus('running', 'Reading the analysis file…');
        const analysisFile = selected.fsPath;
        const folder = path.dirname(analysisFile);
        const base = comparison?.head ?? source ?? { root, label: ANALYSIS_PATH,
          analysis: await loadAnalysis(root), model: await loadModel(root) };
        if (!base.analysis) throw new Error('Run Analyze with CodeBoarding engine first.');
        const relative = path.relative(root, analysisFile);
        const inside = relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
        const head = { root: path.basename(folder) === '.codeboarding' ? path.dirname(folder) : inside ? root : undefined,
          label: inside ? relative : analysisFile, importPath: analysisFile, analysis: await readAnalysis(analysisFile), model: base.model };
        sides = { base, head };
      } else {
        if (vscode.workspace.isTrusted === false) throw new Error('Trust this workspace before running CodeBoarding analysis.');
        const branches = await listBranches(root);
        if (!active()) return;
        const branch = await vscode.window.showQuickPick(branches.map(item => ({
          label: item.label || item.ref, description: item.ref, ref: item.ref
        })), { title: 'Select a branch to compare with its merge base' });
        if (!branch || !active()) return;
        await compareStatus('running', 'Analyzing the committed trees…');
        const pair = await comparisonCommits(root, { branch: branch.ref });
        if (!active()) return;
        sides = await vscode.window.withProgress({
          title: 'Comparing Git on the architecture map', location: vscode.ProgressLocation.Notification, cancellable: true
        }, async (progress, token) => {
          const registration = token.onCancellationRequested(() => controller.abort());
          try {
            if (token.isCancellationRequested) controller.abort();
            return await branchComparison(root, { ...pair, baseLabel: labelFor(pair.base, 'Merge base'),
              headLabel: labelFor(pair.head, branch.label) }, {
              ...engineOptions?.(), signal, onProgress: message => progress.report({ message })
            });
          } finally {
            registration.dispose();
          }
        });
      }
      if (active()) await showComparison(sides);
    } catch (error) {
      if (active()) errorMessage = error.message;
    } finally {
      const current = selectionRun === controller;
      if (current) selectionRun = undefined;
      if (!disposed && current) await compareStatus(errorMessage ? 'error' : 'idle', errorMessage);
    }
  }

  async function receive(message) {
    if (disposed) return;
    if (message?.type === 'unified-ready') {
      ready = true;
      if (initialComparison) {
        const sides = initialComparison;
        initialComparison = undefined;
        return showComparison(sides, true);
      }
      if (comparison) return refreshComparison(revision);
      return reload();
    }
    if (message?.type === 'unified-analyze') return onAnalyze?.();
    if (message?.type === 'unified-compare') return pickComparison();
    if (message?.type === 'unified-stop' && comparison) {
      comparison = undefined;
      selectionRun?.abort();
      return reload();
    }
    if (message?.type === 'unified-swap' && comparison && !selectionRun) {
      const { base, head, lines } = comparison;
      try {
        return await showComparison({ base: head, head: base, lines: reverseComparisonLines(lines) });
      } catch (error) {
        return compareStatus('error', error.message);
      }
    }
    if (message?.type === 'unified-open-doc') {
      const claim = claimLinks.get(message.claimId);
      const line = claim?.lines?.[0];
      if (!claim || claim.unanchored || !Number.isSafeInteger(line) || line < 1) return;
      return openLocation(claim.doc, line);
    }
    if (message?.type !== 'unified-open-code') return;
    const { file, line, side = 'head' } = message;
    if (!['base', 'head'].includes(side) || !Number.isSafeInteger(line) || line < 1) return;
    if (message.comparisonId !== publishedComparisonId || message.comparisonId !== comparison?.id) return;
    const sideFiles = comparison ? comparison.evidence[side] : files;
    if (!sideFiles.has(file) || (!comparison && side === 'base')) return;
    return openLocation(file, line, comparison ? comparison[side] : source);
  }

  async function openLocation(file, line, source) {
    const current = revision;
    let uri;
    try {
      if (source?.commit) {
        const text = await readBaselineText(root, source.commit, file, { exactLocal: true });
        if (disposed || current !== revision) return;
        if (text !== null) uri = historyDocument(vscode, file, text);
      } else {
        const sourceRoot = source ? source.root : root;
        const target = sourceRoot && await localFile(sourceRoot, file);
        if (disposed || current !== revision) return;
        if (target) uri = vscode.Uri.file(target);
      }
      if (!uri) {
        if (source) vscode.window.showWarningMessage('The source file is unavailable for this analysis.');
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      const changed = source && !source.commit && !matchesAnalysisText(document, source.analysis.files.get(file)?.contentHash);
      if (disposed || current !== revision || (!changed && line > document.lineCount)) {
        if (source?.commit) historyDocuments.delete(uri.query);
        if (source && !disposed && current === revision) vscode.window.showWarningMessage('The source line is unavailable for this analysis.');
        return;
      }
      if (changed) vscode.window.showWarningMessage('The file changed since the analysis.');
      const position = new vscode.Position(line - 1, 0);
      await vscode.window.showTextDocument(document, {
        viewColumn: vscode.ViewColumn.Beside,
        ...(source?.commit && { preview: true }),
        ...(!changed && { selection: new vscode.Range(position, position) })
      });
    } catch (error) {
      if (uri && source?.commit) historyDocuments.delete(uri.query);
      throw error;
    }
  }

  function dispose() {
    disposed = true;
    selectionRun?.abort();
    clearTimeout(scheduled);
    for (const watcher of watchers) watcher.dispose();
  }

  return { root, receive, reload, importAnalysis, useLocal, showComparison, sourceChanged, dispose };
}

module.exports = { createUnifiedTab, loadAnalysis };
