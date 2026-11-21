const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { readJson } = require('./snapshot.cjs');
const { importCodeBoarding } = require('./codeboarding.cjs');

const exec = promisify(execFile);
const FORMATS = new Set(['md', 'html', 'mdx', 'rst']);

async function renderBoardingDocs(analysisFile, outputParent, {
  format = 'md', executable = 'codeboarding-render', signal
} = {}) {
  if (!FORMATS.has(format)) throw new Error('Choose a CodeBoarding documentation format: md, html, mdx, or rst.');
  if (signal?.aborted) throw new Error('CodeBoarding documentation rendering was cancelled.');

  let analysis;
  try {
    analysis = await readJson(path.resolve(analysisFile));
    const repoName = analysis?.metadata?.repo_name;
    if (typeof repoName !== 'string' || !repoName.trim()) throw new Error('Missing metadata.repo_name.');
    importCodeBoarding(analysis, repoName);
  } catch {
    throw new Error('Expected a valid, size-limited CodeBoarding analysis.json with metadata.repo_name.');
  }
  if (analysis.metadata.format_version !== 'v1') {
    throw new Error('Documentation rendering requires a CodeBoarding v1 analysis.json. Generate a fresh export.');
  }

  const outputRoot = await fs.realpath(outputParent);
  const directory = await fs.mkdtemp(path.join(outputRoot, 'codeboarding-docs-'));
  try {
    // Render the validated snapshot even if the original export changes during rendering.
    const input = path.join(directory, 'analysis.json');
    await fs.writeFile(input, JSON.stringify(analysis), { flag: 'wx', mode: 0o600 });
    try {
      const command = executable.includes(path.sep) ? path.resolve(executable) : executable;
      await exec(command, [input, '--format', format, '--output-dir', directory], {
        cwd: directory,
        env: { ...process.env, CODEBOARDING_TELEMETRY: 'false', DO_NOT_TRACK: '1' },
        timeout: 60_000,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
        windowsHide: true,
        signal
      });
    } catch (error) {
      if (signal?.aborted) throw new Error('CodeBoarding documentation rendering was cancelled.');
      if (error.code === 'ENOENT') throw new Error('Install the official codeboarding-render executable or configure its path.');
      if (error.killed && error.signal === 'SIGKILL') throw new Error('CodeBoarding documentation rendering exceeded its time limit.');
      throw new Error('CodeBoarding could not render documentation from this export.');
    }

    const overview = path.join(directory, `overview.${format}`);
    if (await fs.realpath(directory) !== directory || !(await fs.lstat(overview).catch(() => undefined))?.isFile()) {
      throw new Error('CodeBoarding did not produce a regular overview file.');
    }
    await fs.unlink(input);
    return { directory, overview };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { renderBoardingDocs };
