'use strict';

const { localGit, historyRefs } = require('./architecture-history.cjs');
const { listBranches } = require('./branch-overview.cjs');

const COMMIT_LIMIT = 200;
const FIELD = '\x1f';
const LOG_FLAGS = ['-z', '--encoding=UTF-8', '--no-color', '--no-notes', '--no-show-signature', '--no-decorate', '--date-order'];

// The commits behind every listed branch, newest first, capped. Branches come sorted by name.
async function readGraph(root, { limit = COMMIT_LIMIT, signal } = {}) {
  const [branches, { defaultRef }] = await Promise.all([listBranches(root), historyRefs(root)]);
  const tips = [...new Set(branches.map(branch => branch.head))];
  let commits = [];
  if (tips.length) {
    const log = await localGit(root, ['log', ...LOG_FLAGS, `--max-count=${limit + 1}`,
      `--format=%H${FIELD}%P${FIELD}%ct${FIELD}%an${FIELD}%s`, ...tips, '--'], { signal, maxBuffer: 16 * 1024 * 1024 });
    commits = log.split('\0').filter(Boolean).map(record => {
      const [sha, parents, time, author, subject] = record.replace(/^\n/, '').split(FIELD);
      return { sha, parents: parents ? parents.split(' ') : [], time: Number(time), author, subject };
    });
  }
  const truncated = commits.length > limit;
  return { branches: branches.map(({ ref, label, head, current, remote }) =>
    ({ ref, label, head, current: !!current, ...(remote && { remote }) })),
  defaultRef, commits: commits.slice(0, limit), truncated, limit };
}

module.exports = { readGraph, COMMIT_LIMIT };
