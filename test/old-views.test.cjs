const test = require('node:test');
const assert = require('node:assert/strict');
const { contributes } = require('../package.json');

test('the older screens stay out of the command palette until the user turns them on', () => {
  const setting = contributes.configuration.properties['architectureAssessment.showOldViews'];
  assert.equal(setting.type, 'boolean');
  assert.equal(setting.default, false);
  const hidden = (contributes.menus.commandPalette ?? []).filter(entry => entry.when === 'config.architectureAssessment.showOldViews');
  assert.deepEqual(hidden.map(entry => entry.command).sort(), ['openAssessment', 'openHistory', 'openProjectGuide', 'openPullRequests', 'openReview']
    .map(name => 'architectureAssessment.' + name).sort());
});
