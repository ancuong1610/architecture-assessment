const { parentPort, workerData } = require('node:worker_threads');
const { snapshot } = require('./snapshot.cjs');

snapshot(workerData.root, workerData.options).then(
  result => parentPort.postMessage({ result }),
  error => parentPort.postMessage({ error: error.message })
);
