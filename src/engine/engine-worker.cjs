'use strict';
// Worker-thread side of runNativeEngineInWorker: runs the engine off the extension host's main thread.

const { parentPort, workerData } = require('node:worker_threads');
const { runNativeEngine } = require('./index.cjs');

const controller = new AbortController();
parentPort.on('message', message => { if (message === 'abort') controller.abort(); });
runNativeEngine(workerData.root, { ...workerData.options, signal: controller.signal,
  onProgress: message => parentPort.postMessage({ progress: message }) })
  .then(result => parentPort.postMessage({ result }),
    error => parentPort.postMessage({ error: { message: String(error?.message ?? error), name: error?.name ?? 'Error' } }))
  .finally(() => parentPort.close());
