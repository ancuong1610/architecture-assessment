'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { constants: { X_OK } } = require('node:fs');

const isExecutableFile = file => fs.access(file, X_OK).then(async () => (await fs.stat(file)).isFile()).catch(() => false);

// GUI-launched VS Code often has a short PATH, so tools installed in the usual user directories are looked up too.
function toolDirectories({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'win32') {
    const profile = env.USERPROFILE || home;
    const local = env.LOCALAPPDATA || path.win32.join(profile, 'AppData', 'Local');
    const programs = env.ProgramFiles || 'C:\\Program Files';
    return [path.win32.join(profile, '.local', 'bin'), path.win32.join(profile, '.cargo', 'bin'),
      path.win32.join(local, 'Programs'), path.win32.join(local, 'Programs', 'Git', 'cmd'),
      path.win32.join(programs, 'Git', 'cmd'), path.win32.join(programs, 'Git', 'bin')];
  }
  return [path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
}

// PATH first, then the common install directories. Returns an absolute file or undefined.
async function findTool(name, { platform = process.platform, env = process.env, home, check = isExecutableFile } = {}) {
  if (typeof name !== 'string' || !name.trim() || name.includes('\0') || /[/\\]/.test(name)) return undefined;
  const p = platform === 'win32' ? path.win32 : path;
  const pathDirectories = (env.PATH ?? '').split(p.delimiter).filter(Boolean);
  const directories = [...new Set([...pathDirectories, ...toolDirectories({ platform, env, home })])];
  const suffixes = platform === 'win32' && !path.extname(name) ? (env.PATHEXT ?? '.EXE').split(';') : [''];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const file = p.resolve(directory, name + suffix);
      if (await check(file)) return file;
    }
  }
}

async function findExecutable(executable) {
  if (typeof executable !== 'string' || !executable.trim() || executable.includes('\0')) return undefined;
  if (!/[/\\]/.test(executable)) return findTool(executable);
  const file = path.resolve(executable);
  const suffixes = process.platform === 'win32' && !path.extname(executable) ? (process.env.PATHEXT ?? '.EXE').split(';') : [''];
  for (const suffix of suffixes) {
    if (await isExecutableFile(file + suffix)) return file + suffix;
  }
}

// An explicit claimsEngine setting always wins. When it is unset, prefer Claude, then Codex, whichever is installed.
async function selectEngine(vscode, folderUri, lookup = findExecutable) {
  const config = vscode.workspace.getConfiguration?.('architectureAssessment', folderUri);
  const find = engine => lookup(config?.get(`${engine}Executable`, engine) ?? engine);
  const setting = config?.inspect?.('claimsEngine');
  const explicit = [setting?.globalValue, setting?.workspaceValue, setting?.workspaceFolderValue].find(value => value !== undefined);
  if (explicit === 'claude' || explicit === 'codex') return { engine: explicit, executable: await find(explicit) };
  const claude = await find('claude');
  if (claude) return { engine: 'claude', executable: claude };
  const codex = await find('codex');
  return codex ? { engine: 'codex', executable: codex } : { engine: 'claude', executable: undefined };
}

module.exports = { findExecutable, findTool, selectEngine, toolDirectories };
