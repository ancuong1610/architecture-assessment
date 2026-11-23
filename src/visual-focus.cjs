const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { ensureAssessmentIgnored, assessmentTemporary } = require('./repository-hygiene.cjs');
const { VIEW, HISTORY_VIEW, localFile, readJson, validateFocus } = require('./snapshot.cjs');

const FOCUS_LIMIT = 128 * 1024;

function historyFingerprint(graph) {
  return createHash('sha256').update(JSON.stringify([
    graph.history.head, graph.history.base, graph.sourceHash, graph.nodes, graph.edges, graph.changes?.files
  ])).digest('hex');
}

async function publishFocus(root, graph, draft) {
  const report = await readJson(path.resolve(draft), FOCUS_LIMIT);
  return writeFocusDraft(root, graph, report);
}

async function writeFocusDraft(root, graph, report, metadata = {}) {
  const targetPath = graph.history ? HISTORY_VIEW : VIEW;
  const fingerprint = graph.history ? historyFingerprint(graph) : graph.fingerprint;
  const revision = graph.history?.head ?? graph.revision;
  const binding = graph.history ? { baseline: graph.history.base } : {};
  if (graph.history && report?.fingerprint !== fingerprint) {
    throw new Error('Use the fingerprint from the selected historical snapshot.');
  }
  const focus = validateFocus(report, { ...graph, fingerprint });
  const contents = JSON.stringify({ ...metadata, version: 1, revision, fingerprint, ...binding, ...focus }, null, 2) + '\n';
  if (Buffer.byteLength(contents) > FOCUS_LIMIT) throw new Error('The published focus view exceeds the 128 KiB loader limit.');
  const target = path.join(root, targetPath);
  const parent = path.dirname(target);
  await fs.mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (await fs.realpath(parent) !== parent) throw new Error('The focus folder must be inside the workspace and cannot be a symlink.');
  await ensureAssessmentIgnored(parent);
  const temporary = assessmentTemporary(parent, 'view');
  try {
    await fs.writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return { focus: targetPath, nodes: focus.nodes.length };
}

async function historyFocus(root, graph) {
  const file = await localFile(root, HISTORY_VIEW);
  if (!file) return undefined;
  const report = await readJson(file, FOCUS_LIMIT);
  const fingerprint = historyFingerprint(graph);
  if (report?.revision !== graph.history.head || report?.baseline !== graph.history.base || report?.fingerprint !== fingerprint) return undefined;
  return validateFocus(report, { ...graph, fingerprint });
}

module.exports = { HISTORY_VIEW, historyFingerprint, publishFocus, historyFocus, writeFocusDraft };
