const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { listCodexSessions } = require('../src/codex-sessions.cjs');

async function fixture(t, fakeServer, data) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'architecture-codex-sessions-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const executable = path.join(directory, 'fake-codex');
  await fs.mkdir(workspace);
  const root = await fs.realpath(workspace);
  const source = `#!/usr/bin/env node\n(${fakeServer.toString()})(${JSON.stringify(data)});\n`;
  await fs.writeFile(executable, source, { mode: 0o700 });
  return { directory, workspace, root, executable };
}

test('lists bounded workspace-scoped metadata using the local read-only protocol', async t => {
  const key = 'ARCHITECTURE_SESSION_FIXTURE_PRIVATE_ENV';
  const previous = process.env[key];
  process.env[key] = 'private credential';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const { directory, workspace, root, executable } = await fixture(t, function main() {
    const assert = require('node:assert/strict');
    const readline = require('node:readline');
    const path = require('node:path');
    const cwd = process.cwd();
    const uuid = suffix => '12345678-1234-7234-8234-' + String(suffix).padStart(12, '0');
    const valid = { id: uuid(1), cwd, updatedAt: 1780000000, status: { type: 'idle' } };
    const messages = [
      { id: 1, method: 'initialize', params: {
        clientInfo: { name: 'architecture-assessment', version: '1' }, capabilities: { explicitGatewayOauth: true }
      } },
      { method: 'initialized' },
      { id: 2, method: 'thread/list', params: {
        cwd, currentAccountOnly: true, archived: false, limit: 30, sortKey: 'updated_at',
        sourceKinds: ['cli', 'vscode', 'appServer', 'exec'], useStateDbOnly: true
      } }
    ];
    assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
    assert.equal(process.env.ARCHITECTURE_SESSION_FIXTURE_PRIVATE_ENV, undefined);
    assert.equal(process.env.RUST_LOG, 'off');
    const send = message => process.stdout.write(JSON.stringify(message) + '\n');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line);
      assert.deepEqual(message, messages.shift());
      if (message.id === 1) {
        send({ method: 'notification', params: { preview: 'private' } });
        send({ id: 1, result: { userAgent: 'Codex Desktop/0.169.1 (test)' } });
      }
      if (message.id === 2) {
        const data = [
          { ...valid, cwd: path.join(path.dirname(cwd), 'alias'), name: ' Thiết kế\t🧪 ', preview: 'private', turns: ['private'] },
          { ...valid, name: 'duplicate' },
          { ...valid, id: uuid(2), status: { type: 'active' } },
          { ...valid, id: uuid(3), cwd: path.dirname(cwd) },
          { ...valid, id: uuid(4), cwd: path.join(cwd, 'child') },
          { ...valid, id: uuid(5), cwd: path.join(cwd, 'outside-alias') },
          { ...valid, id: uuid(6), cwd: '.' },
          { ...valid, id: 'arbitrary-session-selector' },
          { ...valid, id: uuid(7), ephemeral: true },
          { ...valid, id: uuid(8), updatedAt: '1780000000' },
          { ...valid, id: uuid(9), name: null, status: { type: 'notLoaded' }, preview: 'private fallback' }
        ];
        while (data.length < 31) data.push({ ...valid, id: uuid(data.length + 20) });
        const response = Buffer.from(JSON.stringify({ id: 2, result: { data, nextCursor: 'ignore' } }) + '\n');
        const split = response.indexOf(Buffer.from('🧪')) + 2;
        process.stdout.write(response.subarray(0, split));
        setTimeout(() => process.stdout.write(response.subarray(split)), 10);
      }
    });
  });
  await fs.mkdir(path.join(root, 'child'));
  await fs.symlink(root, path.join(directory, 'alias'), 'dir');
  await fs.symlink(directory, path.join(root, 'outside-alias'), 'dir');
  const result = await listCodexSessions(workspace, { executable });
  assert.equal(result.length, 21);
  assert.deepEqual(result.slice(0, 2), [
    { id: '12345678-1234-7234-8234-000000000001', name: 'Thiết kế 🧪', updatedAt: 1780000000 },
    { id: '12345678-1234-7234-8234-000000000009', updatedAt: 1780000000 }
  ]);
  assert.equal(result.at(-1).id, '12345678-1234-7234-8234-000000000049');
});

test('contains RPC errors and oversized responses without exposing process output', async t => {
  await t.test('JSON-RPC failure', async subtest => {
    const { root, executable } = await fixture(subtest, function main() {
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id } = JSON.parse(line);
        if (id === 1) console.log(JSON.stringify({ id, result: { userAgent: 'codex_cli_rs/0.170.0 (test)' } }));
        if (id === 2) {
          console.error('private diagnostic');
          console.log(JSON.stringify({ id, error: { message: 'private RPC error' } }));
        }
      });
    });
    await assert.rejects(listCodexSessions(root, { executable }), {
      message: 'The Codex CLI could not list sessions for this workspace.'
    });
  });
  await t.test('oversized output', async subtest => {
    const { root, executable } = await fixture(subtest, function main() {
      process.stdout.write('x'.repeat(1024 * 1024 + 1));
    });
    await assert.rejects(listCodexSessions(root, { executable }), {
      message: 'The Codex CLI session list exceeded its size limit.'
    });
  });
});

test('rejects a CLI version that cannot guarantee account-scoped discovery', async t => {
  for (const userAgent of ['Codex Desktop/0.169.0 (test)', 'codex_cli_rs/0.169.1-alpha.1', undefined]) {
    const { root, executable } = await fixture(t, function main(userAgent) {
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line);
        if (method !== 'initialize') process.exit(1);
        console.log(JSON.stringify({ id, result: { userAgent } }));
      });
    }, userAgent);
    await assert.rejects(listCodexSessions(root, { executable }), {
      message: 'Codex session discovery requires Codex CLI 0.169.1 or later.'
    });
  }
});

test('reports an unavailable executable without exposing its configured path', async t => {
  const { root, executable } = await fixture(t, function main() {});
  await fs.rm(executable);
  await assert.rejects(listCodexSessions(root, { executable }), {
    message: 'Could not start or communicate with the Codex CLI.'
  });
});

test('cancels before launch and terminates an in-flight lookup', async t => {
  const { root, executable } = await fixture(t, function main() {
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync('pid', String(process.pid));
    setInterval(() => {}, 1000);
  });
  await assert.rejects(listCodexSessions(root, { executable, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const pidFile = path.join(root, 'pid');
  await assert.rejects(fs.stat(pidFile), { code: 'ENOENT' });

  const controller = new AbortController();
  const lookup = listCodexSessions(root, { executable, signal: controller.signal });
  const expected = assert.rejects(lookup, { name: 'AbortError' });
  let pid;
  try {
    // Under a full parallel test run, starting the fake CLI can take more than a second.
    for (let attempt = 0; attempt < 500 && !pid; attempt++) {
      pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
      if (!pid) await delay(10);
    }
    assert.ok(pid, 'The fake CLI started');
  } finally {
    controller.abort();
    await expected;
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, 'ESRCH');
      return;
    }
    await delay(10);
  }
  assert.fail('The fake CLI was still running after cancellation');
});
