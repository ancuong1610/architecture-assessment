'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { openHistoryPanel } = require('../src/history-view.cjs');

function fakeVscode() {
  const created = [];
  const event = () => () => ({ dispose() {} });
  const vscode = {
    ViewColumn: { Active: -1 },
    Uri: { joinPath: (...parts) => parts.join('/'), file: file => ({ fsPath: file }) },
    RelativePattern: class { constructor(root, pattern) { Object.assign(this, { root, pattern }); } },
    workspace: {
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      getConfiguration: () => ({ get: (key, fallback) => fallback, inspect: () => undefined })
    },
    window: {
      createWebviewPanel() {
        const disposers = [];
        const panel = {
          revealed: 0,
          reveal() { this.revealed++; },
          webview: { html: '', cspSource: 'vscode', asWebviewUri: uri => uri, postMessage: async () => true,
            onDidReceiveMessage: () => ({ dispose() {} }) },
          onDidDispose(listener) { disposers.push(listener); return { dispose() {} }; },
          dispose() { for (const listener of disposers) listener(); }
        };
        created.push(panel);
        return panel;
      }
    }
  };
  event();
  return { vscode, created };
}

test('opening History twice for one workspace reveals the existing panel', () => {
  const { vscode, created } = fakeVscode();
  const context = { extensionUri: 'ext' };
  const first = openHistoryPanel(vscode, context, '/repo', () => ({}));
  const second = openHistoryPanel(vscode, context, '/repo', () => ({}));
  assert.equal(created.length, 1);
  assert.equal(second, first);
  assert.equal(first.revealed, 1);
  first.dispose();
  openHistoryPanel(vscode, context, '/repo', () => ({}));
  assert.equal(created.length, 2, 'a closed panel is replaced by a new one');
});
