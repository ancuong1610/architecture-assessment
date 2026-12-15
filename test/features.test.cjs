'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  discoverFeatures,
  humaniseSymbolName,
  extractSymbolDocstring,
  resolveSymbolAtPosition,
  findFeaturesForSymbol
} = require('../src/features.cjs');

const SAMPLELIB_FIXTURE = path.join(__dirname, 'fixtures', 'samplelib');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('humaniseSymbolName formats snake_case, camelCase, and Class.method names', () => {
  assert.equal(humaniseSymbolName('set_speed'), 'Set speed');
  assert.equal(humaniseSymbolName('setLightColor'), 'Set light color');
  assert.equal(humaniseSymbolName('DemoHub.connect'), 'Connect (DemoHub)');
  assert.equal(humaniseSymbolName('DemoMotor.set_power'), 'Set power (DemoMotor)');
});

test('extractSymbolDocstring reads Python and JS docstrings at symbol start', () => {
  const py = [
    'class Hub:',
    '    def connect(self):',
    '        """Connect to the sample hub.',
    '',
    '        Raises timeout on failure.',
    '        """',
    '        pass',
  ].join('\n');
  assert.equal(extractSymbolDocstring('hub.py', py, 2, 7), 'Connect to the sample hub.');

  const js = [
    '/**',
    ' * Drive the motor at the given power.',
    ' * Extra details.',
    ' */',
    'export function setPower(power) {',
    '  return power;',
    '}',
  ].join('\n');
  assert.equal(extractSymbolDocstring('motor.js', js, 5, 7), 'Drive the motor at the given power. Extra details.');
});

test('discoverFeatures on SampleLib fixture excludes errors, enums, private/dunder, and harness files', () => {
  const analysis = readJson(path.join(SAMPLELIB_FIXTURE, '.codeboarding', 'analysis.json'));
  const flows = readJson(path.join(SAMPLELIB_FIXTURE, '.architecture-assessment', 'flows.json'));
  const features = discoverFeatures({ analysis, flows });

  assert.ok(features.length > 0, 'should discover features from SampleLib fixture');
  for (const f of features) {
    assert.ok(!f.qualifiedName.split('.').some(seg => seg.startsWith('_')), `private/dunder excluded: ${f.qualifiedName}`);
    assert.ok(!/(?:Error|Exception)$/.test(f.qualifiedName.split('.')[0]), `exception class excluded: ${f.qualifiedName}`);
    assert.ok(!/(?:^|\/)\.(?:specify|kiro|claude|github|cursor)\//.test(f.file), `harness excluded: ${f.file}`);
    assert.notEqual(f.kind, 'CLASS', `bare class should not be a feature: ${f.qualifiedName}`);
    assert.ok(f.filesTouched >= 1);
    assert.ok(Array.isArray(f.files) && f.files.includes(f.file));
    assert.ok(Array.isArray(f.symbols) && f.symbols.includes(f.symbolId));
  }

  // Verify deterministic ranking order: descending rank, then ascending name.
  for (let i = 1; i < features.length; i++) {
    const prev = features[i - 1];
    const cur = features[i];
    assert.ok(
      prev.rank > cur.rank || (prev.rank === cur.rank && prev.name.localeCompare(cur.name, 'en') <= 0),
      `ordering violated between ${prev.name} (${prev.rank}) and ${cur.name} (${cur.rank})`
    );
  }
});

test('discoverFeatures ranks example-used methods first, uses docstrings, and excludes errors/enums/harness', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'features-test-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };

  write('src/hub.py', [
    'from enum import Enum',
    'from dataclasses import dataclass',
    '',
    'class HubError(Exception):',
    '    def format_msg(self):',
    '        return "err"',
    '',
    'class HubState(Enum):',
    '    READY = 1',
    '',
    '@dataclass',
    'class HubInfo:',
    '    name: str',
    '',
    'class DemoHub:',
    '    def connect(self):',
    '        """Connect to the hub."""',
    '        return self._open_ble()',
    '',
    '    def set_speed(self, speed):',
    '        """Send an unregulated speed command over the active BLE transport link to the motor."""',
    '        return self._write_ble(speed)',
    '',
    '    def _open_ble(self):',
    '        pass',
    '',
    '    def _write_ble(self, speed):',
    '        pass',
    '',
    '    def unreferenced_deep(self):',
    '        """Unused deep operation."""',
    '        self._open_ble()',
    '        self._write_ble(1)',
    '        return self._open_ble()',
  ].join('\n'));

  write('src/transport.py', [
    'def open_link():',
    '    return True',
    '',
    'def write_packet(data):',
    '    return data',
  ].join('\n'));

  write('example/demo.py', [
    'from src.hub import DemoHub',
    '',
    'def main():',
    '    hub = DemoHub()',
    '    hub.connect()',
    '    hub.set_speed(50)',
  ].join('\n'));

  write('tests/test_hub.py', [
    'from src.hub import DemoHub',
    '',
    'def test_connect():',
    '    hub = DemoHub()',
    '    hub.connect()',
  ].join('\n'));

  write('.specify/scripts/bash/markdown_sections.py', [
    'def parse_sections():',
    '    return []',
  ].join('\n'));

  const analysis = {
    files: {
      'src/hub.py': {
        methods: {
          HubError: [4, 6, 'CLASS', '', 'c_err'],
          'HubError.format_msg': [5, 6, 'METHOD', '', 'm_err'],
          HubState: [8, 9, 'CLASS', '', 'c_enum'],
          HubInfo: [11, 13, 'CLASS', '', 'c_dc'],
          DemoHub: [15, 34, 'CLASS', '', 'c_hub'],
          'DemoHub.connect': [16, 18, 'METHOD', '', 'm_connect'],
          'DemoHub.set_speed': [20, 22, 'METHOD', '', 'm_speed'],
          'DemoHub._open_ble': [24, 25, 'METHOD', '', 'm_open'],
          'DemoHub._write_ble': [27, 28, 'METHOD', '', 'm_write'],
          'DemoHub.unreferenced_deep': [30, 34, 'METHOD', '', 'm_deep'],
        }
      },
      'src/transport.py': {
        methods: {
          open_link: [1, 2, 'FUNCTION', '', 'f_open'],
          write_packet: [4, 5, 'FUNCTION', '', 'f_write'],
        }
      },
      '.specify/scripts/bash/markdown_sections.py': {
        methods: {
          parse_sections: [1, 2, 'FUNCTION', '', 'f_harness'],
        }
      }
    },
    edges: [
      ['m_open', 'f_open'],
      ['m_write', 'f_write'],
    ]
  };
  const flows = {
    entries: [
      { id: 'api:src/hub.py:15', kind: 'api', name: 'DemoHub', file: 'src/hub.py', line: 15 },
      { id: 'main:.specify/scripts/bash/markdown_sections.py:1', kind: 'main', name: 'parse_sections', file: '.specify/scripts/bash/markdown_sections.py', line: 1 },
    ],
    paths: [],
    calls: [
      ['m_connect', 'm_open', 18],
      ['m_speed', 'm_write', 22],
      ['m_deep', 'm_open', 32],
      ['m_deep', 'm_write', 33],
    ]
  };

  const features = discoverFeatures({ analysis, flows, root });
  const names = features.map(f => f.qualifiedName);

  // Example + test used method ranks first (bonus +5 +3 = +8)
  assert.equal(features[0].qualifiedName, 'DemoHub.connect');
  assert.equal(features[0].name, 'Connect to the hub');
  assert.equal(features[0].description, 'Used in example/demo.py');
  assert.deepEqual(features[0].usedInExamples, ['example/demo.py']);
  assert.deepEqual(features[0].usedInTests, ['tests/test_hub.py']);
  // 2 * filesTouched(2) + callDepth(2) + 5 + 3 = 14
  assert.equal(features[0].rank, 14);

  // Example-only method with long docstring (> 60 chars) falls back to humanised name and uses docstring as description
  const speed = features.find(f => f.qualifiedName === 'DemoHub.set_speed');
  assert.ok(speed);
  assert.equal(speed.name, 'Set speed (DemoHub)');
  assert.match(speed.description, /Send an unregulated speed command/);
  assert.equal(speed.rank, 11); // 2 * 2 + 2 + 5

  // Unreferenced deep public method of exported class is included (rank 2*2 + 2 = 6), below example-used ones
  const deep = features.find(f => f.qualifiedName === 'DemoHub.unreferenced_deep');
  assert.ok(deep);
  assert.equal(deep.name, 'Unused deep operation');
  assert.ok(speed.rank > deep.rank);

  // Exclusions
  assert.ok(!names.includes('HubError'));
  assert.ok(!names.includes('HubError.format_msg'));
  assert.ok(!names.includes('HubState'));
  assert.ok(!names.includes('HubInfo'));
  assert.ok(!names.includes('DemoHub._open_ble'));
  assert.ok(!names.includes('parse_sections'));
});

test('resolveSymbolAtPosition picks the narrowest enclosing function/method and findFeaturesForSymbol matches features', () => {
  const analysis = {
    files: {
      'src/hub.py': {
        methods: {
          'src.hub': [1, 50, 'MODULE', '', 'mod_hub'],
          DemoHub: [10, 45, 'CLASS', '', 'c_hub'],
          'DemoHub.connect': [12, 22, 'METHOD', '', 'm_connect'],
          'DemoHub._open': [25, 35, 'METHOD', '', 'm_open'],
        }
      }
    },
    edges: [['m_connect', 'm_open']]
  };

  // Inside DemoHub.connect (lines 12..22), prefers the method over the enclosing class and module.
  const sym = resolveSymbolAtPosition(analysis, 'src/hub.py', 15);
  assert.ok(sym);
  assert.equal(sym.id, 'm_connect');
  assert.equal(sym.qualifiedName, 'DemoHub.connect');

  // Inside DemoHub._open (lines 25..35)
  const helper = resolveSymbolAtPosition(analysis, 'src/hub.py', 30);
  assert.equal(helper.id, 'm_open');

  // Outside any function/class (line 2) returns null.
  assert.equal(resolveSymbolAtPosition(analysis, 'src/hub.py', 2), null);

  // findFeaturesForSymbol returns features whose symbol list contains the target symbol.
  const feats = [
    { id: 'feature:m_connect', symbolId: 'm_connect', files: ['src/hub.py'], symbols: ['m_connect', 'm_open'] },
    { id: 'feature:other', symbolId: 'm_other', files: ['src/other.py'], symbols: ['m_other'] }
  ];
  assert.deepEqual(findFeaturesForSymbol(feats, helper).map(f => f.id), ['feature:m_connect']);
});

test('feature titles use short plain docstrings, else the symbol name with the docstring underneath', () => {
  const { formatNameAndDescription } = require('../src/features.cjs');
  const sym = qualifiedName => ({ qualifiedName });
  assert.equal(formatNameAndDescription(sym('DemoHub.connect'), 'Connect to the hub.', []).name, 'Connect to the hub');
  const long = formatNameAndDescription(sym('Light.off'), 'Turn the light off by sending a brightness of zero to it.', []);
  assert.equal(long.name, 'Off (Light)');
  assert.match(long.description, /^Turn the light off/);
  assert.equal(formatNameAndDescription(sym('DemoHub.discover'), 'Find every nearby hub that is advertising the sample signal.', []).name,
    'Discover (DemoHub)');
});
