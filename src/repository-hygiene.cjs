'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ASSESSMENT_IGNORE = '# Written by Architecture Assessment. claims.json is meant to be committed and shared.\n' +
  'view.json\nmodel.json\nhistory-view.json\nselection.json\nclaims.previous.json\n.claims-*\nstate/\ngit/\n';

function assessmentTemporary(folder, artifact) {
  // Keep same-directory staging files covered by the shared ignore rules.
  return path.join(folder, `.claims-${artifact}-${randomUUID()}.tmp`);
}

// Link a complete file into place: competing processes cannot replace a user's ignore file.
async function ensureAssessmentIgnored(directory) {
  let folder = path.resolve(directory);
  while (path.basename(folder) !== '.architecture-assessment') {
    const parent = path.dirname(folder);
    if (parent === folder) return;
    folder = parent;
  }
  const target = path.join(folder, '.gitignore');
  try {
    await fs.lstat(target);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = assessmentTemporary(folder, 'ignore');
  try {
    await fs.writeFile(temporary, ASSESSMENT_IGNORE, { flag: 'wx', mode: 0o600 });
    await fs.link(temporary, target).catch(error => { if (error.code !== 'EEXIST') throw error; });
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

module.exports = { ensureAssessmentIgnored, assessmentTemporary };
