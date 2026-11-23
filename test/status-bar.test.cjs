'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');

test('activation adds a status bar entry that opens the map, so the view is discoverable without the command palette', () => {
  const disposable = { dispose() {} };
  const items = [];
  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    commands: { registerCommand: () => disposable },
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: '/tmp/x' } }],
      registerTextDocumentContentProvider: () => disposable,
      onDidCloseTextDocument: () => disposable,
    },
    window: {
      createStatusBarItem(alignment, priority) {
        const item = { alignment, priority, shown: false, show() { this.shown = true; }, dispose() {} };
        items.push(item);
        return item;
      },
    },
  };
  const load = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? vscode : load.call(this, id, ...args); };
  const context = { subscriptions: [] };
  try {
    delete require.cache[require.resolve('../src/extension.cjs')];
    require('../src/extension.cjs').activate(context);
  } finally {
    Module._load = load;
  }
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.command, 'architectureAssessment.open');
  assert.match(item.text, /Architecture/);
  assert.match(item.tooltip, /Open the architecture map/);
  assert.equal(item.shown, true);
  assert.ok(context.subscriptions.includes(item));
});
