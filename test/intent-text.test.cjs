"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Worker } = require("node:worker_threads");
const { checkClaim, checkAnchoredClaims } = require("../src/intent.cjs");

async function fixture(t, files) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "assessment-intent-text-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = await fs.realpath(directory);
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return root;
}

function claim(op, ...args) {
  return { id: op, kind: "structural", predicate: { op, args } };
}

function status(claimId, value, evidence = [], reason = null, time = "current") {
  return { claimId, value, reason, time, evidence };
}

const emptyGraph = { nodes: [], edges: [] };

async function check(root, op, args, { graph = emptyGraph, ...options } = {}) {
  const [checked] = await checkAnchoredClaims(root, graph, [claim(op, ...args)], options);
  return checked;
}

test("sync checks defer each new predicate to the repository-backed checker", () => {
  for (const op of ["declares_dependency", "contains", "not_contains", "tested_by"]) {
    assert.deepEqual(checkClaim(emptyGraph, { ...claim(op, "app.js", "test.js"), time: "forward", scope: "part" }),
      status(op, "unchecked", [], "needs repository", "forward"));
  }
});

test("contains and not_contains use case-insensitive literal text within a line and exact inventory paths", async t => {
  const root = await fixture(t, { "ci/action.yml": "steps:\r\n- run: OXFMT [check]\r\nsecond\nline",
    "ci-extra/other.md": "unrelated match" });
  for (const [op, match, miss] of [["contains", "holds", "contradicted"], ["not_contains", "contradicted", "holds"]]) {
    assert.deepEqual(await check(root, op, ["ci/", "oxfmt [CHECK]"]), status(op, match, ["ci/action.yml:2"]));
    for (const text of ["second\nline", "unrelated match"]) {
      assert.deepEqual(await check(root, op, ["ci/", text]), status(op, miss));
    }
    for (const file of ["other/", "ci/missing.yml"]) {
      assert.deepEqual(await check(root, op, [file, "oxfmt"]), status(op, "not built", [file]));
    }
  }
});

test("text checks report size, UTF-8 and symlink gaps but a witnessed match still decides", async t => {
  const root = await fixture(t, {
    "ci/large.txt": Buffer.alloc(1_048_577, 97), "ci/binary.txt": Buffer.from([0xc3, 0x28]),
    "ci/yes.txt": "needle", "boundary.txt": Buffer.alloc(1_048_576, 97)
  });
  await fs.symlink("yes.txt", path.join(root, "ci/link.txt"));
  await fs.symlink("ci", path.join(root, "linked"));
  const gaps = ["ci/binary.txt: not text", "ci/large.txt: too large", "ci/link.txt: symlink"];
  for (const [op, matched] of [["contains", "holds"], ["not_contains", "contradicted"]]) {
    assert.deepEqual(await check(root, op, ["ci/", "nope"]), status(op, "unchecked", gaps, "incomplete evidence"));
    assert.deepEqual(await check(root, op, ["ci/", "needle"]), status(op, matched, ["ci/yes.txt:1"]));
    assert.deepEqual(await check(root, op, ["linked/", "needle"]),
      status(op, "unchecked", ["linked: symlink"], "incomplete evidence"));
    assert.deepEqual(await check(root, op, ["linked/yes.txt", "needle"]),
      status(op, "unchecked", ["linked: symlink"], "incomplete evidence"));
    assert.deepEqual(await check(root, op, ["boundary.txt", "aa"]), status(op, matched, ["boundary.txt:1"]));
  }
});

test("a parent replaced by a symlink during open cannot supply predicate evidence", async t => {
  const root = await fixture(t, { "ci/config.yml": "safe" });
  const outside = await fixture(t, { "config.yml": "needle" });
  const target = path.join(root, "ci/config.yml");
  const open = fs.open;
  t.mock.method(fs, "open", async (...args) => {
    if (args[0] === target) {
      await fs.rename(path.join(root, "ci"), path.join(root, "original"));
      await fs.symlink(outside, path.join(root, "ci"));
    }
    return open(...args);
  });
  assert.deepEqual(await check(root, "contains", ["ci/config.yml", "needle"]),
    status("contains", "unchecked",
      ["ci/config.yml: " + (process.platform === "darwin" ? "symlink" : "changed while opening")],
      "incomplete evidence"));
});

test("a scope of more than 5,000 paths leaves a truncation gap", async t => {
  const root = await fixture(t, { "many/0000.txt": "present", "many/package.json": '{"dependencies":{"present":"1"}}' });
  const files = Array.from({ length: 5001 }, (_, i) => `many/${String(i).padStart(4, "0")}.txt`);
  // The same short file is enough to exercise the bounded read even when other inventory entries disappear.
  const manifests = files.map(file => file.replace("many/", "many/requirements"));
  for (const [op, repositoryFiles] of [["contains", files], ["not_contains", files], ["declares_dependency", manifests]]) {
    const result = await check(root, op, ["many/", "missing"], { repositoryFiles });
    assert.equal(result.value, "unchecked");
    assert.equal(result.reason, "incomplete evidence");
    assert.ok(result.evidence.includes("scope truncated"));
  }
  assert.deepEqual(await check(root, "contains", ["many/", "present"], { repositoryFiles: files }),
    status("contains", "holds", ["many/0000.txt:1"]));
  assert.deepEqual(await check(root, "declares_dependency", ["many/", "present"],
    { repositoryFiles: [...files, "many/package.json"] }), status("declares_dependency", "holds", ["many/package.json:1"]));
});

test("Git-ignored files and all node_modules contents are excluded", async t => {
  const root = await fixture(t, {
    ".gitignore": "ci/ignored.yml\nignored/",
    "ci/ignored.yml": "needle", "ci/used.yml": "safe",
    "ignored/package.json": '{"dependencies":{"example":"1"}}',
    "app/node_modules/x/package.json": '{"dependencies":{"example":"1"}}',
    "node_modules/x/hidden.txt": "needle", "app/README.md": "safe"
  });
  assert.deepEqual(await check(root, "not_contains", ["ci/", "needle"]), status("not_contains", "holds"));
  for (const file of ["ci/ignored.yml", "node_modules/x/hidden.txt"]) {
    assert.deepEqual(await check(root, "contains", [file, "needle"]), status("contains", "not built", [file]));
  }
  assert.deepEqual(await check(root, "declares_dependency", ["app/", "example"]),
    status("declares_dependency", "unchecked", [], "no manifest"));
  assert.deepEqual(await check(root, "declares_dependency", ["ignored/", "example"]),
    status("declares_dependency", "not built", ["ignored/"]));
});

test("package.json looks up exact direct entries in each dependency group and reports their key lines", async t => {
  const root = await fixture(t, { "app/package.json": `{
  "scripts": {"wrong": "not a dependency"},
  "dependencies": {"one": "1", "version-value": "not-a-name"},
  "devDependencies": {
    "@scope/two": "2"
  },
  "peerDependencies": {"three": "3"},
  "optionalDependencies": {"fou\\u0072": "4"}
}
`, "app/setup.cfg": "[options]\ninstall_requires = wrong" });
  for (const [name, line] of [["one", 3], ["@scope/two", 5], ["three", 7], ["four", 8]]) {
    assert.deepEqual(await check(root, "declares_dependency", ["app/", name]),
      status("declares_dependency", "holds", [`app/package.json:${line}`]));
  }
  for (const name of ["wrong", "ONE", "not-a-name", "toString"]) {
    assert.deepEqual(await check(root, "declares_dependency", ["app/package.json", name]),
      status("declares_dependency", "contradicted", ["app/package.json"]));
  }
  for (const [file, value, evidence, reason] of [
    ["app/setup.cfg", "unchecked", [], "no manifest"], ["app/missing.json", "not built", ["app/missing.json"], null]
  ]) {
    assert.deepEqual(await check(root, "declares_dependency", [file, "wrong"]),
      status("declares_dependency", value, evidence, reason));
  }
});

test("Python manifests cover PEP 503 names, all specified tables, quoted keys and multiline values", async t => {
  const root = await fixture(t, {
    "pyproject.toml": [
      "[build-system]", 'requires = ["build-only>=1"]',
      "[project]", 'name = "app"', "dependencies = [", '  "First..._Dist[extra]>=1", # annotation',
      "  'direct @ https://example.invalid/pkg#fragment',", "]",
      '[project."optional-dependencies"]', "'tests' = ['Test_Dist>=2']",
      "[tool.poetry.dependencies]", '"Poetry_Dist" = { version = "1", extras = ["first"] }',
      '[tool.poetry.group."development.tools".dependencies]', "group-dist = '^2'",
      "[dependency-groups]", "tests = [", '  { include-group = "tools" },', '  "PEP_Group~=2",', "]"
    ].join("\n"),
    "requirements-dev.txt": "# comment\n -r not-a-dependency.txt\n--index-url https://example.invalid\n  Dev.__Dist==1 # note\n",
  });
  for (const [name, line] of [["first-dist", 6], ["direct", 7], ["test-dist", 10], ["poetry-dist", 12],
    ["group-dist", 14], ["pep-group", 18]]) {
    assert.deepEqual(await check(root, "declares_dependency", ["pyproject.toml", name]),
      status("declares_dependency", "holds", [`pyproject.toml:${line}`]));
  }
  assert.deepEqual(await check(root, "declares_dependency", ["pyproject.toml", "build-only"]),
    status("declares_dependency", "contradicted", ["pyproject.toml"]));
  assert.deepEqual(await check(root, "declares_dependency", ["requirements-dev.txt", "DEV-dist"]),
    status("declares_dependency", "holds", ["requirements-dev.txt:4"]));
  assert.deepEqual(await check(root, "declares_dependency", ["requirements-dev.txt", "not-a-dependency.txt"]),
    status("declares_dependency", "contradicted", ["requirements-dev.txt"]));
});

test("manifest checks give verified matches precedence over parse and read gaps", async t => {
  const root = await fixture(t, { "app/bad/package.json": '{"dependencies":',
    "app/bad/pyproject.toml": "[project]\ndependencies = [\n",
    "app/good/package.json": '{"optionalDependencies":{"present":"1"}}', "app/no-manifests/file": "" });
  await fs.symlink("../good/package.json", path.join(root, "app/bad/requirements.txt"));
  assert.deepEqual(await check(root, "declares_dependency", ["app/", "present"]),
    status("declares_dependency", "holds", ["app/good/package.json:1"]));
  assert.deepEqual(await check(root, "declares_dependency", ["app/", "missing"]),
    status("declares_dependency", "unchecked",
      ["app/bad/package.json: parse error", "app/bad/pyproject.toml: parse error", "app/bad/requirements.txt: symlink"],
      "incomplete evidence"));
  assert.deepEqual(await check(root, "declares_dependency", ["app/no-manifests/", "present"]),
    status("declares_dependency", "unchecked", [], "no manifest"));
});

function importGraph(testFile, targetFile, coverage = {}, imported = true) {
  return {
    nodes: [testFile, targetFile].map(file => ({ id: "file:" + file, kind: "file", file })),
    edges: imported ? [{ source: "file:" + testFile, target: "file:" + targetFile, kind: "import", line: 1 }] : [],
    coverage
  };
}

test("tested_by requires the named target symbol and a direct import of its file", async t => {
  const file = "app.test.js";
  const root = await fixture(t, {
    "app.js": "export function run() {}",
    "app#legacy.js": "class App { #hidden() {} }",
    [file]: "require('./app');\nrequire('./app#legacy.js');"
  });
  const { snapshot } = require("../src/snapshot.cjs");
  const graph = await snapshot(root, { loadFocus: false });
  assert.equal((await check(root, "tested_by", ["app.js#run", file], { graph })).value, "holds");
  assert.deepEqual(await check(root, "tested_by", ["app.js#missing", file], { graph }),
    status("tested_by", "not built", ["app.js#missing"]));
  assert.deepEqual(await check(root, "tested_by", ["app#legacy.js#App.#hidden", file], { graph }),
    status("tested_by", "holds", [file + ":2 -> app#legacy.js"], "test present; not executed"));
});

test("tested_by finds Python def, async def and a method of the requested class", async t => {
  const file = "tests/test_app.py";
  const root = await fixture(t, {
    "lib/app.py": "def run(): pass",
    [file]: [
      "from lib.app import run", "async def test_async(): pass", "def test_ordinary(): pass",
      "class Actual(", "    Base,", "):", "    def test_method(self): pass",
      "    def helper[T](self):", "        def test_nested(): pass", "class Another:", "    pass",
      "class Generic[T]:", "    def test_generic[U](self): pass",
      "# def test_comment(): pass", '"""', '\\"""', "def test_string(): pass", '"""',
      'note = "test_plain"'
    ].join("\n"),
  });
  const graph = importGraph(file, "lib/app.py");
  graph.nodes.push({ id: "python:lib%2Fapp.py#run", kind: "function", file: "lib/app.py" });
  for (const name of ["test_async", "test_ordinary", "Actual::test_method", "Generic::test_generic"]) {
    assert.deepEqual(await check(root, "tested_by", ["lib/app.py#run", file + "::" + name], { graph }),
      status("tested_by", "holds", [`${file}:1 -> lib/app.py`], "test present; not executed"));
  }
  for (const name of ["test_plain", "test_comment", "test_string", "Another::test_method", "Actual::test_nested"]) {
    const testPath = file + "::" + name;
    assert.deepEqual(await check(root, "tested_by", ["lib/", testPath], { graph }),
      status("tested_by", "not built", [testPath]));
  }
});

test("tested_by accepts all JS test string quote styles and rejects occurrences outside registrations", async t => {
  const file = "app.test.ts";
  const root = await fixture(t, { "lib/app.ts": "export {}", [file]: [
    'import "./lib/app";', 'test("one", () => {});', "it('two', () => {});",
    'describe(`three`, () => {});', 'test(`four ${value}`, () => {});',
    'const text = "test(\'false string\')";', "// test('false comment', () => {});",
    'other("false call", () => {});', 'test("real", () => log("false argument"));'
  ].join("\n") });
  const graph = importGraph(file, "lib/app.ts");
  for (const name of ["one", "two", "three", "real"]) {
    assert.deepEqual(await check(root, "tested_by", ["lib/", file + "::" + name], { graph }),
      status("tested_by", "holds", [`${file}:1 -> lib/app.ts`], "test present; not executed"));
  }
  for (const name of ["four ${value}", "false string", "false comment", "false call", "false argument"]) {
    const requested = file + "::" + name;
    assert.deepEqual(await check(root, "tested_by", ["lib/app.ts", requested], { graph }),
      status("tested_by", "not built", [requested]));
  }
  const [checked] = await checkAnchoredClaims(root, graph, [{
    ...claim("tested_by", "lib/app.ts", file), scope: "part", time: "forward",
  }]);
  assert.deepEqual(checked, status("tested_by", "holds", [`${file}:1 -> lib/app.ts`],
    "partial: test present; not executed", "forward"));
});

test("tested_by reports missing operands before graph gaps and only contradicts with sufficient import coverage", async t => {
  const file = "tests/app.test.js";
  const root = await fixture(t, { "lib/app.js": "", [file]: "test('one', () => {});" });
  const unresolved = { file, line: 2, specifier: "../lib/unknown" };
  const graph = importGraph(file, "lib/app.js", { unresolvedImportSites: [unresolved] }, false);
  for (const args of [["missing.js", file], ["lib/", "missing.test.js::name"], ["missing/", "missing.test.js"]]) {
    const missing = args.filter(operand => operand.startsWith("missing"));
    assert.deepEqual(await check(root, "tested_by", args, { graph }), status("tested_by", "not built", missing));
  }
  assert.deepEqual(await check(root, "tested_by", ["lib/", file], { graph }),
    status("tested_by", "unchecked", [`${file}:2: unresolved '../lib/unknown'`], "incomplete evidence"));
  assert.deepEqual(await check(root, "tested_by", ["lib/", file], { graph: emptyGraph }),
    status("tested_by", "unchecked", [`${file}: not analyzed`], "incomplete evidence"));
  const unrelated = { ...unresolved, specifier: "external-package" };
  for (const coverage of [{}, { unresolvedImportSites: [unrelated, { ...unresolved, file: "unrelated.js" }],
    incomplete: true, parseFailures: ["broken.js"] }]) {
    assert.deepEqual(await check(root, "tested_by", ["lib/", file], { graph: { ...graph, coverage } }),
      status("tested_by", "contradicted"));
  }
  assert.deepEqual(await check(root, "tested_by", ["lib/", file], { graph: { ...graph, coverage: { truncated: true } } }),
    status("tested_by", "unchecked", ["analysis truncated"], "incomplete evidence"));
});

test("tested_by reports invalid test source as a gap even when it contains the import", async t => {
  const file = "app.test.js";
  const root = await fixture(t, { "app.js": "", [file]: "require('./app');\ntest('unclosed'" });
  const graph = importGraph(file, "app.js");
  assert.deepEqual(await check(root, "tested_by", ["app.js", file + "::unclosed"], { graph }),
    status("tested_by", "unchecked", [file + ": parse error"], "incomplete evidence"));
});

test("intent CLI evaluates all new ops with the real snapshot graph and never runs fixture code", async t => {
  const root = await fixture(t, {
    "package.json": '{"devDependencies":{"nice":"1"},"scripts":{"test":"exit 42"}}',
    ".github/workflows/ci.yml": "run: OXFMT",
    "app.js": "throw new Error('project module must never execute');",
    "app.test.js": "require('./app');\nit('launch', () => { throw new Error('test must never execute'); });",
  });
  const claims = [claim("declares_dependency", "package.json", "nice"), claim("contains", ".github/workflows/", "oxfmt"),
    claim("not_contains", ".github/workflows/", "prettier"), claim("tested_by", "app.js", "app.test.js::launch")];
  const claimFile = path.join(root, "claims.json");
  await fs.writeFile(claimFile, JSON.stringify({ claims }));
  const cli = path.join(__dirname, "../bin/assessment.cjs");
  const output = JSON.parse(execFileSync(process.execPath, [cli, "intent", root, "--claims", claimFile], { encoding: "utf8" }));
  assert.deepEqual(output, { summary: { holds: 4 }, statuses: [
    status("declares_dependency", "holds", ["package.json:1"]),
    status("contains", "holds", [".github/workflows/ci.yml:1"]),
    status("not_contains", "holds"),
    status("tested_by", "holds", ["app.test.js:1 -> app.js"], "test present; not executed")
  ] });
});

test("completed turns, MCP and the map worker expose checked text claims", async t => {
  const { beginTurn, endTurn } = require("../src/turns.cjs");
  const testFile = "app.test.js";
  const claims = [
    { ...claim("tested_by", "app.js", testFile + "::launch"), time: "forward", scope: "part" },
    claim("contains", "ci/", "oxfmt")
  ];
  const root = await fixture(t, {
    "app.js": "export {};",
    [testFile]: "require('./app');\nit('launch', () => {});",
    "ci/config.yml": "run: prettier",
    ".architecture-assessment/claims.json": JSON.stringify({ claims })
  });
  await fs.symlink("config.yml", path.join(root, "ci/link.yml"));
  await beginTurn(root, "text");
  await fs.writeFile(path.join(root, "ci/config.yml"), "run: oxfmt");
  const turn = await endTurn(root, "text");
  assert.deepEqual(turn.statusChanges.map(({ claimId, before, after }) => [claimId, before.value, after.value]),
    [["contains", "unchecked", "holds"]]);
  assert.deepEqual(turn.statusChanges[0].before.evidence, ["ci/link.yml: symlink"]);

  const mcpCall = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "get_intent", arguments: { element: "file:" + testFile }
  } };
  const mcp = execFileSync(process.execPath, [path.join(__dirname, "../bin/assessment.cjs"), "serve", root],
    { input: JSON.stringify(mcpCall) + "\n", encoding: "utf8" });
  const response = JSON.parse(mcp).result;
  assert.equal(response.isError, false);
  assert.deepEqual(JSON.parse(response.content[0].text).claims.map(({ id, status, reason }) => [id, status, reason]),
    [["tested_by", "holds", "partial: test present; not executed"]]);

  const worker = new Worker(require.resolve("../src/worker.cjs"), { workerData: { root, includeMapState: true } });
  t.after(() => worker.terminate());
  const [reply] = await once(worker, "message");
  assert.equal(reply.error, undefined);
  const [group] = reply.result.intent.groups;
  assert.equal(group.value, "holds");
  const tested = group.claims.find(item => item.id === "tested_by");
  assert.deepEqual(tested.predicate, claims[0].predicate);
  assert.equal(tested.label, "PLANNED, PARTIALLY VERIFIED");
});
