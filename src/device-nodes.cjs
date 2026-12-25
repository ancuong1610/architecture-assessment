'use strict';

// Hardware a library talks to is not in its source, so no analysis can cluster it. An import of a known device
// library is the evidence: it adds one outside box per device and an arrow from the importing box.
const fs = require('node:fs/promises');
const path = require('node:path');

const DEVICES = [
  { id: 'device:bluetooth', title: 'Bluetooth device', label: 'Bluetooth', python: ['bleak', 'bluepy', 'bluetooth'],
    node: ['@abandonware/noble', 'noble', 'node-ble'] },
  { id: 'device:serial', title: 'Serial device', label: 'serial port', python: ['serial'], node: ['serialport'] },
  { id: 'device:usb', title: 'USB device', label: 'USB', python: ['usb', 'hid'], node: ['usb', 'node-hid'] }
];
const SKIP = /(?:^|\/)(?:tests?|__tests__|examples?|demos?|docs?|scripts)\/|(?:^|\/)test_[^/]*$|[._](?:test|spec)\.[^/]+$/i;
const PYTHON = /\.py$/i;
const SCRIPT = /\.[cm]?[jt]sx?$/i;
const MAX_BYTES = 1024 * 1024;
const PYTHON_IMPORT = /^\s*(?:from\s+([A-Za-z_]\w*)[\w.]*\s+import\b|import\s+([A-Za-z_]\w*))/;
const SCRIPT_IMPORT = /^(?!\s*(?:\/\/|\*|\/\*)).*?(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/;

function importsOf(file, text) {
  const python = PYTHON.test(file);
  return text.split('\n').flatMap((row, index) => {
    const match = row.match(python ? PYTHON_IMPORT : SCRIPT_IMPORT);
    const name = match && (match[1] ?? match[2]);
    const device = name && DEVICES.find(item => (python ? item.python : item.node).includes(name));
    return device ? [{ device, library: name, line: index + 1 }] : [];
  });
}

const depthOf = (nodes, node) => {
  let depth = 0;
  for (let parent = node.parent; parent && depth < nodes.size; parent = nodes.get(parent)?.parent) depth++;
  return depth;
};

async function attachDeviceNodes(model, root) {
  const nodes = new Map(model.nodes.map(node => [node.id, node]));
  // The deepest box holding each file; the view lifts its arrow to whatever level is shown.
  const holder = new Map();
  for (const node of [...model.nodes].sort((a, b) => depthOf(nodes, a) - depthOf(nodes, b))) {
    for (const file of node.files ?? []) holder.set(file, node.id);
  }
  const found = new Map();
  for (const [file, from] of [...holder].sort(([a], [b]) => a.localeCompare(b))) {
    if (SKIP.test(file) || !(PYTHON.test(file) || SCRIPT.test(file))) continue;
    let text;
    try {
      const target = path.join(root, file);
      if ((await fs.stat(target)).size > MAX_BYTES) continue;
      text = await fs.readFile(target, 'utf8');
    } catch { continue; }
    for (const { device, library, line } of importsOf(file, text)) {
      if (!found.has(device)) found.set(device, { libraries: new Set(), rows: new Map() });
      const entry = found.get(device);
      entry.libraries.add(library);
      if (!entry.rows.has(from)) entry.rows.set(from, []);
      entry.rows.get(from).push({ file, line });
    }
  }
  for (const [device, { libraries, rows }] of found) {
    model.nodes.push({ id: device.id, parent: null, kind: 'external', title: device.title,
      description: `Hardware outside this code, reached through ${[...libraries].sort().join(', ')}.`,
      files: [], methods: [], children: [], canExpand: false, source: 'library', split: false });
    for (const [from, evidence] of rows) {
      (model.flows ??= []).push({ id: JSON.stringify([from, device.id]), from, to: device.id, kind: 'device',
        label: device.label, evidence, projections: [{ from, to: device.id, rows: evidence }] });
    }
  }
  return model;
}

module.exports = { attachDeviceNodes };
