'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { attachDocStructure, createDocStructureLoader } = require('../src/doc-structure.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doc-structure-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mkdir = file => fs.mkdir(path.join(root, file), { recursive: true });
  const write = async (file, text) => {
    await mkdir(path.posix.dirname(file));
    await fs.writeFile(path.join(root, file), text);
  };
  return { root, mkdir, write, load: createDocStructureLoader() };
}

test('discovers directory tables, package README summaries and diagram steps with locations', async t => {
  const { root, mkdir, write, load } = await fixture(t);
  for (const dir of ['backend/src/cct/api', 'examples/cct/api', 'apps/client', 'a/cct/shared', 'b/cct/shared']) await mkdir(dir);
  await fs.symlink('apps/client', path.join(root, 'alias'));
  await write('Map.md', [
    '| Module | Package or path | Responsibility |', '| --- | --- | --- |',
    '| **MOD-API** / Backend | `cct.api` | Handles [requests](requests.md) |',
    '| MOD-UI · Client | `./apps/client/` | Renders pages |',
    '| MOD-MISSING / Planned | `backend/not-yet` | Planned module |',
    '| MOD-AMB / Shared | `cct.shared` | Ambiguous package |',
    '| MOD-LINK / Link | `alias` | Directory symlink |',
    '| MOD-OUT / Outside | `../outside` | Escape is invalid |',
    '', '```md', '| Module | Path |', '| --- | --- |', '| MOD-DEMO | `apps/client` |', '```'
  ].join('\n'));
  await write('apps/client/README.md', [
    '# Client', '', '<!-- Internal note', 'This is not prose.', '-->', '```html', '<!-- inside a code block', '```',
    '## Overview', '', 'A **summary** on', 'two lines.', '', 'Another paragraph.'
  ].join('\r\n'));
  await write('backend/src/cct/api/README.md', '# API\n\n' + 'a'.repeat(350));
  await write('docs/uc.puml', [
    '@startuml', 'title Example use case', 'actor User', 'participant "MOD-UI\\nClient" as UI',
    'participant API as "Backend MOD-API"', 'participant "MOD-MISSING" as Missing',
    'User -> UI: open', 'UI -> API: query', 'API --> UI: response',
    'API -> Missing: notify', 'UI -> UI: render', 'Unknown -> API: ignore', '@enduml'
  ].join('\n'));
  await fs.symlink('../Map.md', path.join(root, 'docs/link.md'));
  await write('docs/too-big.md', Buffer.alloc(2 * 1024 * 1024 + 1));
  const value = await load(root);
  assert.deepEqual(value.catalog.map(({ id, name, directory, line }) => [id, name, directory, line]), [
    ['MOD-API', 'Backend', 'backend/src/cct/api', 3], ['MOD-UI', 'Client', 'apps/client', 4],
    ['MOD-MISSING', 'Planned', undefined, 5], ['MOD-AMB', 'Shared', undefined, 6],
    ['MOD-LINK', 'Link', undefined, 7]
  ]);
  assert.equal(value.catalog[0].responsibility, 'Handles requests');
  assert.deepEqual(value.readmes.map(({ doc, line, text }) => [doc, line, text]), [
    ['apps/client/README.md', 11, 'A summary on two lines.'],
    ['backend/src/cct/api/README.md', 3, 'a'.repeat(299) + '…']
  ]);
  assert.deepEqual(value.steps.map(({ title, titleLine, from, to, label, line }) => [title, titleLine, from, to, label, line]), [
    ['Example use case', 2, 'MOD-UI', 'MOD-API', 'query', 8],
    ['Example use case', 2, 'MOD-API', 'MOD-MISSING', 'notify', 10]
  ]);
  assert.match(value.note, /partial/);
  assert.equal(await load(root), value);
  await mkdir('backend/not-yet');
  assert.equal((await load(root)).catalog[2].directory, 'backend/not-yet');
  await write('docs/uc.puml', '');
  assert.deepEqual((await load(root)).steps, []);
});

test('reads at most 400 documents, including package READMEs', async t => {
  const { root, write, load } = await fixture(t);
  await write('pkg/README.md', '# Package\n\nPackage summary.');
  for (let index = 0; index <= 399; index++) await write(`docs/${index}.md`, '# Document\n');
  const value = await load(root);
  assert.deepEqual(value.readmes, []);
  assert.match(value.note, /partial/);
});

test('ignores workflow tables even when paths resolve and accepts architecture headers or row IDs', async t => {
  const { root, mkdir, write, load } = await fixture(t);
  await mkdir('frontend');
  await mkdir('backend');
  await write('docs/tables.md', [
    '| Change | Check |', '| --- | --- |',
    '| `frontend/` | Run frontend checks |', '| `backend/` | Run backend checks |', '',
    '| Service | Purpose |', '| --- | --- |', '| `frontend/` | Pages |', '',
    '| Name | Notes |', '| --- | --- |', '| MOD-API | `backend/` |'
  ].join('\n'));
  assert.deepEqual((await load(root)).catalog.map(({ directory, line }) => [directory, line]),
    [['frontend', 8], ['backend', 12]]);
});

test('attaches catalogs and READMEs by coverage, purity, and then the higher box on a tie', () => {
  const files = ['apps/client/index.js', 'apps/client/ui.js', 'backend/src/api/route.py',
    'backend/src/logic/main.py', 'backend/src/data/store.py', 'outside.js'];
  const [appIndex, appUi, api, logic, data, outside] = files;
  const node = (id, files, extra) => ({ id, files, ...extra });
  const nodes = [
    node('app', [appIndex, appUi], { source: 'runtime', kind: 'app' }),
    node('app-code', [appIndex, appUi], { parent: 'app' }),
    node('box:@runtime/backend', [api, logic, data], { source: 'runtime', kind: 'service' }),
    node('mixed', [api, outside], { parent: 'box:@runtime/backend' }),
    node('api', [api], { parent: 'mixed' }),
    node('logic', [logic, 'backend/src/logic/static.json']),
    node('data', [data]),
    node('ghost', [logic, data], { revisionSide: 'base' })
  ];
  const catalog = [
    ['MOD-APP', 'apps/client'], ['MOD-API', 'backend/src/api'],
    ['MOD-LOGIC', 'backend/src/logic'], ['MOD-DATA', 'backend/src/data'],
    ['MOD-EMPTY', 'backend/src/empty'], ['MOD-ABSENT']
  ].map(([id, directory], index) => ({ id, directory, doc: 'docs/map.md', line: index + 3 }));
  const readme = { text: 'Client package', directory: 'apps/client', doc: 'apps/client/README.md', line: 3 };
  const step = (from, to, line) => ({ from: 'MOD-' + from, to: 'MOD-' + to, doc: 'docs/uc.puml', line });
  const steps = [step('APP', 'API', 3), step('API', 'LOGIC', 4), step('API', 'EMPTY', 5), step('API', 'DATA', 6),
    step('LOGIC', 'API', 7)];
  const edge = (from, to, line) => ({ from: { file: from }, to: { file: to },
    sites: line ? [{ file: from, line }] : [] });
  const edges = [edge(api, logic, 20), edge(api, data), edge(logic, data, 5), edge(logic, data, 7),
    edge(data, logic, 4), edge(logic, api, 8)];
  const analysis = { files: new Map(files.map(file => [file, {}])), edges };
  const siteKinds = new WeakMap(edges.flatMap(e => e.sites).map(site =>
    [site, [20, 5, 7].includes(site.line) ? 'call' : 'reference']));
  const flows = [{ kind: 'http', evidence: [{ file: appIndex, line: 3, handler: { file: api, line: 7 } }] }];
  const structure = { catalog, readmes: [readme], steps };
  const result = attachDocStructure({ nodes, flows }, structure, analysis, siteKinds);
  assert.equal(result.matchedCount, 4);
  assert.equal(result.byBox.app.catalog.id, 'MOD-APP');
  assert.equal(result.byBox.api.catalog.id, 'MOD-API');
  assert.deepEqual(result.byBox.app.readme, readme);
  assert.equal(result.byBox['app-code'], undefined);
  assert.equal(result.byBox.mixed, undefined);
  assert.equal(result.byBox.ghost, undefined);
  assert.deepEqual(result.withoutCode.map(x => x.id), ['MOD-EMPTY', 'MOD-ABSENT']);
  assert.deepEqual(result.stepCounts, {
    'module call recorded': 1, 'module HTTP recorded': 0, 'module has no analysed code': 1, 'no call recorded': 2, 'no HTTP call recorded': 1
  });
  assert.deepEqual(result.byBox.api.steps.map(s => [s.status, s.site?.line]), [
    ['no HTTP call recorded', undefined], ['module call recorded', 20], ['module has no analysed code', undefined],
    ['no call recorded', undefined], ['no call recorded', undefined]
  ]);
  assert.deepEqual(result.undescribedCalls.map(({ from, to, site }) => [from, to, site.line]), [['MOD-LOGIC', 'MOD-DATA', 5]]);
});

test('requires a client and handler within the documented folders and checks missing code first', () => {
  const frontend = 'frontend/app.ts', backend = 'backend/api/handler.py';
  const nodes = [
    { id: 'box:@runtime/frontend', source: 'runtime', kind: 'app', files: [frontend] },
    { id: 'box:@runtime/backend', source: 'runtime', kind: 'service', files: [backend] }
  ];
  const catalog = [['MOD-UI', 'frontend'], ['MOD-API', 'backend/api'], ['MOD-EMPTY', 'backend/empty']]
    .map(([id, directory]) => ({ id, directory }));
  const steps = [{ from: 'MOD-UI', to: 'MOD-API' }, { from: 'MOD-UI', to: 'MOD-EMPTY' }];
  const flows = [{ kind: 'http', evidence: [{ file: frontend, line: 3 },
    { file: frontend, line: 4, handler: { file: 'backend/empty/handler.py', line: 1 } }] }];
  const analysis = { files: new Map([[frontend, {}], [backend, {}]]), edges: [] };
  const { byBox } = attachDocStructure({ nodes, flows }, { catalog, readmes: [], steps }, analysis);
  assert.deepEqual(byBox[nodes[0].id].steps.map(step => step.status),
    ['no HTTP call recorded', 'module has no analysed code']);
});

test('HTTP use-case steps require a cited path from the recorded handler into the module', async t => {
  const client = 'frontend/app.ts';
  const adapter = 'backend/api/routes.py';
  const service = 'backend/customer/service.py';
  const route = { file: client, line: 3, handler: { file: adapter, line: 6, handlerLine: 10 } };
  const method = (file, name, start, end) => ({ file, qualifiedName: name, id: name, start, end, type: 'FUNCTION' });
  const handler = method(adapter, 'routes.customer', 10, 18);
  const other = method(adapter, 'routes.other', 20, 24);
  const helper = method(adapter, 'routes._lookup', 26, 29);
  const secondHelper = method(adapter, 'routes._load', 31, 34);
  const target = method(service, 'customer.fetch', 4, 8);
  const methods = new Map([handler, other, helper, secondHelper, target].map(method => [method.id, method]));
  const files = new Map([client, adapter, service].map(file => [file, {
    methods: [...methods.values()].filter(method => method.file === file).map(method => method.id)
  }]));
  const nodes = [{ id: 'ui', files: [client] }, { id: 'customer', files: [service] }];
  const structure = {
    catalog: [{ id: 'MOD-UI', directory: 'frontend' }, { id: 'MOD-CUSTOMER', directory: 'backend/customer' }],
    readmes: [], steps: [{ from: 'MOD-UI', to: 'MOD-CUSTOMER' }]
  };
  const moduleSite = { file: adapter, line: 13 };
  const helperSite = { file: adapter, line: 12 };
  const helperModuleSite = { file: adapter, line: 28 };
  const attach = (calls, evidence = route) => {
    const siteKinds = new WeakMap();
    const edges = calls.map(([from, to, site, kind = 'call']) => {
      siteKinds.set(site, kind);
      return { from, to, sites: [site] };
    });
    const flows = [{ kind: 'http', evidence: [evidence] }];
    return attachDocStructure({ nodes, flows }, structure, { files, methods, edges }, siteKinds).byBox.customer.steps[0];
  };

  await t.test('cites the client and the call from a handler in a separate adapter', () => {
    const step = attach([[handler, target, moduleSite]]);
    assert.deepEqual(step, { ...structure.steps[0], status: 'module HTTP recorded', site: route, moduleCall: moduleSite });
    for (const line of [9, 11]) {
      assert.equal(attach([[handler, target, moduleSite]], { ...route, handler: { file: adapter, line } }).status, 'module HTTP recorded');
    }
  });
  await t.test('requires a call by the handler itself', () => {
    assert.equal(attach([[other, target, { file: adapter, line: 21 }]]).status, 'no HTTP call recorded');
    assert.equal(attach([[handler, target, { file: adapter, line: 7 }]]).status, 'no HTTP call recorded');
    assert.equal(attach([[handler, target, moduleSite]], { ...route, file: 'frontend-shared/app.ts' }).status,
      'no HTTP call recorded');
  });
  await t.test('omits reference-only paths', () => {
    assert.equal(attach([[handler, target, moduleSite, 'reference']]).status, 'no HTTP call recorded');
    assert.equal(attach([[handler, helper, helperSite, 'reference'], [helper, target, helperModuleSite]]).status,
      'no HTTP call recorded');
    assert.equal(attach([[handler, helper, helperSite], [helper, target, helperModuleSite, 'reference']]).status,
      'no HTTP call recorded');
  });
  await t.test('cites one private same-file helper hop', () => {
    const step = attach([[handler, helper, helperSite], [helper, target, helperModuleSite]]);
    assert.deepEqual(step, { ...structure.steps[0], status: 'module HTTP recorded', site: route,
      helperCall: helperSite, moduleCall: helperModuleSite });
    assert.equal(attach([[handler, other, helperSite], [other, target, { file: adapter, line: 21 }]]).status,
      'no HTTP call recorded');
    assert.equal(attach([[handler, helper, helperSite], [helper, secondHelper, helperModuleSite],
      [secondHelper, target, { file: adapter, line: 32 }]]).status, 'no HTTP call recorded');
  });
});

test('keeps both repository overview READMEs out of box descriptions', () => {
  const files = ['app/source.js', 'docs/source.js'];
  const nodes = [{ id: 'app', files: [files[0]] }, { id: 'docs', files: [files[1]] }];
  const readmes = [{ doc: 'README.md', directory: '.', text: 'Root overview' },
    { doc: 'docs/README.md', directory: 'docs', text: 'Docs overview' }];
  const analysis = { files: new Map(files.map(file => [file, {}])), edges: [] };
  assert.deepEqual(attachDocStructure({ nodes }, { catalog: [], readmes, steps: [] }, analysis).byBox, {});
});

test('a runtime box with root config still represents its folder, and a mostly-pure box reports files outside', () => {
  const files = ['backend/src/kernel/ports.py', 'backend/src/kernel/orders/service.py',
    'backend/src/kernel/orders/model.py', 'backend/src/kernel/stock/service.py'];
  const [ports, orders, model, stock] = files;
  const nodes = [
    // Runtime boxes also list unanalysed config at the repository root.
    { id: 'box:@runtime/backend', files: [...files, 'docker-compose.yml', 'backend/README.md'], source: 'runtime', kind: 'service' },
    { id: 'kernel', parent: 'box:@runtime/backend', files },
    { id: 'orders', parent: 'kernel', files: [orders, model, ports] },
    { id: 'stock', parent: 'kernel', files: [stock] }
  ];
  const catalog = [['', 'backend'], ['MOD-OM', 'backend/src/kernel/orders'], ['MOD-INV', 'backend/src/kernel/stock']]
    .map(([id, directory], index) => ({ id: id || undefined, name: directory, directory, doc: 'docs/map.md', line: index + 1 }));
  const analysis = { files: new Map(files.map(file => [file, {}])), edges: [] };
  const readme = { doc: 'backend/src/kernel/orders/README.md', directory: 'backend/src/kernel/orders', line: 3, text: 'Orders.' };
  const result = attachDocStructure({ nodes }, { catalog, readmes: [readme], steps: [] }, analysis);
  assert.equal(result.byBox['box:@runtime/backend'].catalog.directory, 'backend');
  assert.equal(result.byBox.kernel, undefined);
  assert.equal(result.byBox.orders.catalog.id, 'MOD-OM');
  assert.deepEqual(result.byBox.orders.readme, readme);
  assert.deepEqual(result.byBox.orders.catalog.outside, [ports]);
  assert.equal(result.byBox.orders.catalog.outsideCount, 1);
  assert.equal(result.byBox.stock.catalog.id, 'MOD-INV');
});

test('a documented test folder without analysed code is not a module without code', () => {
  const nodes = [{ id: 'app', files: ['web/app.js'], source: 'runtime', kind: 'app' }];
  const catalog = [{ name: 'Web', directory: 'web', doc: 'd.md', line: 1 }, { name: 'E2E', directory: 'web/tests', doc: 'd.md', line: 2 },
    { id: 'MOD-X', directory: 'svc/x', doc: 'd.md', line: 3 }];
  const result = attachDocStructure({ nodes }, { catalog, readmes: [], steps: [] },
    { files: new Map([['web/app.js', {}]]), edges: [] });
  assert.deepEqual(result.withoutCode.map(entry => entry.directory), ['svc/x']);
});

test('a README that names a file describes the one box below it that holds the file', async t => {
  const { write, root, load } = await fixture(t);
  await write('app/README.md', ['# App', '', 'A shell.', '', '`root.tsx` owns the application shell and the theme provider.',
    'It is not `index.ts`. See `api.ts` and `util.ts` too, plus `missing.ts`.', '', '- twin.ts: appears in two folders.'].join('\n'));
  const structure = await load(root);
  const files = ['app/root.tsx', 'app/lib/api.ts', 'app/lib/util.ts', 'app/a/twin.ts', 'app/b/twin.ts', 'other/util.ts'];
  const node = (id, list, extra) => ({ id, files: list, ...extra });
  const nodes = [
    node('app', files.slice(0, 5), { source: 'runtime', kind: 'app' }),
    node('shell', [files[0]], { parent: 'app' }), node('lib', files.slice(1, 3), { parent: 'app' }),
    node('lib-api', [files[1]], { parent: 'lib' }), node('a', [files[3]], { parent: 'app' }), node('b', [files[4]], { parent: 'app' }),
    node('other', ['other/util.ts'])
  ];
  const analysis = { files: new Map(files.map(file => [file, {}])), edges: [] };
  const result = attachDocStructure({ nodes, flows: [] }, structure, analysis, new WeakMap());
  assert.deepEqual(result.byBox.shell.mentions.map(({ doc, line, text }) => [doc, line, text]),
    [['app/README.md', 5, 'root.tsx owns the application shell and the theme provider.']]);
  assert.match(result.byBox['lib-api'].mentions[0].text, /^See api\.ts and util\.ts too/);
  assert.match(result.byBox.lib.mentions[0].text, /^See api\.ts and util\.ts too/);
  assert.equal(result.byBox.a, undefined);
  assert.equal(result.byBox.b, undefined);
  assert.equal(result.byBox.other, undefined);
});

test('reads SpecKit constitution and specs and keeps rules/spec files ahead of the 400-file cap', async t => {
  const { root, mkdir, write, load } = await fixture(t);
  await mkdir('src/auth');
  await mkdir('src/billing');
  await write('.specify/memory/constitution.md', [
    '| Module | Path | Responsibility |', '| --- | --- | --- |',
    '| MOD-CONST | `src/auth` | Constitution rule |'
  ].join('\n'));
  await write('specs/001-billing/spec.md', [
    '| Module | Path | Responsibility |', '| --- | --- | --- |',
    '| MOD-SPEC | `src/billing` | Billing spec |'
  ].join('\n'));
  // Add > 400 lower-ranked docs so alphabetical order would drop specs/ and .specify/.
  for (let i = 0; i < 405; i++) {
    await write(`docs/a-${String(i).padStart(3, '0')}.md`, '# Filler\n');
  }
  // Unrelated dot-folder markdown must not be read.
  await write('.github/ISSUE_TEMPLATE/README.md', '# Template\n\nShould not be read.');
  const value = await load(root);
  const ids = value.catalog.map(row => row.id);
  assert.ok(ids.includes('MOD-CONST'), 'constitution.md should be read ahead of the 400-file cap');
  assert.ok(ids.includes('MOD-SPEC'), 'specs/001-billing/spec.md should be read ahead of the 400-file cap');
  assert.equal(value.readmes.some(r => r.doc.startsWith('.github/')), false);
  assert.match(value.note, /partial/);
});

test('tool cache folders are never read as documents', async t => {
  const { localInventory } = require('../src/doc-structure.cjs');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'doc-cache-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const dir of ['.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox']) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
    await fs.writeFile(path.join(root, dir, 'README.md'), '# cache\n');
  }
  await fs.writeFile(path.join(root, 'README.md'), '# real\n');
  const { files } = await localInventory(root);
  assert.deepEqual([...files.keys()], ['README.md']);
});
