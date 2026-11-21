const { parentPort, workerData } = require('node:worker_threads');
const { historyFrame } = require('./architecture-history.cjs');

historyFrame(workerData.root, workerData.head, workerData.base, workerData.mode, workerData.pythonOptions).then(
  result => parentPort.postMessage({ result }),
  error => parentPort.postMessage({ error: error.message })
);
