'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const PREVIOUS_IGNORE = '# Written by Architecture Assessment. claims.json is meant to be committed and shared.\n' +
  'view.json\nmodel.json\nhistory-view.json\nselection.json\nclaims.previous.json\n.claims-*\nstate/\ngit/\n';
const ASSESSMENT_IGNORE = PREVIOUS_IGNORE + 'branch-summary.json\n';

function assessmentTemporary(folder, artifact) {
  // Keep same-directory staging files covered by the shared ignore rules.
  return path.join(folder, `.claims-${artifact}-${randomUUID()}.tmp`);
}

// Install a complete file and upgrade only the exact previous generated contents.
async function ensureAssessmentIgnored(directory) {
  let folder = path.resolve(directory);
  while (path.basename(folder) !== '.architecture-assessment') {
    const parent = path.dirname(folder);
    if (parent === folder) return;
    folder = parent;
  }
  const target = path.join(folder, '.gitignore');
  let upgrade = false;
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size !== Buffer.byteLength(PREVIOUS_IGNORE) ||
        await fs.readFile(target, 'utf8') !== PREVIOUS_IGNORE) return;
    upgrade = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = assessmentTemporary(folder, 'ignore');
  try {
    await fs.writeFile(temporary, ASSESSMENT_IGNORE, { flag: 'wx', mode: 0o600 });
    if (upgrade) {
      if (await fs.readFile(target, 'utf8') === PREVIOUS_IGNORE) await fs.rename(temporary, target);
    } else {
      await fs.link(temporary, target).catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

module.exports = { ensureAssessmentIgnored, assessmentTemporary };
