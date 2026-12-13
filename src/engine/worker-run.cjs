'use strict';
// Runs the native engine in a worker thread, so update on save never blocks the extension host. Same options and
// result as runNativeEngine except `naming` (a function cannot cross threads; AI naming stays on the Analyze path).
// Writes still go through the engine's writeAtomic; an abort is passed on, so the engine stops at its next step.

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const ABORT_GRACE_MS = 5000;

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function runNativeEngineInWorker(root, { signal, onProgress, python, outputDir, full } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const worker = new Worker(path.join(__dirname, 'engine-worker.cjs'),
      { workerData: { root, options: { python, outputDir, full } } });
    let settled = false;
    let grace;
    const onAbort = () => {
      worker.postMessage('abort');
      // A worker stuck in one long step is stopped after a grace period.
      grace = setTimeout(() => { worker.terminate(); finish(reject, abortError(signal)); }, ABORT_GRACE_MS);
      grace.unref?.();
    };
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      settle(value);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', message => {
      if (message && Object.hasOwn(message, 'progress')) {
        try { onProgress?.(message.progress); } catch { /* a progress callback never breaks the run */ }
      } else if (message?.error) {
        const error = new Error(message.error.message);
        error.name = message.error.name;
        finish(reject, error);
      } else if (message && Object.hasOwn(message, 'result')) finish(resolve, message.result);
    });
    worker.on('error', error => finish(reject, error));
    worker.on('exit', code => finish(reject, new Error(`The map engine stopped unexpectedly (exit code ${code}).`)));
  });
}

module.exports = { runNativeEngineInWorker };
