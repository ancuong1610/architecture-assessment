'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { constants: { X_OK } } = require('node:fs');

async function findExecutable(executable) {
  if (typeof executable !== 'string' || !executable.trim() || executable.includes('\0')) return undefined;
  const names = /[/\\]/.test(executable) ? [path.resolve(executable)] : (process.env.PATH ?? '').split(path.delimiter)
    .filter(Boolean).map(directory => path.resolve(directory, executable));
  const suffixes = process.platform === 'win32' && !path.extname(executable) ? (process.env.PATHEXT ?? '.EXE').split(';') : [''];
  for (const name of names) {
    for (const suffix of suffixes) {
      const file = name + suffix;
      if (await fs.access(file, X_OK).then(async () => (await fs.stat(file)).isFile()).catch(() => false)) return file;
    }
  }
}

// The claimsEngine setting picks the CLI. An unset setting falls back from a missing Codex to Claude.
async function selectEngine(vscode, folderUri, lookup = findExecutable) {
  const config = vscode.workspace.getConfiguration?.('architectureAssessment', folderUri);
  const find = engine => lookup(config?.get(`${engine}Executable`, engine) ?? engine);
  let engine = config?.get('claimsEngine', 'codex') ?? 'codex';
  let executable = await find(engine);
  const setting = config?.inspect?.('claimsEngine');
  if (!executable && engine === 'codex' && ![setting?.globalValue, setting?.workspaceValue, setting?.workspaceFolderValue]
    .some(value => value !== undefined)) {
    executable = await find('claude');
    if (executable) engine = 'claude';
  }
  return { engine, executable };
}

module.exports = { findExecutable, selectEngine };
