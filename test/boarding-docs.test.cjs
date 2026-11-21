const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { renderBoardingDocs } = require('../src/boarding-docs.cjs');

async function fixture(t, body) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'boarding-docs-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outputParent = path.join(root, 'exports with spaces; literal');
  const executable = path.join(root, 'fake renderer');
  const analysisFile = path.join(root, 'analysis.json');
  const analysis = JSON.stringify({ metadata: { repo_name: 'Example', format_version: 'v1' }, components: [] });
  await fs.mkdir(outputParent);
  await fs.writeFile(analysisFile, analysis);
  await fs.writeFile(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return { root, outputParent, executable, analysisFile, analysis };
}

test('renders the validated export in a unique directory with literal arguments', async t => {
  const { root, outputParent, executable, analysisFile, analysis } = await fixture(t, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const directory = process.cwd();
    assert.deepEqual(args, [path.join(directory, 'analysis.json'), '--format', 'html', '--output-dir', directory]);
    assert.equal(JSON.parse(fs.readFileSync(args[0], 'utf8')).metadata.repo_name, 'Example');
    fs.writeFileSync(path.join(directory, 'overview.html'), '<h1>Example</h1>');
  `);
  const existing = path.join(outputParent, 'overview.html');
  await fs.writeFile(existing, 'Keep me');
  const alias = path.join(root, 'alias');
  await fs.symlink(outputParent, alias, 'dir');
  const options = { executable, format: 'html' };
  const [first, second] = await Promise.all([
    renderBoardingDocs(analysisFile, alias, options), renderBoardingDocs(analysisFile, outputParent, options)
  ]);
  assert.notEqual(first.directory, second.directory);
  for (const result of [first, second]) {
    assert.equal(path.dirname(result.directory), outputParent);
    assert.equal(result.overview, path.join(result.directory, 'overview.html'));
    assert.equal(await fs.readFile(result.overview, 'utf8'), '<h1>Example</h1>');
    assert.deepEqual(await fs.readdir(result.directory), ['overview.html']);
  }
  assert.equal(await fs.readFile(existing, 'utf8'), 'Keep me');
  assert.equal(await fs.readFile(analysisFile, 'utf8'), analysis);
});

test('rejects unsupported formats and invalid exports before executing', async t => {
  const { outputParent, executable, analysisFile } = await fixture(t, 'throw Error("Renderer should never start");');
  await assert.rejects(renderBoardingDocs(analysisFile, outputParent, { executable, format: '../../bad' }), /format/);
  for (const invalid of [{ components: [] }, { metadata: { repo_name: 'Example' }, components: [{}] }]) {
    await fs.writeFile(analysisFile, JSON.stringify(invalid));
    await assert.rejects(renderBoardingDocs(analysisFile, outputParent, { executable }), /valid.*analysis.json/);
  }
  await fs.writeFile(analysisFile, JSON.stringify({ metadata: { repo_name: 'Example' }, components: [] }));
  await assert.rejects(renderBoardingDocs(analysisFile, outputParent, { executable }), /requires a CodeBoarding v1/);
  assert.deepEqual(await fs.readdir(outputParent), []);
});

test('rejects missing and symlinked overviews and removes incomplete output', async t => {
  const { outputParent, executable, analysisFile } = await fixture(t, '');
  await assert.rejects(renderBoardingDocs(analysisFile, outputParent, { executable }), /regular overview/);
  await fs.writeFile(executable, `#!${process.execPath}\nrequire('node:fs').symlinkSync(process.argv[2], 'overview.md');\n`);
  await assert.rejects(renderBoardingDocs(analysisFile, outputParent, { executable }), /regular overview/);
  assert.deepEqual(await fs.readdir(outputParent), []);
});

test('sanitizes renderer failures and cleans partial files', async t => {
  const { outputParent, executable, analysisFile } = await fixture(t, `
    require('node:fs').writeFileSync('overview.md', 'Partial');
    console.error('Sensitive renderer output');
    process.exitCode = 2;
  `);
  await assert.rejects(renderBoardingDocs(analysisFile, outputParent, { executable }), {
    message: 'CodeBoarding could not render documentation from this export.'
  });
  assert.deepEqual(await fs.readdir(outputParent), []);
});
