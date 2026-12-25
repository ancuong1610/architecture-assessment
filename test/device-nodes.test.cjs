const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { attachDeviceNodes } = require('../src/device-nodes.cjs');

function workspace(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const box = (id, files, parent = null) => ({ id, parent, title: id, files, methods: [] });

test('a box importing a Bluetooth library gets an outside device and a flow with the import line', async () => {
  const root = workspace({ 'lib/radio.py': 'import asyncio\nfrom bleak import BleakClient\n', 'lib/core.py': 'x = 1\n' });
  const model = { nodes: [box('lib', ['lib/radio.py', 'lib/core.py']), box('radio', ['lib/radio.py'], 'lib')], flows: [] };
  await attachDeviceNodes(model, root);
  const device = model.nodes.find(node => node.id === 'device:bluetooth');
  assert.equal(device.title, 'Bluetooth device');
  assert.equal(device.kind, 'external');
  assert.equal(device.parent, null);
  assert.match(device.description, /bleak/);
  assert.equal(model.flows.length, 1);
  assert.deepEqual(model.flows[0].projections, [{ from: 'radio', to: 'device:bluetooth', rows: [{ file: 'lib/radio.py', line: 2 }] }]);
  assert.equal(model.flows[0].label, 'Bluetooth');
});

test('tests, examples and look-alike names add no device', async () => {
  const root = workspace({ 'tests/test_radio.py': 'import bleak\n', 'examples/demo.py': 'import bleak\n',
    'lib/a.py': 'from .serial import x\nimport bleaker\n', 'lib/b.js': "// require('serialport')\n" });
  const model = { nodes: [box('all', ['tests/test_radio.py', 'examples/demo.py', 'lib/a.py', 'lib/b.js'])], flows: [] };
  await attachDeviceNodes(model, root);
  assert.equal(model.nodes.length, 1);
  assert.equal(model.flows.length, 0);
});

test('a JavaScript serial port library is found', async () => {
  const root = workspace({ 'src/port.js': "const { SerialPort } = require('serialport');\n" });
  const model = { nodes: [box('src', ['src/port.js'])] };
  await attachDeviceNodes(model, root);
  assert.deepEqual(model.nodes.map(node => node.title), ['src', 'Serial device']);
  assert.equal(model.flows[0].evidence[0].line, 1);
});
