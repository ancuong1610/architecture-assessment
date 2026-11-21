const { parentPort, workerData } = require('node:worker_threads');
const { snapshot } = require('./snapshot.cjs');
const { readTurns, latestTurn, readIntent, carryPending } = require('./turns.cjs');
const { turnOverlay, groupIntentClaims } = require('./map-state.cjs');

async function mapIntent(root, graph, latest) {
  const [checked, turn] = await Promise.all([readIntent(root, graph), latest.catch(() => undefined)]);
  const carried = carryPending(checked, turn?.intent);
  const statuses = carried.statuses.map((status, index) => {
    if (status.value !== 'pending') return status;
    const { anchor, unanchored } = checked.statuses[index];
    return { ...status, anchor, unanchored };
  });
  return { available: checked.available, groups: groupIntentClaims({ ...checked, statuses }) };
}

async function analyze({ root, options, includeMapState }) {
  const graph = await snapshot(root, options);
  if (includeMapState) {
    const latest = readTurns(root).then(latestTurn);
    [graph.lastTurn, graph.intent] = await Promise.all([
      latest.then(turn => turnOverlay(turn, graph)).catch(error => ({ error: error.message })),
      mapIntent(root, graph, latest).catch(error => ({ error: error.message }))
    ]);
  }
  return graph;
}

analyze(workerData).then(
  result => parentPort.postMessage({ result }),
  error => parentPort.postMessage({ error: error.message })
);
