const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectFacts } = require('../src/engine/facts.cjs');

test('a call path goes on through a local callback that uses self', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-'));
  fs.writeFileSync(path.join(root, 'radio.py'), ['class Radio:', '    def send(self, data):', '        def later():',
    '            self._write(data)', '        self._queue(later)', '', '    def _queue(self, job):', '        job()', '',
    '    def _write(self, data):', '        return data', ''].join('\n'));
  const facts = await collectFacts(root);
  const name = id => facts.symbols.get(id).qualifiedName;
  const calls = facts.calls.map(call => `${name(call.from)} -> ${name(call.to)}`);
  assert.ok(calls.includes('Radio.send -> Radio.send.later'), calls.join(', '));
  assert.ok(calls.includes('Radio.send.later -> Radio._write'), calls.join(', '));
});
