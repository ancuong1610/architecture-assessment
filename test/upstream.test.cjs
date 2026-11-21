const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { runUpstream } = require('../src/upstream.cjs');

async function fixture(t, body) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'upstream-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'project with spaces; literal');
  await fs.mkdir(root);
  const executable = path.join(directory, 'fake-codeboarding');
  await fs.writeFile(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return { root, executable, directory };
}

test('official argv, external private cwd, telemetry opt-out, literal paths and cleanup', async t => {
  const { root, executable, directory } = await fixture(t, `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--output-dir') + 1];
    fs.writeFileSync(path.join(path.dirname(args[2]), 'observed.json'), JSON.stringify({
      args, cwd: process.cwd(), mode: fs.statSync(output).mode & 0o777,
      telemetry: process.env.CODEBOARDING_TELEMETRY, dnt: process.env.DO_NOT_TRACK,
      provider: process.env.UPSTREAM_TEST_PROVIDER
    }));
    console.error('SECRET-provider-key-which-must-not-be-repeated');
    console.log('SECRET-source-excerpt');
    fs.writeFileSync(path.join(output, 'analysis.json'), JSON.stringify({
      metadata: { format_version: 'v1' }, components: [{ component_id: 'one', name: 'One' }]
    }));
  `);
  const previous = process.env.UPSTREAM_TEST_PROVIDER;
  process.env.UPSTREAM_TEST_PROVIDER = 'ollama-test';
  t.after(() => {
    if (previous === undefined) delete process.env.UPSTREAM_TEST_PROVIDER;
    else process.env.UPSTREAM_TEST_PROVIDER = previous;
  });
  const messages = [];
  const result = await runUpstream(root, { executable, onOutput: message => messages.push(message) });
  assert.equal(result.analysis.components[0].name, 'One');
  const observed = JSON.parse(await fs.readFile(path.join(directory, 'observed.json')));
  assert.deepEqual(observed.args, ['full', '--local', await fs.realpath(root), '--output-dir', observed.cwd, '--project-name', path.basename(root)]);
  assert.equal(observed.mode, 0o700);
  assert.equal(observed.telemetry, 'false');
  assert.equal(observed.dnt, '1');
  assert.equal(observed.provider, 'ollama-test');
  assert.ok(!observed.cwd.startsWith(root + path.sep));
  await assert.rejects(fs.stat(observed.cwd), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(root), []);
  assert.ok(messages.length > 0);
  assert.ok(messages.every(message => !message.includes('SECRET')));
});

test('missing CLI gives a safe actionable error', async t => {
  const { root, directory } = await fixture(t, '');
  await assert.rejects(runUpstream(root, { executable: path.join(directory, 'missing') }), { code: 'UPSTREAM_MISSING_CLI' });
});

for (const [label, status, output, code] of [
  ['missing provider', 1, 'No LLM provider selected. SECRET-key', 'UPSTREAM_PROVIDER_CONFIG'],
  ['rejected provider', 2, 'AuthenticationError SECRET-key', 'UPSTREAM_PROVIDER_AUTH'],
  ['quota', 3, 'SECRET-key', 'UPSTREAM_PROVIDER_QUOTA'],
  ['generic failure', 7, 'SECRET-key', 'UPSTREAM_EXIT']
]) {
  test(label + ' is classified without exposing raw output', async t => {
    const { root, executable } = await fixture(t, `console.error(${JSON.stringify(output)}); process.exit(${status});`);
    await assert.rejects(runUpstream(root, { executable }), error => {
      assert.equal(error.code, code);
      assert.ok(!JSON.stringify(error).includes('SECRET'));
      assert.ok(!error.message.includes('SECRET'));
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

for (const [label, content] of [
  ['missing', null], ['malformed', '{'], ['unknown version', JSON.stringify({ metadata: { format_version: 'v99' }, components: [] })],
  ['invalid component', JSON.stringify({ components: [{ name: 'No ID' }] })]
]) {
  test(label + ' analysis output is rejected', async t => {
    const { root, executable } = await fixture(t, content === null ? '' : `
      require('node:fs').writeFileSync(require('node:path').join(process.cwd(), 'analysis.json'), ${JSON.stringify(content)});
    `);
    await assert.rejects(runUpstream(root, { executable }), { code: 'UPSTREAM_INVALID_OUTPUT' });
  });
}

test('output symlinks are rejected', async t => {
  const { root, executable } = await fixture(t, `
    const fs = require('node:fs');
    fs.writeFileSync('other.json', JSON.stringify({ components: [] }));
    fs.symlinkSync('other.json', 'analysis.json');
  `);
  await assert.rejects(runUpstream(root, { executable }), { code: 'UPSTREAM_INVALID_OUTPUT' });
});

test('cancellation terminates the CLI and cleans its working directory', async t => {
  const { root, executable, directory } = await fixture(t, `
    const args = process.argv.slice(2);
    require('node:fs').writeFileSync(require('node:path').join(require('node:path').dirname(args[2]), 'running.json'), JSON.stringify({cwd: process.cwd(), pid: process.pid}));
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const running = runUpstream(root, { executable, signal: controller.signal });
  const rejected = assert.rejects(running, { code: 'UPSTREAM_CANCELLED' });
  let observed;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { observed = JSON.parse(await fs.readFile(path.join(directory, 'running.json'))); break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(observed, 'fake CLI started');
  controller.abort();
  await rejected;
  await assert.rejects(fs.stat(observed.cwd), { code: 'ENOENT' });
  assert.throws(() => process.kill(observed.pid, 0), { code: 'ESRCH' });
});

test('execution has a bounded time budget', async t => {
  const { root, executable } = await fixture(t, 'setInterval(() => {}, 1000);');
  await assert.rejects(runUpstream(root, { executable, timeoutMs: 30 }), { code: 'UPSTREAM_TIMEOUT' });
});

test('pre-cancelled invocation never starts', async t => {
  const { root, executable } = await fixture(t, 'throw new Error("must not start");');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runUpstream(root, { executable, signal: controller.signal }), { code: 'UPSTREAM_CANCELLED' });
});

test('localModel selects loopback Ollama and isolates provider credentials and configuration', async t => {
  const { root, executable } = await fixture(t, `
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    assert.equal(process.env.OLLAMA_BASE_URL, 'http://127.0.0.1:11434');
    assert.equal(process.env.AGENT_MODEL, 'qwen3:8b');
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.HTTPS_PROXY, undefined);
    assert.equal(process.env.OLLAMA_HOST, undefined);
    assert.equal(process.env.OLLAMA_API_KEY, undefined);
    assert.equal(path.dirname(process.env.HOME), process.cwd());
    assert.equal(fs.existsSync(path.join(process.env.HOME, '.codeboarding', 'config.toml')), false);
    fs.writeFileSync('analysis.json', JSON.stringify({ components: [] }));
  `);
  const keys = ['OPENAI_API_KEY', 'HTTPS_PROXY', 'OLLAMA_HOST', 'OLLAMA_API_KEY'];
  const previous = keys.map(key => [key, process.env[key]]);
  for (const key of keys) process.env[key] = 'SECRET';
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const result = await runUpstream(root, { executable, localModel: 'qwen3:8b' });
  assert.deepEqual(result.analysis.components, []);
  await assert.rejects(runUpstream(root, { executable, localModel: '--remote evil' }), { code: 'UPSTREAM_PROVIDER_CONFIG' });
});

test('successful CLI completes when a descendant inherits its output streams', { skip: process.platform === 'win32' }, async t => {
  const { root, executable } = await fixture(t, `
    const { spawn } = require('node:child_process');
    require('node:fs').writeFileSync('analysis.json', JSON.stringify({ components: [{ component_id: 'one', name: 'One' }] }));
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }).unref();
  `);
  const { analysis } = await runUpstream(root, { executable, timeoutMs: 2500 });
  assert.equal(analysis.components[0].name, 'One');
});

test('detached descendants cannot delay settlement by keeping output streams open', { skip: process.platform === 'win32' }, async t => {
  const { root, executable, directory } = await fixture(t, `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const path = require('node:path');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit', detached: true });
    fs.writeFileSync(path.join(path.dirname(process.argv[4]), 'pid'), String(child.pid));
    fs.writeFileSync('analysis.json', JSON.stringify({ components: [{ component_id: 'one', name: 'One' }] }));
    child.unref();
  `);
  try {
    const { analysis } = await runUpstream(root, { executable, timeoutMs: 1500 });
    assert.equal(analysis.components[0].name, 'One');
  } finally {
    const pid = Number(await fs.readFile(path.join(directory, 'pid'), 'utf8').catch(() => ''));
    if (Number.isSafeInteger(pid) && pid > 1) {
      try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

test('passes a bounded depth cap to CodeBoarding', async t => {
  const { root, executable } = await fixture(t, `
    const assert = require('node:assert/strict');
    assert.deepEqual(process.argv.slice(-2), ['--depth-cap', '1']);
    require('node:fs').writeFileSync('analysis.json', JSON.stringify({ components: [] }));
  `);
  assert.deepEqual((await runUpstream(root, { executable, depthCap: 1 })).analysis.components, []);
  await assert.rejects(runUpstream(root, { executable, depthCap: 9 }), { code: 'UPSTREAM_DEPTH' });
});
