'use strict';

const { readAnalysis } = require('./cb-analysis.cjs');
const { localFile, localStat } = require('./snapshot.cjs');
const { loadModel, MODEL_PATH } = require('./system-model.cjs');
const { composeUnified } = require('./unified-model.cjs');

const ANALYSIS_PATH = '.codeboarding/analysis.json';
const MAX_MODEL_BYTES = 8 * 1024 * 1024;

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
  for (const node of model.nodes) {
    for (const file of node.code ?? []) files.add(file);
    for (const file of node.runtimeEvidence ?? []) files.add(file);
  }
  for (const edge of model.edges) {
    for (const site of edge.evidence ?? []) files.add(site.file);
  }
  return files;
}

function createUnifiedTab({ vscode, root, post, onAnalyze }) {
  let ready = false;
  let disposed = false;
  let revision = 0;
  let scheduled;
  let files = new Set();

  async function publish(message, current, nextFiles = new Set()) {
    if (disposed || current !== revision) return;
    files = nextFiles;
    await post(message);
  }

  async function refresh(current) {
    let analysis;
    try {
      analysis = await loadAnalysis(root);
    } catch (error) {
      return publish({ type: 'unified-missing', reason: error.message + ' Run Analyze with CodeBoarding engine again.' }, current);
    }
    if (disposed || current !== revision) return;
    if (!analysis) {
      return publish({ type: 'unified-missing', reason: 'analysis.json is missing. Run Analyze with CodeBoarding engine.' }, current);
    }

    let model;
    let evidence;
    try {
      const stored = await loadModel(root);
      if (disposed || current !== revision) return;
      if (!stored) return publish({ type: 'unified-error', reason: 'Build the map first.' }, current);
      model = composeUnified({ model: stored, analysis });
      const bytes = Buffer.byteLength(JSON.stringify(model));
      if (bytes > MAX_MODEL_BYTES) {
        return publish({ type: 'unified-error',
          reason: 'The unified map is ' + bytes.toLocaleString('en-US') +
            ' bytes. The limit is 8 MiB. Run analysis on a smaller workspace folder.' }, current);
      }
      evidence = indexedFiles(analysis, stored);
    } catch {
      return publish({ type: 'unified-error', reason: 'Could not build the unified view. Rebuild the map and run analysis again.' }, current);
    }
    return publish({ type: 'unified', model }, current, evidence);
  }

  function changed() {
    if (!ready || disposed) return;
    files.clear();
    const current = ++revision;
    clearTimeout(scheduled);
    scheduled = setTimeout(() => {
      refresh(current).catch(() => {});
    }, 100);
  }

  const watchers = [ANALYSIS_PATH, MODEL_PATH].map(file => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), file));
    watcher.onDidCreate(changed);
    watcher.onDidChange(changed);
    watcher.onDidDelete(changed);
    return watcher;
  });

  async function reload() {
    if (!ready || disposed) return;
    files.clear();
    clearTimeout(scheduled);
    await refresh(++revision);
  }

  async function receive(message) {
    if (disposed) return;
    if (message?.type === 'unified-ready') {
      ready = true;
      return reload();
    }
    if (message?.type === 'unified-analyze') return onAnalyze?.();
    if (message?.type !== 'unified-open-code') return;
    const { file, line } = message;
    if (!files.has(file) || !Number.isSafeInteger(line) || line < 1) return;
    const current = revision;
    const target = await localFile(root, file);
    if (!target || disposed || current !== revision) return;
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    if (disposed || current !== revision || line > document.lineCount) return;
    const position = new vscode.Position(line - 1, 0);
    await vscode.window.showTextDocument(document, {
      viewColumn: vscode.ViewColumn.Beside,
      selection: new vscode.Range(position, position)
    });
  }

  function dispose() {
    disposed = true;
    clearTimeout(scheduled);
    for (const watcher of watchers) watcher.dispose();
  }

  return { root, receive, reload, dispose };
}

module.exports = { createUnifiedTab };
