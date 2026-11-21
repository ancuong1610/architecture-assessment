const path = require('node:path');
const { devNull } = require('node:os');
const { git, localPath } = require('./snapshot.cjs');

const MAX_TEXT_BYTES = 2 * 1024 * 1024;

async function readBaselineText(root, commit, file, { exactLocal = false } = {}) {
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) || !localPath(file)) return null;

  const options = exactLocal ? { env: { ...process.env, GIT_GRAFT_FILE: devNull, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } } : {};
  const top = (await git(root, ['rev-parse', '--show-toplevel'], options)).trimEnd();
  const prefix = path.relative(top, root).split(path.sep).join('/');
  if (prefix && !localPath(prefix)) return null;
  const relative = prefix ? prefix + '/' + file : file;
  const entry = await git(top, ['ls-tree', '-zl', commit, '--', relative], options);
  const match = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +([0-9]+)\t/.exec(entry);
  if (!match || Number(match[2]) > MAX_TEXT_BYTES) return null;
  const blob = await git(top, ['cat-file', 'blob', match[1]], { ...options, encoding: 'buffer', maxBuffer: MAX_TEXT_BYTES + 1 });
  if (blob.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(blob);
  } catch {
    return null;
  }
}

module.exports = { readBaselineText };
