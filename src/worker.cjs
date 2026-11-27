const { parentPort, workerData } = require('node:worker_threads');
const { snapshot, localFile, readJson, validateFocus, VIEW } = require('./snapshot.cjs');
const { readTurns, latestTurn, readIntent, carryPending } = require('./turns.cjs');
const { turnOverlay, groupIntentClaims } = require('./map-state.cjs');
const { collectSystemFacts } = require('./system-facts.cjs');
const { loadAnalysis } = require('./unified-tab.cjs');
const { unifiedFingerprints, hasUnifiedBinding, matchesUnifiedBinding } = require('./cb-analysis.cjs');
const { composeUnified } = require('./unified-model.cjs');
const { buildSkeleton, changedNodes, loadModel } = require('./system-model.cjs');

async function mapIntent(root, graph, latest) {
  const [checked, turn] = await Promise.all([
    readIntent(root, graph, { checkGeneratedDocuments: true }), latest.catch(() => undefined)
  ]);
  const carried = carryPending(checked, turn?.intent);
  const statuses = carried.statuses.map((status, index) => {
    if (status.value !== 'pending') return status;
    const { anchor, unanchored } = checked.statuses[index];
    return { ...status, anchor, unanchored };
  });
  return { available: checked.available, documentsChanged: checked.documentsChanged,
    groups: groupIntentClaims({ ...checked, statuses, graph }) };
}

async function analyze({ root, options, includeMapState }) {
  const graph = await snapshot(root, includeMapState ? { ...options, loadFocus: false } : options);
  if (includeMapState) {
    const latest = readTurns(root).then(latestTurn);
    [graph.lastTurn, graph.intent, graph.system] = await Promise.all([
      latest.then(turn => turnOverlay(turn, graph)).catch(error => ({ error: error.message })),
      mapIntent(root, graph, latest).catch(error => ({ error: error.message })),
      loadModel(root)
    ]);
    graph.systemStale = 0;
    if (graph.system) {
      const facts = await collectSystemFacts(root, graph);
      graph.systemStale = changedNodes(graph.system, buildSkeleton(facts, graph)).length;
    }
    const view = await localFile(root, VIEW);
    if (view) {
      try {
        const report = await readJson(view, 128 * 1024);
        if (!report?.fingerprint) throw new Error('Publish the focus view with the CLI to bind it to this analysis.');
        const focusGraph = { ...graph, nodes: [...graph.nodes, ...(graph.system?.nodes ?? [])] };
        let binding;
        if (report.action === 'focus' && hasUnifiedBinding(report)) {
          const analysis = await loadAnalysis(root);
          binding = analysis && unifiedFingerprints(analysis, graph.system);
          if (!matchesUnifiedBinding(report, binding)) return graph;
          focusGraph.nodes = composeUnified({ model: graph.system, analysis }).nodes;
        }
        graph.focus = { ...validateFocus(report, focusGraph), ...binding };
        if (['focus', 'highlight'].includes(report.action)) graph.focus.action = report.action;
      } catch (error) {
        graph.warnings.push('Cannot load focus view. ' + error.message);
      }
    }
  }
  return graph;
}

analyze(workerData).then(
  result => parentPort.postMessage({ result }),
  error => parentPort.postMessage({ error: error.message })
);
