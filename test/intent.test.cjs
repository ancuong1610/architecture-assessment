"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { expand, checkClaim, checkAll, checkAnchoredClaims } = require("../src/intent.cjs");
const { repositoryFiles } = require("../src/analyze.cjs");
const { git, snapshot } = require("../src/snapshot.cjs");

async function makeRepo(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "architecture-intent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return root;
}

async function graphFrom(t, files) {
  return snapshot(await makeRepo(t, files), { loadFocus: false });
}

function initGit(root) {
  const result = spawnSync("git", ["init", "--quiet"], { cwd: root });
  assert.equal(result.status, 0, result.stderr?.toString());
}

function structural(op, ...args) {
  return { id: "claim", kind: "structural", predicate: { op, args } };
}

function status(value, { reason = null, evidence = [], time = "current", claimId = "claim" } = {}) {
  return { claimId, value, reason, time, evidence };
}

test("checks claim kind before checking its predicate", () => {
  assert.deepEqual(checkClaim({}, { id: "claim", kind: "test-backed", time: "forward" }),
    status("unchecked", { reason: "not structural", time: "forward" }));
});

test("checks predicate availability and arity before expanding operands", () => {
  const claims = [{ id: "claim", kind: "structural" }, structural("toString"), structural("exists", "missing/", "extra")];
  assert.deepEqual(checkAll({}, claims), claims.map(() => status("unchecked", { reason: "no predicate" })));
});

test("checks existence and expands directories to sorted file paths", async t => {
  const graph = await graphFrom(t, { "a/z.py": "", "a/sub/b.py": "", "ab/c.py": "" });
  assert.deepEqual(expand(graph, "a/"), ["a/sub/b.py", "a/z.py"]);
  assert.equal(expand(graph, "missing/"), null);
  assert.deepEqual(checkClaim(graph, structural("exists", "missing/")), status("not built", { evidence: ["missing/"] }));
  assert.deepEqual(checkClaim(graph, structural("exists", "a/z.py")), status("holds"));
});

test("resolves unique bare names and leaves ambiguous bare names unchecked", async t => {
  const root = await makeRepo(t, {
    "backend/src/cct/entity_repository.py": "",
    "backend/src/cct/a/duplicate.py": "",
    "backend/src/cct/b/duplicate.py": "",
    "backend/src/cct/c/duplicate.py": "",
    "backend/src/cct/d/duplicate.py": "",
    "main.py": "",
    "backend/main.py": "",
  });
  initGit(root);
  const graph = await snapshot(root, { loadFocus: false });
  assert.deepEqual(checkClaim(graph, structural("exists", "entity_repository.py")), {
    ...status("holds", { reason: "resolved bare name entity_repository.py -> backend/src/cct/entity_repository.py" }),
    resolvedArgs: ["backend/src/cct/entity_repository.py"],
  });
  assert.deepEqual(checkClaim(graph, structural("exists", "duplicate.py")), {
    ...status("unchecked", { reason: "ambiguous bare name" }),
    hints: ["ambiguous bare name: backend/src/cct/a/duplicate.py, backend/src/cct/b/duplicate.py, backend/src/cct/c/duplicate.py"]
  });
  assert.deepEqual(checkClaim(graph, structural("exists", "main.py")), status("holds"));
});

test("v2.2i leaves Continue's ambiguous workos.ts unchecked for graph predicates", async t => {
  const doc = "extensions/cli/AGENTS.md";
  const real = "extensions/cli/src/auth/workos.ts";
  const mock = "extensions/cli/src/__mocks__/auth/workos.ts";
  const root = await makeRepo(t, {
    [doc]: "The CLI uses workos.ts.",
    [real]: "export function login() {}",
    [mock]: "export function login() {}",
    "driver.ts": 'import { login } from "./extensions/cli/src/auth/workos";',
  });
  initGit(root);
  const graph = await snapshot(root, { loadFocus: false });
  const claims = [
    structural("exists", "workos.ts"),
    structural("defines", "workos.ts", "login"),
    structural("depends_on", "driver.ts", "workos.ts#login"),
    structural("not_depends_on", "workos.ts#login", "driver.ts"),
    structural("exists", "missing.ts"),
  ].map(claim => ({ ...claim, doc }));
  const ambiguous = {
    ...status("unchecked", { reason: "ambiguous bare name" }),
    hints: [`ambiguous bare name: ${mock}, ${real}`],
  };
  const expected = [...Array(4).fill(ambiguous), status("not built", { evidence: ["missing.ts"] })];
  assert.deepEqual(checkAll(graph, claims), expected);
  const anchored = await checkAnchoredClaims(root, graph, claims);
  assert.deepEqual(anchored.map(({ anchor, unanchored, staleReason, ...result }) => result), expected);
});

test("v2.2i compares definitions in both locations", async t => {
  const doc = "extensions/cli/AGENTS.md";
  const file = "src/exact.ts";
  const relative = "extensions/cli/src/exact.ts";
  const root = await makeRepo(t, {
    [doc]: "Defines nested().",
    [file]: "export {}",
    [relative]: "export function nested() {}",
  });
  initGit(root);
  const graph = await snapshot(root, { loadFocus: false });
  const direct = structural("defines", file, "nested");
  const nested = { ...direct, doc };
  const reason = `two readings: ${file} gives contradicted, ${relative} gives holds`;
  assert.deepEqual(checkClaim(graph, nested), status("unchecked", { reason }));
  const fromRoot = checkClaim(graph, { ...direct, doc: "AGENTS.md" });
  assert.equal(fromRoot.value, "contradicted");
  assert.equal(fromRoot.reason, null);
  const [checked] = await checkAnchoredClaims(root, graph, [nested]);
  assert.equal(checked.value, "unchecked");
  assert.equal(checked.reason, reason);

  const exists = checkClaim(graph, { ...structural("exists", file), doc });
  assert.deepEqual(exists, status("holds", { reason: `same result for ${file} and ${relative}` }));
});

test("v2.2h resolves graph operands from the claim document", async t => {
  const directory = "extensions/cli/";
  const doc = directory + "AGENTS.md";
  const reason = "resolved relative to " + directory;
  const root = await makeRepo(t, {
    "AGENTS.md": "CLI architecture.",
    [doc]: "CLI architecture.",
    [directory + "src/index.ts"]: 'import { init } from "./continueSDK";\ninit();',
    [directory + "src/continueSDK.ts"]: "export function init() {}",
    [directory + "src/auth/login.ts"]: "export {}",
    [directory + "test/vitest.config.ts"]: "export {}",
    [directory + "src/exact.ts"]: "export function nested() {}",
    [directory + "src/ignored.ts"]: "export {}",
    [directory + ".gitignore"]: "/local/\n",
    [directory + "local/config.ts"]: "export {}",
    ["extensions/cli-other/vitest.config.ts"]: "export {}",
    "src/exact.ts": "export {}",
    "core/x.ts": "export {}",
    "outside": "A repository file with the same name as the escaping operand.",
    ".gitignore": "/src/ignored.ts\n/ignored.config.ts\n",
    "src/ignored.ts": "export {}",
    [directory + "ignored.config.ts"]: "export {}",
  });
  initGit(root);
  const graph = await snapshot(root, { loadFocus: false });
  const options = { repositoryFiles: await repositoryFiles(root) };
  const nested = (op, ...args) => ({ ...structural(op, ...args), doc });
  const cases = [
    [nested("exists", "src/index.ts"), "holds", reason, [directory + "src/index.ts"]],
    [nested("exists", "src/auth/"), "holds", reason, [directory + "src/auth/"]],
    [nested("exists", "src/continueSDK.ts#init"), "holds", reason, [directory + "src/continueSDK.ts#init"]],
    [nested("exists", "vitest.config.ts"), "holds",
      `resolved bare name vitest.config.ts -> ${directory}test/vitest.config.ts (under ${directory})`,
      [directory + "test/vitest.config.ts"]],
    [nested("exists", "src/mcp.ts"), "not built", null, undefined, ["src/mcp.ts"]],
    [nested("exists", "../../core/x.ts"), "holds", reason, ["core/x.ts"]],
    [nested("exists", "../../../outside"), "not built", null, undefined, ["../../../outside"]],
    [nested("exists", "/src/index.ts"), "not built", null, undefined, ["/src/index.ts"]],
    [{ ...nested("exists", "./core/x.ts"), doc: "AGENTS.md" }, "not built", null, undefined, ["./core/x.ts"]],
    [{ ...nested("exists", "vitest.config.ts"), doc: "AGENTS.md" }, "unchecked", "ambiguous bare name"],
    // v2.2i: both readings exist and disagree, so no verdict.
    [nested("defines", "src/exact.ts", "nested"), "unchecked",
      `two readings: src/exact.ts gives contradicted, ${directory}src/exact.ts gives holds`],
    [nested("defines", "./src/continueSDK.ts", "init"), "holds", reason, [directory + "src/continueSDK.ts", "init"]],
    [nested("depends_on", "src/index.ts", "src/continueSDK.ts#init"), "holds", reason,
      [directory + "src/index.ts", directory + "src/continueSDK.ts#init"],
      [directory + "src/index.ts:1 -> " + directory + "src/continueSDK.ts"]],
    [nested("not_depends_on", "src/index.ts", "../../core/x.ts"), "holds", reason,
      [directory + "src/index.ts", "core/x.ts"]],
  ];
  const resultOf = ({ value, reason, resolvedArgs, evidence }) => ({ value, reason, resolvedArgs, evidence });
  for (const [claim, value, reason, resolvedArgs, evidence = []] of cases) {
    const expected = { value, reason, resolvedArgs, evidence };
    assert.deepEqual(resultOf(checkClaim(graph, claim, options)), expected, JSON.stringify(claim.predicate));
    const [anchored] = await checkAnchoredClaims(root, graph, [claim], options);
    assert.deepEqual(resultOf(anchored), expected, JSON.stringify(claim.predicate));
  }
  for (const guard of [{ git: true, truncated: true }, { git: false }]) {
    const files = [...options.repositoryFiles];
    Object.defineProperty(files, "evidenceInventory", { value: { paths: files, ...guard } });
    const claim = nested("exists", "src/index.ts");
    const expected = status("not built", { evidence: ["src/index.ts"] });
    assert.deepEqual(checkClaim(graph, claim, { repositoryFiles: files }), expected);
    const [anchored] = await checkAnchoredClaims(root, graph, [claim], { repositoryFiles: files });
    assert.equal(anchored.value, expected.value);
    assert.equal(anchored.resolvedArgs, undefined);
  }
  const ignored = [["src/ignored.ts#init", "src/ignored.ts"], ["ignored.config.ts", "ignored.config.ts"],
    ["./local/config.ts", directory + "local/config.ts"]];
  const ignoredClaims = ignored.map(([path]) => nested("exists", path));
  for (const [index, result] of (await checkAnchoredClaims(root, graph, ignoredClaims, options)).entries()) {
    const [, operand] = ignored[index];
    assert.equal(result.value, "unchecked", operand);
    assert.equal(result.reason, "ignored by Git (build output or local file); not checkable from the repository");
    assert.deepEqual(result.evidence, [operand + ": ignored"]);
    assert.equal(result.resolvedArgs, undefined);
  }
});

test("v2.2 resolves Python package paths in graph operands and preserves exact or merely moved paths", async t => {
  const root = await makeRepo(t, {
    "backend/src/cct/__init__.py": "",
    "backend/src/cct/api/__init__.py": "",
    "backend/src/cct/api/dependencies.py": "def get_current_actor():\n    return None\n",
    "backend/src/cct/api/routes.py": "from .dependencies import get_current_actor\n",
    "cct/exact.py": "",
    "backend/src/cct/exact.py": "def get_current_actor():\n    return None\n",
    "infra/repo_utils/helpers.py": "",
    "src/dup/__init__.py": "",
    "src/dup/module.py": "",
    "vendor_copy/dup/__init__.py": "",
    // A unique package that was moved under a non-source-root folder must stay a drift (CodeBoarding repo_utils case).
    "infra/moved_pkg/__init__.py": "",
    "infra/moved_pkg/x.py": "",
  });
  initGit(root);
  const graph = await snapshot(root, { loadFocus: false });
  const name = "get_current_actor";
  const reason = "resolved package path cct -> backend/src/cct";
  const statuses = checkAll(graph, [
    structural("defines", "cct/api/dependencies.py", name),
    structural("depends_on", "cct/api/routes.py", "cct/api/dependencies.py#" + name),
    structural("not_depends_on", "cct/api/routes.py", "cct/api/dependencies.py#" + name),
    structural("exists", "cct/api/"),
    structural("exists", "cct/"),
    structural("defines", "cct/exact.py", name),
    structural("exists", "repo_utils/"),
    structural("exists", "dup/module.py"),
    structural("exists", "moved_pkg/x.py"),
  ]);
  assert.deepEqual(statuses.map(({value, reason}) => [value, reason]), [
    ["holds", reason], ["holds", reason], ["contradicted", reason], ["holds", reason],
    ["holds", null], ["contradicted", null], ["not built", null], ["not built", null], ["not built", null],
  ]);
  assert.deepEqual(statuses[1].evidence,
    ["backend/src/cct/api/routes.py:1 -> backend/src/cct/api/dependencies.py"]);
  assert.deepEqual(statuses[6].hints, ["possibly moved to infra/repo_utils/"]);
});

test("v2.2f disables structural and text shorthand on a fallback inventory", async t => {
  const root = await realpath(await makeRepo(t, { "src/run.ts": "export function run() {}" }));
  const graph = await snapshot(root, { loadFocus: false });
  const files = await repositoryFiles(root);
  assert.equal(files.evidenceInventory.git === true, false);
  assert.deepEqual([...files], ["src/run.ts"]);
  const exists = structural("exists", "run.ts");
  const missing = status("not built", { evidence: ["run.ts"] });
  const contains = { ...structural("contains", "run.ts", "function run"), id: "text" };
  const unchecked = status("unchecked", {
    reason: "incomplete evidence", evidence: ["Git inventory unavailable"], claimId: "text",
  });
  await t.test("structural checks with and without an explicit inventory", async () => {
    for (const options of [undefined, { repositoryFiles: files }]) {
      assert.deepEqual(checkClaim(graph, exists, options), missing);
      assert.deepEqual(checkClaim(graph, structural("exists", "src/run.ts"), options), status("holds"));
      assert.deepEqual(await checkAnchoredClaims(root, graph, [exists], options), [missing]);
    }
  });
  await t.test("text checks with and without an explicit inventory", async () => {
    for (const options of [undefined, { repositoryFiles: files }]) {
      assert.deepEqual(await checkAnchoredClaims(root, graph, [contains], options), [unchecked]);
    }
  });
});

test("checks qualified definitions and strips duplicate suffixes in Python and TypeScript", async t => {
  const graph = await graphFrom(t, {
    "a.py": "def run(): pass\nclass C: pass\nclass C:\n    def m(self): pass\n",
    "a.ts": 'export class D {}\nexport class D { m() {} ["a~2.b"]() {} }\n',
  });
  assert.deepEqual(checkClaim(graph, structural("defines", "a.py", "missing")), status("contradicted"));
  assert.deepEqual(checkClaim(graph, structural("defines", "a.py", "run")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("defines", "a.py", "C.m")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("defines", "a.ts", "D.m")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("defines", "a.ts", 'D.["a~2.b"]')), status("holds"));
  assert.deepEqual(expand(graph, "a.ts#D.m"), ["a.ts"]);
  assert.deepEqual(checkClaim(graph, structural("defines", "missing.py", "run")), {
    ...status("not built", { evidence: ["missing.py"] }), hints: ["possibly moved to a.py:1"],
  });
});

test("reports the first direct import linking two directories", async t => {
  const graph = await graphFrom(t, {
    "a/main.py": "\nimport b.one\nimport b.two\n",
    "b/one.py": "import c.end\n",
    "b/two.py": "",
    "c/end.py": "",
  });
  assert.deepEqual(checkClaim(graph, structural("depends_on", "a/", "b/")),
    status("holds", { evidence: ["a/main.py:2 -> b/one.py"] }));
  assert.deepEqual(checkClaim(graph, structural("depends_on", "a/", "c/")), status("contradicted"));
});

test("workspace component imports target their descendant files for both dependency predicates", async t => {
  const graph = await graphFrom(t, {
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/app/package.json": '{"name":"@cct/app"}',
    "packages/app/main.ts": 'import "@cct/ui";\n',
    "packages/ui/package.json": '{"name":"@cct/ui"}',
    "packages/ui/src/view.ts": "export function render() {}",
    "packages/ui-kit/package.json": '{"name":"@cct/ui-kit"}',
    "packages/ui-kit/index.ts": "",
  });
  const evidence = ["packages/app/main.ts:1: imports package packages/ui"];
  assert.deepEqual(checkClaim(graph, structural("depends_on", "packages/app/", "packages/ui/src/")),
    status("unchecked", { reason: "incomplete evidence", evidence }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "packages/app/", "packages/ui/src/view.ts#render")),
    status("unchecked", { reason: "incomplete evidence", evidence }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "packages/app/", "packages/ui-kit/")),
    status("holds"));
});

test("contradicts a dependency claim with full coverage and no import edge", async t => {
  const graph = await graphFrom(t, { "a/main.ts": "run();", "b/lib.ts": "function run() {}" });
  assert.ok(graph.edges.some(edge => edge.kind === "call" && edge.file === "a/main.ts"));
  assert.deepEqual(checkClaim(graph, { ...structural("depends_on", "a/", "b/"), time: "forward" }),
    status("contradicted", { time: "forward" }));
});

test("only Python absolute imports that could name the target block a verdict", async t => {
  const graph = await graphFrom(t, {
    "a/stdlib.py": "import json\n",
    "a/local.py": "import storage.missing\n",
    "src/storage/base.py": "",
  });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/stdlib.py", "src/storage/")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/local.py", "src/storage/")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["a/local.py:1: unresolved 'storage.missing'"] }));
});

test("an unresolved Python import matching the target file stem blocks not_depends_on", async t => {
  const graph = await graphFrom(t, { "app.py": "def broken(:\n", "tests.py": "import app\ndef test_app(): pass\n" });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "tests.py", "app.py")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["tests.py:1: unresolved 'app'"] }));
});

test("an unresolved Python import matching the target file stem blocks tested_by", async t => {
  const files = { "app.py": "def broken(:\n", "tests.py": "import app\ndef test_app(): pass\n" };
  const root = await realpath(await makeRepo(t, files));
  const graph = await snapshot(root, { loadFocus: false });
  const claims = [structural("tested_by", "app.py", "tests.py::test_app")];
  assert.deepEqual(await checkAnchoredClaims(root, graph, claims, { textRepositoryFiles: Object.keys(files) }), [
    status("unchecked", { reason: "incomplete evidence", evidence: ["tests.py:1: unresolved 'app'"] }),
  ]);
});

test("unresolved imports only block dependency verdicts for reachable target languages", async t => {
  const graph = await graphFrom(t, {
    "src/main.ts": "import(name);\n",
    "python/main.py": "from .missing import value\n",
    "targets/ts/model.ts": "",
    "targets/py/model.py": "",
  });
  const asset = "targets/assets/icon.svg";
  graph.nodes.push({ id: "file:" + asset, kind: "file", file: asset });
  for (const [op, absence] of [["depends_on", "contradicted"], ["not_depends_on", "holds"]]) {
    assert.deepEqual(checkClaim(graph, structural(op, "src/main.ts", "targets/py/")), status(absence));
    assert.deepEqual(checkClaim(graph, structural(op, "python/main.py", "targets/ts/")), status(absence));
    assert.deepEqual(checkClaim(graph, structural(op, "python/main.py", asset)), status(absence));
    assert.deepEqual(checkClaim(graph, structural(op, "src/main.ts", asset)),
      status("unchecked", { reason: "incomplete evidence", evidence: ["src/main.ts:1: unresolved '<dynamic>'"] }));
  }
});

test("a package-level import only leaves a file-level gap for reachable target languages", async t => {
  const files = {
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/agent/package.json": '{"name":"@cct/agent"}',
    "packages/agent/model.py": "",
    "packages/agent/index.ts": "",
    "consumer/agent.test.ts": 'import "@cct/agent";\ntest("agent", () => {});\n',
  };
  const root = await realpath(await makeRepo(t, files));
  const graph = await snapshot(root, { loadFocus: false });
  const source = "consumer/agent.test.ts";
  const python = "packages/agent/model.py";
  const javascript = "packages/agent/index.ts";
  const packageGap = status("unchecked", {
    reason: "incomplete evidence", evidence: [source + ":1: imports package packages/agent"],
  });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", source, python)), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("depends_on", source, python)), status("contradicted"));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", source, javascript)), packageGap);
  const claims = [python, javascript].map(target => structural("tested_by", target, source + "::agent"));
  assert.deepEqual(await checkAnchoredClaims(root, graph, claims, { textRepositoryFiles: Object.keys(files) }), [
    status("contradicted"), packageGap,
  ]);
});

test("tested_by ignores cross-language import gaps from analyzed and skipped test files", async t => {
  const files = {
    "app.py": "",
    "app.ts": "",
    "tests/test_app.py": "from .missing import value\ndef test_app(): pass\n",
    "tests/vendor/test_skipped.py": "def test_app(): pass\n",
  };
  const root = await realpath(await makeRepo(t, files));
  for (const args of [["init", "--quiet"], ["add", "-f", "--", "."]]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const graph = await snapshot(root, { loadFocus: false });
  assert.equal(expand(graph, "tests/vendor/test_skipped.py"), null);
  const claims = [
    structural("tested_by", "app.ts", "tests/test_app.py::test_app"),
    structural("tested_by", "app.ts", "tests/vendor/test_skipped.py::test_app"),
    structural("tested_by", "app.py", "tests/vendor/test_skipped.py::test_app"),
    structural("tested_by", "app.ts", "tests/vendor/test_skipped.py::test_missing"),
  ];
  assert.deepEqual(await checkAnchoredClaims(root, graph, claims, { textRepositoryFiles: Object.keys(files) }), [
    status("contradicted"), status("contradicted"),
    status("unchecked", { reason: "incomplete evidence", evidence: ["tests/vendor/test_skipped.py: test file changed since analysis"] }),
    status("not built", { evidence: ["tests/vendor/test_skipped.py::test_missing"] }),
  ]);
});

test("a Python import can name a module stem below the target directory", async t => {
  const graph = await graphFrom(t, {
    "main.py": "import mod.missing\n",
    "pkg/sub/mod.py": "",
  });
  for (const op of ["depends_on", "not_depends_on"]) {
    assert.deepEqual(checkClaim(graph, structural(op, "main.py", "pkg/")),
      status("unchecked", { reason: "incomplete evidence", evidence: ["main.py:1: unresolved 'mod.missing'"] }));
  }
});

test("records unresolved relative Python imports and blocks both absence-based verdicts", async t => {
  const graph = await graphFrom(t, { "a/main.py": "\nfrom ..missing import thing\n", "b/lib.py": "" });
  assert.deepEqual(graph.coverage.unresolvedImportSites, [{ file: "a/main.py", line: 2, specifier: "missing", level: 2 }]);
  for (const op of ["depends_on", "not_depends_on"]) {
    assert.deepEqual(checkClaim(graph, structural(op, "a/", "b/")),
      status("unchecked", { reason: "incomplete evidence", evidence: ["a/main.py:2: unresolved 'missing'"] }));
  }
});

test("records sorted Python and TypeScript parse failures and scopes gaps to the source", async t => {
  const graph = await graphFrom(t, {
    "a/broken.py": "def invalid(:\n",
    "a/broken.ts": "export const invalid = ;\n",
    "a/valid.py": "",
    "b/lib.py": "",
  });
  assert.deepEqual(graph.coverage.parseFailures, ["a/broken.py", "a/broken.ts"]);
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/", "b/")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["a/broken.py: parse errors", "a/broken.ts: parse errors"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/valid.py", "a/")), status("holds"));
});

test("a Python wildcard import is a dependency and cannot yield a false holds", async t => {
  const graph = await graphFrom(t, {
    "pkg/__init__.py": "", "pkg/b.py": "def g():\n    return 1\n",
    "pkg/a.py": "from pkg.b import *\n", "pkg/c.py": "from .b import *\n"
  });
  assert.equal(checkClaim(graph, structural("not_depends_on", "pkg/a.py", "pkg/b.py")).value, "contradicted");
  assert.equal(checkClaim(graph, structural("not_depends_on", "pkg/c.py", "pkg/b.py")).value, "contradicted");
  assert.equal(checkClaim(graph, structural("depends_on", "pkg/a.py", "pkg/b.py")).value, "holds");
});

test("contradicts a negative dependency claim when an import is present despite gaps", async t => {
  const graph = await graphFrom(t, { "a/main.py": "from .missing import x\nimport b.lib\n", "b/lib.py": "" });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/", "b/")),
    status("contradicted", { evidence: ["a/main.py:2 -> b/lib.py"] }));
});

test("reports missing symbol operands while existing symbols expand to their file", async t => {
  const graph = await graphFrom(t, { "pkg/a.py": "class C:\n    def m(self): pass\n" });
  assert.deepEqual(expand(graph, "pkg/a.py#C.m"), ["pkg/a.py"]);
  assert.deepEqual(checkClaim(graph, structural("exists", "pkg/a.py#Missing")),
    status("not built", { evidence: ["pkg/a.py#Missing"] }));
});

test("TypeScript path aliases block a verdict while external package names allow it", async t => {
  const graph = await graphFrom(t, {
    "a/alias.ts": 'import "@/lib/x";\nimport "~/lib/x";\nimport "#lib/x";\n',
    "a/package.ts": 'import "react";\nimport "@scope/pkg";\n',
    "lib/x.ts": "",
  });
  assert.equal(graph.coverage.unresolvedImports, 5);
  assert.deepEqual(graph.coverage.unresolvedImportSites[0], { file: "a/alias.ts", line: 1, specifier: "@/lib/x", level: 0 });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/alias.ts", "lib/")),
    status("unchecked", { reason: "incomplete evidence", evidence: [
      "a/alias.ts:1: unresolved '@/lib/x'", "a/alias.ts:2: unresolved '~/lib/x'", "a/alias.ts:3: unresolved '#lib/x'",
    ] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/package.ts", "lib/")), status("holds"));
});

test("caps mixed-language import detail and keeps edge and existence verdicts available", async t => {
  const graph = await graphFrom(t, {
    "app.ts": 'import "react";\n',
    "pkg/one.py": "import target.lib\n" + "import json\n".repeat(10_000),
    "pkg/two.py": "import json\n".repeat(10_000),
    "target/lib.py": "",
  });
  assert.equal(graph.coverage.unresolvedImports, 20_001);
  assert.equal(graph.coverage.unresolvedImportSites.length, 20_000);
  assert.equal(graph.coverage.unresolvedImportSitesTruncated, true);
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "app.ts", "target/")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["coverage detail truncated"] }));
  assert.deepEqual(checkClaim(graph, structural("depends_on", "pkg/", "target/")),
    status("holds", { evidence: ["pkg/one.py:1 -> target/lib.py"] }));
  assert.deepEqual(checkClaim(graph, structural("exists", "app.ts")), status("holds"));
});

test("unresolved custom TypeScript aliases block negative claims while React does not", async t => {
  const graph = await graphFrom(t, {
    "tsconfig.json": '{"extends":"./tsconfig.base.json","compilerOptions":{"paths":{"unused/*":["./unused/*"]}}}',
    "tsconfig.base.json": '{"compilerOptions":{"paths":{"@app/*":["./src/*"]}}}',
    "src/a/x.ts": 'import "@app/lib/y";\n',
    "src/a/react.ts": 'import "react";\n',
    "src/lib/index.ts": "",
  });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/", "src/lib/")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["src/a/x.ts:1: unresolved '@app/lib/y'"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/react.ts", "src/lib/")), status("holds"));
});

test("the first segment of a target path can identify an unresolved bare TypeScript import", async t => {
  const graph = await graphFrom(t, {
    "a/main.ts": 'import "lib/missing";\nimport "@scope/pkg";\n',
    "lib/index.ts": "",
  });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/", "lib/")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["a/main.ts:1: unresolved 'lib/missing'"] }));
});

test("unresolved bare workspace subpaths are gaps only for the matching package", async t => {
  const graph = await graphFrom(t, {
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/app/package.json": '{"name":"app"}',
    "packages/app/main.ts": 'void import("@cct/ui/missing");\nvoid import("store/missing");\nvoid import("@cct/ui-kit/missing");',
    "packages/ui/package.json": '{"name":"@cct/ui"}',
    "packages/ui/src/main.ts": "",
    "packages/state/package.json": '{"name":"store"}',
    "packages/state/main.ts": "",
    "packages/other/package.json": '{"name":"@cct/other"}',
    "packages/other/main.ts": "",
  });
  for (const op of ["depends_on", "not_depends_on"]) {
    assert.deepEqual(checkClaim(graph, structural(op, "packages/app/", "packages/ui/src/")),
      status("unchecked", { reason: "incomplete evidence", evidence: [
        "packages/app/main.ts:1: unresolved '@cct/ui/missing'",
      ] }));
    assert.deepEqual(checkClaim(graph, structural(op, "packages/app/", "packages/state/main.ts")),
      status("unchecked", { reason: "incomplete evidence", evidence: [
        "packages/app/main.ts:2: unresolved 'store/missing'",
      ] }));
  }
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "packages/app/", "packages/other/")), status("holds"));
});

test("unresolved relative assets affect coverage only for targets with the same extension", async t => {
  const graph = await graphFrom(t, {
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/app/package.json": '{"name":"app"}',
    "packages/app/assets.ts": 'import "./style.css";\nimport "../icon.svg?url";\nimport "./logo.png";\nimport "./settings.json";',
    "packages/app/main.ts": 'import "./missing";\nimport "./missing.tsx";',
    "packages/lib/package.json": '{"name":"lib"}',
    "packages/lib/index.ts": "",
  });
  const assets = "packages/app/assets.ts";
  const target = "packages/lib/index.ts";
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", assets, target)), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("depends_on", assets, target)), status("contradicted"));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "packages/app/main.ts", target)),
    status("unchecked", { reason: "incomplete evidence", evidence: [
      "packages/app/main.ts:1: unresolved './missing'",
      "packages/app/main.ts:2: unresolved './missing.tsx'",
    ] }));

  const svg = "packages/lib/asset.svg";
  graph.nodes.push({ id: "file:" + svg, kind: "file", file: svg });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", assets, svg)),
    status("unchecked", { reason: "incomplete evidence", evidence: ["packages/app/assets.ts:2: unresolved '../icon.svg?url'"] }));
});

test("intent CLI reports all four statuses from an unversioned repo and rejects invalid claims files", async t => {
  const root = await makeRepo(t, { "a.py": "def run(): pass\n" });
  const claimsFile = path.join(root, "claims.json");
  const args = [path.join(__dirname, "../bin/assessment.cjs"), "intent", root, "--claims", claimsFile];
  const claims = [
    { id: "exists", kind: "structural", predicate: { op: "exists", args: ["a.py"] } },
    { ...structural("defines", "a.py", "missing"), id: "definition", time: "forward" },
    { ...structural("exists", "b.py"), id: "future" },
    { id: "description", kind: "descriptive", quote: "A description." },
  ];
  await writeFile(claimsFile, JSON.stringify({ claims }));
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    statuses: [
      status("holds", { claimId: "exists" }),
      status("contradicted", { claimId: "definition", time: "forward" }),
      status("not built", { claimId: "future", evidence: ["b.py"] }),
      status("unchecked", { claimId: "description", reason: "not structural" }),
    ],
    summary: { holds: 1, contradicted: 1, "not built": 1, unchecked: 1 },
  });

  for (const invalid of ["{", '{"claims":null}', '{"claims":[null]}']) {
    await writeFile(claimsFile, invalid);
    const failure = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(failure.status, 2);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, /Invalid claims file/);
  }
});

async function runIntent(t, root, claims, { flags = [], env } = {}) {
  const directory = await makeRepo(t, { "claims.json": JSON.stringify({ claims }) });
  const args = [path.join(__dirname, "../bin/assessment.cjs"), "intent", root, "--claims", path.join(directory, "claims.json"), ...flags];
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("tracked but unanalyzed sources only block dependency verdicts for reachable target languages", async t => {
  const js = "static_analyzer/x/node_modules/y/index.js";
  const py = "python_analyzer/vendor/skipped.py";
  const root = await realpath(await makeRepo(t, {
    [js]: "",
    [py]: "",
    "static_analyzer/parser.py": "",
    "python_analyzer/helper.ts": "",
    "agents/agent.py": "",
    "types/agent.ts": "",
    "types/icon.svg": "<svg />",
  }));
  for (const args of [["init", "--quiet"], ["add", "-f", "--", "."]]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const graph = await snapshot(root, { loadFocus: false });
  const options = { repositoryFiles: await repositoryFiles(root) };
  for (const file of [js, py]) {
    assert.ok(options.repositoryFiles.includes(file));
    assert.equal(expand(graph, file), null);
  }
  for (const [op, absence] of [["depends_on", "contradicted"], ["not_depends_on", "holds"]]) {
    for (const [source, target] of [["static_analyzer/", "agents/"], ["python_analyzer/", "types/"],
      [js, "agents/"], [py, "types/"], ["static_analyzer/x/", "agents/"]]) {
      assert.deepEqual(checkClaim(graph, structural(op, source, target), options), status(absence));
    }
    for (const [source, target, skipped] of [["static_analyzer/", "types/", js], ["python_analyzer/", "agents/", py]]) {
      assert.deepEqual(checkClaim(graph, structural(op, source, target), options),
        status("unchecked", { reason: "incomplete evidence", evidence: [skipped + ": not analyzed"] }));
    }
  }
});

test("intent CLI uses the Git inventory for existence claims only", async t => {
  const root = await makeRepo(t, {
    ".gitignore": "backend/Dockerfile\nignored/\n",
    "backend/Dockerfile": "FROM scratch\n",
    "docs/deploy.md": "Deploy the service.",
    "ignored/notes.txt": "Ignore this file.",
    "deleted.txt": "Remove this file.",
  });
  for (const args of [["init", "--quiet"], ["add", "-f", "--", "backend/Dockerfile", "deleted.txt"]]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  await rm(path.join(root, "deleted.txt"));
  const { statuses } = await runIntent(t, root, [
    structural("exists", "backend/Dockerfile"),
    structural("exists", "docs/"),
    structural("exists", "ignored/"),
    structural("exists", "deleted.txt"),
    structural("defines", "backend/Dockerfile", "FROM"),
    structural("depends_on", "backend/", "docs/"),
  ]);
  assert.deepEqual(statuses, [
    status("holds"),
    status("holds"),
    status("unchecked", {
      reason: "ignored by Git (build output or local file); not checkable from the repository",
      evidence: ["ignored/: ignored"],
    }),
    status("not built", { evidence: ["deleted.txt"] }),
    status("unchecked", { reason: "not analyzed" }),
    status("unchecked", { reason: "not analyzed" }),
  ]);
});

test("intent checks missing graph operands against nested Git ignore rules", async t => {
  const root = await makeRepo(t, {
    "extensions/cli/.gitignore": "dist/\ntracked.ts\nretained.ts\n",
    "extensions/cli/tracked.ts": "export function run() {}",
    "extensions/cli/retained.ts": "export function run() {}",
    "core/index.ts": "export {}",
  });
  initGit(root);
  await git(root, ["add", "-f", "--", "extensions/cli/tracked.ts", "extensions/cli/retained.ts"]);
  await rm(path.join(root, "extensions/cli/tracked.ts"));
  const ignored = operand => status("unchecked", {
    reason: "ignored by Git (build output or local file); not checkable from the repository",
    evidence: [operand + ": ignored"],
  });
  const { statuses } = await runIntent(t, root, [
    structural("exists", "extensions/cli/dist/"),
    structural("defines", "extensions/cli/dist/main.ts", "run"),
    structural("depends_on", "extensions/cli/dist/", "core/"),
    structural("not_depends_on", "core/", "extensions/cli/dist/"),
    structural("exists", "extensions/cli/tracked.ts#run"),
    structural("exists", "tracked.ts"),
    structural("exists", "extensions/cli/missing/"),
    structural("exists", "extensions/cli/retained.ts#missing"),
  ]);
  assert.deepEqual(statuses, [
    ignored("extensions/cli/dist/"),
    ignored("extensions/cli/dist/main.ts"),
    ignored("extensions/cli/dist/"),
    ignored("extensions/cli/dist/"),
    ignored("extensions/cli/tracked.ts"),
    { ...ignored("extensions/cli/tracked.ts"), resolvedArgs: ["extensions/cli/tracked.ts"] },
    status("not built", { evidence: ["extensions/cli/missing/"] }),
    status("not built", { evidence: ["extensions/cli/retained.ts#missing"] }),
  ]);
});

test("dependency absence requires coverage of unparsed source languages in the inventory", async t => {
  const root = await makeRepo(t, {
    "extensions/intellij/Z.kt": "package intellij",
    "extensions/intellij/A.kt": "package intellij",
    "extensions/mixed/plugin.kt": "package plugin",
    "extensions/mixed/index.ts": "export {}",
    "extensions/with-edge/plugin.kt": "package plugin",
    "extensions/with-edge/index.ts": "import '../../core';",
    "extensions/ts-only/index.ts": "export {}",
    "core/index.ts": "export {}",
  });
  initGit(root);
  const unavailable = (count, first) => status("unchecked", {
    reason: "incomplete evidence",
    evidence: [`${count} files in languages not analyzed (e.g. ${first})`],
  });
  const claims = ["depends_on", "not_depends_on"].flatMap(op =>
    ["intellij/", "intellij/A.kt", "mixed/", "with-edge/", "ts-only/"].map(source =>
      structural(op, "extensions/" + source, "core/")));
  const { statuses } = await runIntent(t, root, claims);
  const edge = { evidence: ["extensions/with-edge/index.ts:1 -> core/index.ts"] };
  const gaps = [
    unavailable(2, "extensions/intellij/A.kt"),
    unavailable(1, "extensions/intellij/A.kt"),
    unavailable(1, "extensions/mixed/plugin.kt"),
  ];
  assert.deepEqual(statuses, [
    ...gaps, status("holds", edge), status("contradicted"),
    ...gaps, status("contradicted", edge), status("holds"),
  ]);
  const graph = await snapshot(root, { loadFocus: false });
  assert.deepEqual(await checkAnchoredClaims(root, graph, claims), statuses);
});

test("missing qualified file paths get up to three sorted same-name hints in their parent subtree", async t => {
  const missing = "binary/pkgJson/package.json";
  const matches = ["mac/x64", "b", "a", "c"].map(platform => `binary/pkgJson/${platform}/package.json`);
  const root = await makeRepo(t, Object.fromEntries([
    ...matches, "binary/pkgJson-other/package.json", "binary/outside/package.json",
  ].map(file => [file, "{}"])));
  initGit(root);
  const claims = [structural("exists", missing)];
  const { statuses } = await runIntent(t, root, claims);
  assert.deepEqual(statuses, [{
    ...status("not built", { evidence: [missing] }),
    hints: matches.sort().slice(0, 3).map(file => "same name at " + file),
  }]);
  const graph = await snapshot(root, { loadFocus: false });
  assert.deepEqual(await checkAnchoredClaims(root, graph, claims), statuses);
});

test("Task 5.1 reports files omitted by the analyzer, including in partly mapped directories", async t => {
  const root = await makeRepo(t, {
    "src/only/big.ts": "import '../b';\n//" + "a".repeat(800_000),
    "src/mixed/big.ts": "import '../b';\n//" + "a".repeat(800_000),
    "src/mixed/other#draft.ts": "import '../b';\n//" + "a".repeat(800_000),
    "src/mixed/ok.ts": "export {}",
    "src/b.ts": "export {}",
    "python/a/big.py": "import b.y\n#" + "a".repeat(800_000),
    "python/a/ok.py": "",
    "python/b/y.py": "",
    "src/other/ok.d.ts": "",
    "src/other/x.vue": '<script>import "../b"</script>',
    "src/other/y.svelte": '<script>import "../b"</script>',
    "src/other/z.astro": '---\nimport "../b"\n---',
  });
  const { statuses } = await runIntent(t, root, [
    structural("not_depends_on", "src/only/", "src/b.ts"),
    structural("depends_on", "src/only/big.ts", "src/b.ts"),
    structural("defines", "src/only/big.ts", "f"),
    structural("exists", "src/only/big.ts"),
    structural("not_depends_on", "src/mixed/", "src/b.ts"),
    structural("not_depends_on", "python/a/", "python/b/"),
    structural("defines", "python/a/big.py", "x"),
    structural("depends_on", "python/a/ok.py", "python/b/"),
    structural("not_depends_on", "src/other/", "src/b.ts"),
    structural("not_depends_on", "src/b.ts", "src/only/big.ts#f"),
    structural("depends_on", "src/b.ts", "missing.ts"),
    structural("not_depends_on", "src/mixed/other#draft.ts#f", "src/b.ts"),
  ]);
  const unchecked = evidence => status("unchecked", { reason: "not analyzed", evidence });
  assert.deepEqual(statuses.slice(0, 4), [
    unchecked(["src/only/big.ts: not analyzed"]), unchecked(["src/only/big.ts: not analyzed"]), unchecked([]), status("holds"),
  ]);
  for (const [index, files] of [
    [4, ["src/mixed/big.ts", "src/mixed/other#draft.ts"]],
    [5, ["python/a/big.py"]],
    [8, ["src/other/x.vue", "src/other/y.svelte", "src/other/z.astro"]],
  ]) {
    assert.equal(statuses[index].value, "unchecked");
    assert.equal(statuses[index].reason, "incomplete evidence");
    for (const file of files) assert.ok(statuses[index].evidence.includes(file + ": not analyzed"));
  }
  assert.deepEqual(statuses[6], unchecked([]));
  assert.equal(statuses[7].value, "unchecked");
  assert.deepEqual(statuses[9], unchecked([]));
  assert.deepEqual(statuses[10], status("not built", { evidence: ["missing.ts"] }));
  assert.deepEqual(statuses[11], unchecked(["src/mixed/other#draft.ts: not analyzed"]));
});

test("Task 5.2 truncation blocks absence-based verdicts while direct evidence still counts", async t => {
  const graph = await graphFrom(t, { "src/a/x.ts": "import '../b';\n", "src/b.ts": "", "src/c.ts": "" });
  graph.coverage.truncated = true;
  const evidence = ["src/a/x.ts:1 -> src/b.ts"];
  for (const op of ["depends_on", "not_depends_on"]) {
    assert.deepEqual(checkClaim(graph, structural(op, "src/a/", "src/c.ts")),
      status("unchecked", { reason: "incomplete evidence", evidence: ["analysis truncated"] }));
  }
  assert.deepEqual(checkClaim(graph, structural("defines", "src/b.ts", "missing")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["analysis truncated"] }));
  assert.deepEqual(checkClaim(graph, structural("depends_on", "src/a/", "src/b.ts")), status("holds", { evidence }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/", "src/b.ts")), status("contradicted", { evidence }));
  assert.deepEqual(checkClaim(graph, structural("exists", "src/a/x.ts")), status("holds"));
});

test("Task 5.3 unresolved Python namespace imports can name a nested package root", async t => {
  const graph = await graphFrom(t, {
    "backend/app/a/x.py": "from app.lib import y\n",
    "backend/app/lib/y.py": "z = 1\n",
  });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "backend/app/a/", "backend/app/lib/")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["backend/app/a/x.py:1: unresolved 'app.lib'"] }));
});

test("Task 5.3 an ambiguous Python module name can refer to either package root", async t => {
  const graph = await graphFrom(t, {
    "backend/app/__init__.py": "",
    "backend/app/a.py": "import app.b\n",
    "backend/app/b.py": "",
    "worker/app/__init__.py": "",
    "worker/app/b.py": "",
  });
  for (const target of ["backend/app/b.py", "worker/app/b.py"]) {
    assert.deepEqual(checkClaim(graph, structural("not_depends_on", "backend/app/a.py", target)),
      status("unchecked", { reason: "incomplete evidence", evidence: ["backend/app/a.py:1: unresolved 'app.b'"] }));
  }
});

test("Task 5.4 non-literal TypeScript imports and template literals are coverage gaps", async t => {
  const graph = await graphFrom(t, {
    "src/a/x.ts": "const n = '../b';\nimport(n);\nrequire(n);\nimport(`./${n}`);\nimport(`../b`);\nrequire(`../b`);\n",
    "src/a/y.ts": "const n = '../b';\nimport(n);\nrequire(n);\nimport(`./${n}`);\n",
    "src/a/literal.cjs": "require('../b');\n",
    "src/a/ambient.ts": "declare function require(name: string): unknown;\nconst name = '../b'; require(name);\nexport {};",
    "src/a/node.mjs": "import { createRequire as makeRequire } from 'node:module';\nconst require = makeRequire(import.meta.url);\nconst name = '../b'; require(name);",
    "src/a/shadow.ts": "function load(require: (name: string) => void, name: string) { require(name); }",
    "src/a/local-base.mjs": "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nrequire('./target.cjs');",
    "src/a/other-base.mjs": "import { createRequire } from 'node:module';\nconst require = createRequire(new URL('../other/base.cjs', import.meta.url));\nrequire('./target.cjs');",
    "src/a/target.cjs": "",
    "src/other/target.cjs": "",
    "src/b.ts": "export {}",
  });
  // A template literal without substitutions is statically known (E1(b), 2026-11-22): it resolves.
  assert.deepEqual(checkClaim(graph, structural("depends_on", "src/a/x.ts", "src/b.ts")),
    status("holds", { evidence: ["src/a/x.ts:5 -> src/b.ts"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/x.ts", "src/b.ts")),
    status("contradicted", { evidence: ["src/a/x.ts:5 -> src/b.ts"] }));
  for (const op of ["depends_on", "not_depends_on"]) {
    assert.deepEqual(checkClaim(graph, structural(op, "src/a/y.ts", "src/b.ts")),
      status("unchecked", { reason: "incomplete evidence",
        evidence: [2, 3, 4].map(line => `src/a/y.ts:${line}: unresolved '<dynamic>'`) }));
  }
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/literal.cjs", "src/b.ts")),
    status("contradicted", { evidence: ["src/a/literal.cjs:1 -> src/b.ts"] }));
  for (const [file, line] of [["src/a/ambient.ts", 2], ["src/a/node.mjs", 3]]) {
    assert.deepEqual(checkClaim(graph, structural("not_depends_on", file, "src/b.ts")),
      status("unchecked", { reason: "incomplete evidence", evidence: [`${file}:${line}: unresolved '<dynamic>'`] }));
  }
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/shadow.ts", "src/b.ts")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("depends_on", "src/a/local-base.mjs", "src/a/target.cjs")),
    status("holds", { evidence: ["src/a/local-base.mjs:3 -> src/a/target.cjs"] }));
  assert.deepEqual(checkClaim(graph, structural("depends_on", "src/a/other-base.mjs", "src/a/target.cjs")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["src/a/other-base.mjs:3: unresolved '<dynamic>'"] }));
});

test("Task 5.4 Python import calls record dynamic sites and resolve string literals", async t => {
  const graph = await graphFrom(t, {
    "a/dynamic.py": 'import importlib\nimportlib.import_module(name)\n__import__(name)\nimportlib.import_module(f"b.{name}")\ndef load(value=importlib.import_module(name)): pass\n',
    "a/importlib_literal.py": 'import importlib\nimportlib.import_module("b.y")\n',
    "a/builtin_literal.py": '__import__("b.y")\n',
    "a/unresolved.py": 'import importlib\nimportlib.import_module("b.missing")\n',
    "a/aliased.py": "import importlib as il\nfrom importlib import import_module as load\nil.import_module(name)\nload(name)\n",
    "a/aliased_literal.py": 'from importlib import import_module as load\nload("b.y")\n',
    "a/aliased_shadowed.py": "from importlib import import_module as load\ndef f(load, name):\n    load(name)\n",
    "a/fromlist.py": '__import__("b", fromlist=["y"])\n',
    "a/fake_import.py": 'def __import__(name): pass\n__import__("b.y")\n',
    "a/fake_importlib.py": 'class Fake:\n    def import_module(self, name): pass\nimportlib = Fake()\nimportlib.import_module("b.y")\n',
    "b/__init__.py": "",
    "b/y.py": "",
    "unrelated/z.ts": "",
    "unrelated/z.py": "",
  });
  for (const op of ["depends_on", "not_depends_on"]) {
    assert.deepEqual(checkClaim(graph, structural(op, "a/dynamic.py", "unrelated/z.py")),
      status("unchecked", { reason: "incomplete evidence",
        evidence: [2, 3, 4, 5].map(line => `a/dynamic.py:${line}: unresolved '<dynamic>'`) }));
  }
  for (const [file, line] of [["a/importlib_literal.py", 2], ["a/builtin_literal.py", 1]]) {
    assert.deepEqual(checkClaim(graph, structural("not_depends_on", file, "b/y.py")),
      status("contradicted", { evidence: [`${file}:${line} -> b/y.py`] }));
  }
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/unresolved.py", "b/y.py")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["a/unresolved.py:2: unresolved 'b.missing'"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/aliased.py", "unrelated/z.py")),
    status("unchecked", { reason: "incomplete evidence",
      evidence: [3, 4].map(line => `a/aliased.py:${line}: unresolved '<dynamic>'`) }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/aliased_literal.py", "b/y.py")),
    status("contradicted", { evidence: ["a/aliased_literal.py:2 -> b/y.py"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/aliased_shadowed.py", "b/y.py")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "a/fromlist.py", "b/y.py")),
    status("contradicted", { evidence: ["a/fromlist.py:1 -> b/y.py"] }));
  for (const file of ["a/fake_import.py", "a/fake_importlib.py"]) {
    assert.deepEqual(checkClaim(graph, structural("depends_on", file, "b/y.py")), status("contradicted"));
  }
});

test("Task 5.5 a package import only proves a dependency on directories containing the package", async t => {
  const graph = await graphFrom(t, {
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/ui/package.json": '{"name":"@cct/ui","main":"src/index.ts"}',
    "packages/ui/src/index.ts": "export {}",
    "packages/ui/src/button.ts": "export function render() {}",
    "consumer/main.ts": "import '@cct/ui';\n",
    "consumer/direct.ts": "import '../packages/ui/src/button';\n",
  });
  for (const target of ["packages/ui/src/button.ts", "packages/ui/src/button.ts#render", "packages/ui/src/"]) {
    for (const op of ["depends_on", "not_depends_on"]) {
      assert.deepEqual(checkClaim(graph, structural(op, "consumer/main.ts", target)),
        status("unchecked", { reason: "incomplete evidence", evidence: ["consumer/main.ts:1: imports package packages/ui"] }));
    }
  }
  for (const target of ["packages/", "packages/ui/"]) {
    const evidence = ["consumer/main.ts:1 -> component:packages/ui"];
    assert.deepEqual(checkClaim(graph, structural("depends_on", "consumer/main.ts", target)), status("holds", { evidence }));
    assert.deepEqual(checkClaim(graph, structural("not_depends_on", "consumer/main.ts", target)), status("contradicted", { evidence }));
  }
  assert.deepEqual(checkClaim(graph, structural("depends_on", "consumer/direct.ts", "packages/ui/src/button.ts#render")),
    status("holds", { evidence: ["consumer/direct.ts:1 -> packages/ui/src/button.ts"] }));
});

test("Task 5.6 defines requires a file operand", async t => {
  const graph = await graphFrom(t, { "a/m.py": "def g():\n    pass\n", "a/data#draft.ts": "export function g() {}" });
  for (const operand of ["a/", "a/m.py#g", "missing/", "missing.py#g"]) {
    assert.deepEqual(checkClaim(graph, structural("defines", operand, "g")),
      status("unchecked", { reason: "no predicate" }));
  }
  assert.deepEqual(checkClaim(graph, structural("defines", "a/m.py", "g")), status("holds"));
  assert.deepEqual(checkClaim(graph, structural("defines", "a/data#draft.ts", "g")), status("holds"));
});

test("Task 5.7 invalid Python flag, environment and setting stop interpreter discovery", async t => {
  const root = await makeRepo(t, {
    "src/a/x.py": "import b.y\n",
    "src/a/ok.ts": "export {}",
    "src/b/y.py": "",
    "src/b/z.ts": "",
  });
  const tools = await makeRepo(t, {});
  const missing = path.join(tools, "missing-python");
  const failing = path.join(tools, "failing-python");
  const fallback = path.join(tools, "fallback-python");
  await writeFile(failing, "#!/bin/sh\ncase \"$*\" in\n  *--version*) echo 'Python 3.12.16' ;;\n  *) exit 1 ;;\nesac\n", { mode: 0o700 });
  await writeFile(fallback, "#!/bin/sh\ncase \"$*\" in\n  *--version*) echo 'Python 3.12.16' ;;\n  *) /bin/cat >/dev/null; echo '[]' ;;\nesac\n", { mode: 0o700 });
  await symlink(fallback, path.join(tools, "python3.14"));
  const cli = path.join(__dirname, "../bin/assessment.cjs");
  const env = { ...process.env, PATH: tools, ARCHITECTURE_ASSESSMENT_PYTHON: fallback };
  const cliGraph = spawnSync(process.execPath, [cli, "snapshot", root, "--python", missing], { encoding: "utf8", env });
  const envGraph = spawnSync(process.execPath, [cli, "snapshot", root], {
    encoding: "utf8", env: { ...env, ARCHITECTURE_ASSESSMENT_PYTHON: missing },
  });
  const settingGraph = spawnSync(process.execPath, ["-e",
    "require(process.argv[1]).snapshot(process.argv[2], { pythonExecutable: process.argv[3] }).then(graph => console.log(JSON.stringify(graph)))",
    path.join(__dirname, "../src/snapshot.cjs"), root, failing], {
    encoding: "utf8", env: { ...env, ARCHITECTURE_ASSESSMENT_PYTHON: "" },
  });
  const inventory = await repositoryFiles(await realpath(root));
  for (const [result, configured] of [[cliGraph, missing], [envGraph, missing], [settingGraph, failing]]) {
    assert.equal(result.status, 0, result.stderr);
    const graph = JSON.parse(result.stdout);
    assert.ok(graph.warnings.some(warning => warning.includes(configured)), JSON.stringify(graph.warnings));
    assert.equal(Object.hasOwn(graph.coverage, "pythonVersion"), false);
    assert.equal(expand(graph, "src/a/x.py"), null);
    const status = checkClaim(graph, structural("not_depends_on", "src/a/", "src/b/"), { repositoryFiles: inventory });
    assert.equal(status.value, "unchecked");
    assert.ok(status.evidence.includes("src/a/x.py: not analyzed"));
  }
  const { statuses } = await runIntent(t, root, [
    structural("not_depends_on", "src/a/x.py", "src/b/y.py"),
    structural("defines", "src/a/x.py", "f"),
  ], { flags: ["--python", missing], env });
  assert.deepEqual(statuses, [
    status("unchecked", { reason: "not analyzed", evidence: ["src/a/x.py: not analyzed"] }),
    status("unchecked", { reason: "not analyzed" }),
  ]);
});

test("Task 6.1 TypeScript import types contribute resolved edges and unresolved sites", async t => {
  const graph = await graphFrom(t, {
    "src/a/resolved.ts": "type T = import('../b').X;\n",
    "src/a/unresolved.ts": "type T = import('../missing').X;\n",
    "src/a/dynamic.ts": "type T = import(P).X;\n",
    "src/b.ts": "export type X = number;\n",
  });
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/resolved.ts", "src/b.ts")),
    status("contradicted", { evidence: ["src/a/resolved.ts:1 -> src/b.ts"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/unresolved.ts", "src/b.ts")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["src/a/unresolved.ts:1: unresolved '../missing'"] }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/dynamic.ts", "src/b.ts")),
    status("unchecked", { reason: "incomplete evidence", evidence: ["src/a/dynamic.ts:1: unresolved '<dynamic>'"] }));
});

for (const git of [false, true]) {
  test(`Task 6.2 skipped symlink files and directories are coverage gaps in ${git ? "Git" : "walk"} inventory`, async t => {
    const root = await makeRepo(t, { "src/a/ok.ts": "", "src/b.ts": "", "elsewhere/source.ts": "" });
    const outside = await makeRepo(t, { "x.ts": "import '../b';" });
    if (git) {
      const result = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    }
    await symlink("../../elsewhere/source.ts", path.join(root, "src/a/linked.ts"), "file");
    await symlink(outside, path.join(root, "src/a/linked-dir"), "dir");
    await symlink("missing", path.join(root, "src/a/broken"), "file");
    const { statuses } = await runIntent(t, root, [
      structural("not_depends_on", "src/a/", "src/b.ts"),
      structural("depends_on", "src/a/", "src/b.ts"),
      structural("not_depends_on", "src/a/linked-dir/", "src/b.ts"),
      structural("not_depends_on", "src/a/linked.ts", "src/b.ts"),
      structural("not_depends_on", "src/a/ok.ts", "src/b.ts"),
      structural("exists", "src/a/linked-dir/x.ts"),
    ]);
    const gaps = ["src/a/broken", "src/a/linked-dir", "src/a/linked.ts"].map(file => `${file}: symlink not analyzed`);
    assert.deepEqual(statuses, [
      status("unchecked", { reason: "incomplete evidence", evidence: gaps }),
      status("unchecked", { reason: "incomplete evidence", evidence: gaps }),
      status("unchecked", { reason: "not analyzed", evidence: [gaps[1]] }),
      status("unchecked", { reason: "not analyzed", evidence: [gaps[2]] }),
      status("holds"),
      status("not built", { evidence: ["src/a/linked-dir/x.ts"] }),
    ]);
  });
}

for (const [name, code, target, missing] of [
  ["reference path", specifier => `/// <reference path="${specifier}" />`, "../b.js", "missing.js"],
  ["require.resolve", specifier => `require.resolve('${specifier}');`, "../b", "../missing"],
  ["jest.mock", specifier => `jest.mock('${specifier}');`, "../b", "../missing"],
  ["vi.mock", specifier => `vi.mock('${specifier}');`, "../b", "../missing"],
  ["new URL", specifier => `new URL('${specifier}', import.meta.url);`, "b.js", "missing.js"],
  ["JSDoc import type", specifier => `/** @type {import('${specifier}').X} */\nlet x;`, "../b", "../missing"],
]) {
  test(`Task 6.3 ${name} contributes resolved edges and unresolved sites`, async t => {
    const targetFile = name === "new URL" ? "src/a/b.js" : "src/b.js";
    const graph = await graphFrom(t, {
      "src/a/resolved.js": code(target),
      "src/a/unresolved.js": code(missing),
      [targetFile]: "export class X {}",
      "unrelated/other.js": "",
    });
    assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/resolved.js", targetFile)),
      status("contradicted", { evidence: [`src/a/resolved.js:1 -> ${targetFile}`] }));
    const relativeMissing = missing.startsWith(".") ? missing : "./" + missing;
    assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/unresolved.js", targetFile)),
      status("unchecked", { reason: "incomplete evidence", evidence: [`src/a/unresolved.js:1: unresolved '${relativeMissing}'`] }));
    if (name === "new URL") {
      assert.deepEqual(checkClaim(graph, structural("not_depends_on", "src/a/unresolved.js", "unrelated/other.js")),
        status("holds"));
    }
  });
}

test("Task 6.4 intent operands are case-sensitive", async t => {
  const root = await makeRepo(t, { "src/A/x.ts": "import '../b';", "src/b.ts": "export class X {}" });
  const { statuses } = await runIntent(t, root, [
    structural("not_depends_on", "src/a/", "src/b.ts"),
    structural("exists", "SRC/b.ts"),
    structural("exists", "src/b.ts#x"),
  ]);
  assert.deepEqual(statuses.map(({ value, evidence }) => ({ value, evidence })), [
    { value: "not built", evidence: ["src/a/"] },
    { value: "not built", evidence: ["SRC/b.ts"] },
    { value: "not built", evidence: ["src/b.ts#x"] },
  ]);
});

test("intent CLI walks an unversioned repository using the analyzer exclusions", async t => {
  const root = await makeRepo(t, {
    "deployment/Dockerfile": "FROM scratch\n",
    "node_modules/demo/README.md": "Installed dependency.",
    "vendor/demo/README.md": "Vendored dependency.",
  });
  const { statuses } = await runIntent(t, root, [
    structural("exists", "deployment/"),
    structural("exists", "node_modules/demo/README.md"),
    structural("exists", "vendor/"),
  ]);
  assert.deepEqual(statuses, [
    status("holds"),
    status("not built", { evidence: ["node_modules/demo/README.md"] }),
    status("not built", { evidence: ["vendor/"] }),
  ]);
});

test("intent CLI treats whole names outside the symbol index as unchecked", async t => {
  const root = await makeRepo(t, {
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/app/package.json": '{"name":"app"}',
    "packages/app/main.ts": "export type Settings = {};\nexport const MODE_NAME = 1;\nclass Current { run() {} }\n",
    "backend/config.py": "MAX_DEPTH = 3\n",
  });
  const file = "packages/app/main.ts";
  const { statuses } = await runIntent(t, root, [
    structural("defines", file, "Options.Settings"),
    structural("defines", file, "Old.run"),
    structural("defines", "backend/config.py", "MAX_DEPTH"),
    structural("defines", file, "MODE"),
    structural("defines", file, "settings"),
    structural("defines", file, "Current.run"),
  ]);
  const unchecked = status("unchecked", { reason: "name present but not an indexed symbol" });
  assert.deepEqual(statuses, [unchecked, unchecked, unchecked, status("contradicted"), status("contradicted"), status("holds")]);
});

test("intent CLI replaces a stale line range with the first line of a Markdown quote", async t => {
  const root = await makeRepo(t, {
    "a.ts": "",
    "docs/architecture.md": "# Architecture\r\n\r\nThe [**`worker_pool`**](api.md#pool)\r\n  _dispatches_\t jobs.\r\nThe worker_pool dispatches jobs.\r\n",
  });
  const claim = { ...structural("exists", "a.ts"), doc: "docs/architecture.md", lines: [80, 81],
    quote: "The `worker_pool` dispatches   jobs." };
  const { statuses, summary } = await runIntent(t, root, [claim]);
  // The anchor is the first line; lines span the whole quote (lines 3-4), as extract writes them.
  assert.deepEqual(statuses, [{ ...status("holds"), lines: [3, 4], anchor: { line: 3 },
    staleReason: "outside a Git work tree" }]);
  assert.deepEqual(summary, { holds: 1 });
});

const DOCUMENT_DATE = "2024-01-02T12:00:00Z";
const LATER_DATE = "2024-01-03T12:00:00Z";
const seconds = date => Date.parse(date) / 1000;

async function commitFixture(root, date, authorDate = date) {
  await git(root, ["add", "--", "."]);
  await git(root, [
    "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "commit", "--quiet", "-m", "fixture",
  ], { env: { ...process.env, GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_DATE: date } });
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

function anchoredClaim(claim) {
  return { ...claim, doc: "doc.md", quote: "The worker dispatches jobs.", lines: [90, 91] };
}

test("Task 7.1–3 uses the anchored section, ignores an unrelated edit, and picks the newest inventory file", async t => {
  const root = await makeRepo(t, {
    "doc.md": "# Architecture\n## Worker\nThe worker dispatches jobs.\n\n### Details\nMore information.\n\n## Unrelated\nOld text.\n",
    "src/worker.ts": "export class Worker {}\n",
    "src/nested/schema.json": "{}\n",
    "other.ts": "export {};\n",
  });
  await git(root, ["init", "--quiet"]);
  await commitFixture(root, DOCUMENT_DATE);
  const sectionDate = "2024-01-02T18:00:00Z";
  const docFile = path.join(root, "doc.md");
  const document = "# Architecture\n## Worker\nThe worker dispatches jobs.\n\n### Details\nUpdated information.\n\n## Unrelated\nOld text.\n";
  await writeFile(docFile, document);
  const docCommit = await commitFixture(root, sectionDate, "2024-01-20T12:00:00Z");
  await writeFile(path.join(root, "src/worker.ts"), "export class Worker { dispatch() {} }\n");
  await commitFixture(root, "2024-01-03T01:00:00Z");
  await writeFile(path.join(root, "src/nested/schema.json"), '{"worker": true}\n');
  const elementCommit = await commitFixture(root, LATER_DATE);
  await writeFile(docFile, document.replace("Old text.", "New text."));
  await commitFixture(root, "2024-01-04T12:00:00Z");
  const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("depends_on", "other.ts", "src/"))]);
  assert.deepEqual(result, {
    ...status("contradicted"), lines: [3, 3], anchor: { line: 3 }, stale: true,
    staleEvidence: {
      section: { doc: "doc.md", start: 2, end: 7, commit: docCommit, time: seconds(sectionDate) },
      element: { path: "src/nested/schema.json", commit: elementCommit, time: seconds(LATER_DATE) },
    },
  });
});

test("Task 7.1–3 treats a newer or equally old section as fresh and uses the whole document before a heading", async t => {
  const root = await makeRepo(t, { "src/worker.ts": "export class Worker {}\n" });
  await git(root, ["init", "--quiet"]);
  await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "doc.md"), "The worker dispatches jobs.\n\n# Details\nOther text.\n");
  await writeFile(path.join(root, "src/same.ts"), "export {};\n");
  await commitFixture(root, LATER_DATE);
  const { statuses } = await runIntent(t, root, ["src/worker.ts", "src/same.ts"].map(file =>
    anchoredClaim(structural("exists", file))));
  assert.deepEqual(statuses, statuses.map(() =>
    ({ ...status("holds"), lines: [1, 1], anchor: { line: 1 }, stale: false })));
});

test("Task 7.1 recognizes Setext headings and ignores heading-looking lines in fenced code and comments", async t => {
  const root = await makeRepo(t, {
    "doc.md": "Title\n=====\n\nWorker\n------\nThe worker dispatches jobs.\n\n```sh\n# comment\n```\n\n<!--\n# hidden\n-->\n## Unrelated\nOther text.\n",
    "src/worker.ts": "export class Worker {}\n",
  });
  await git(root, ["init", "--quiet"]);
  const docCommit = await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "src/worker.ts"), "export class Worker { run() {} }\n");
  await commitFixture(root, LATER_DATE);
  const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("exists", "src/worker.ts"))]);
  assert.deepEqual(result.staleEvidence?.section, {
    doc: "doc.md", start: 4, end: 14, commit: docCommit, time: seconds(DOCUMENT_DATE),
  });
});

test("Task 7.2–3 treats staged, unstaged, and new element files as changed now", async t => {
  const root = await makeRepo(t, {
    "doc.md": "The worker dispatches jobs.\nFurther details.\n",
    "src/staged.ts": "export class Worker {}\n",
    "src/unstaged.ts": "export {};\n",
  });
  await git(root, ["init", "--quiet"]);
  const docCommit = await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "src/staged.ts"), "export class Worker { dispatch() {} }\n");
  await git(root, ["add", "--", "src/staged.ts"]);
  await writeFile(path.join(root, "src/unstaged.ts"), "export const fresh = true;\n");
  await writeFile(path.join(root, "src/new.ts"), "export {};\n");
  const paths = ["src/staged.ts", "src/unstaged.ts", "src/new.ts"];
  const before = Math.floor(Date.now() / 1000);
  const { statuses } = await runIntent(t, root, [
    anchoredClaim(structural("exists", paths[0] + "#Worker")),
    ...paths.slice(1).map(file => anchoredClaim(structural("exists", file))),
  ]);
  const after = Math.floor(Date.now() / 1000);
  for (const [index, result] of statuses.entries()) {
    assert.equal(result.value, "holds");
    assert.equal(result.stale, true);
    assert.deepEqual(result.staleEvidence.section, {
      doc: "doc.md", start: 1, end: 2, commit: docCommit, time: seconds(DOCUMENT_DATE),
    });
    const { path: file, commit, time } = result.staleEvidence.element;
    assert.equal(file, paths[index]);
    assert.equal(commit, null);
    assert.ok(time >= before && time <= after);
  }
});

test("Task 7.1–3 treats an uncommitted section line as changed now", async t => {
  const root = await makeRepo(t, { "doc.md": "# Worker\nThe worker dispatches jobs.\n", "worker.ts": "export {};\n" });
  await git(root, ["init", "--quiet"]);
  await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "worker.ts"), "export const changed = true;\n");
  await commitFixture(root, LATER_DATE);
  await writeFile(path.join(root, "doc.md"), "# Worker\nThe worker dispatches jobs.\nUpdated description.\n");
  await git(root, ["add", "--", "doc.md"]);
  const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("exists", "worker.ts"))]);
  assert.deepEqual(result, { ...status("holds"), lines: [2, 2], anchor: { line: 2 }, stale: false });
});

test("Task 7.3 omits staleness for an untracked document", async t => {
  const root = await makeRepo(t, { "worker.ts": "export {};\n" });
  await git(root, ["init", "--quiet"]);
  await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "doc.md"), "The worker dispatches jobs.\n");
  const claim = anchoredClaim(structural("exists", "worker.ts"));
  const { statuses } = await runIntent(t, root, [claim, { ...claim, quote: "An absent quote." }]);
  assert.deepEqual(statuses, [
    { ...status("holds"), lines: [1, 1], anchor: { line: 1 }, staleReason: "document is untracked" },
    { ...status("holds"), anchor: null, unanchored: true, staleReason: "document is untracked" },
  ]);
});

test("Task 7.3 gives the non-Git reason for an existing document with an absent quote", async t => {
  const root = await makeRepo(t, { "doc.md": "# Worker\nDifferent text.\n", "worker.ts": "export {};\n" });
  const claim = anchoredClaim(structural("exists", "worker.ts"));
  const { statuses: [result] } = await runIntent(t, root, [claim]);
  assert.deepEqual(result, { ...status("holds"), anchor: null, unanchored: true, staleReason: "outside a Git work tree" });
});

test("Task 7.1–3 treats a staged new document as changed now before and after the first commit", async t => {
  const root = await makeRepo(t, {
    "doc.md": "# Worker\nThe worker dispatches jobs.\n",
    "worker.ts": "export {};\n",
  });
  await git(root, ["init", "--quiet"]);
  await git(root, ["add", "--", "doc.md"]);
  const claim = anchoredClaim(structural("exists", "worker.ts"));
  const expected = { ...status("holds"), lines: [2, 2], anchor: { line: 2 }, stale: false };
  const initial = await runIntent(t, root, [claim]);
  await git(root, ["rm", "--cached", "--quiet", "--", "doc.md"]);
  await rm(path.join(root, "doc.md"));
  await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "doc.md"), "# Worker\nThe worker dispatches jobs.\n");
  await git(root, ["add", "--", "doc.md"]);
  const afterFirstCommit = await runIntent(t, root, [claim]);
  assert.deepEqual([initial.statuses[0], afterFirstCommit.statuses[0]], [expected, expected]);
});

test("Task 7.4 adds only staleness to descriptive claims with element paths", async t => {
  const root = await makeRepo(t, {
    "doc.md": "# Worker\nThe worker dispatches jobs.\n",
    "src/worker.ts": "export {};\n",
  });
  await git(root, ["init", "--quiet"]);
  await commitFixture(root, DOCUMENT_DATE);
  await writeFile(path.join(root, "src/worker.ts"), "export const changed = true;\n");
  await commitFixture(root, LATER_DATE);
  const descriptive = { id: "claim", kind: "descriptive" };
  const claims = [descriptive, { ...descriptive, elements: ["missing.ts", "src"] },
    { ...descriptive, elements: ["missing.ts"] }];
  const { statuses } = await runIntent(t, root, claims.map(anchoredClaim));
  const base = { ...status("unchecked", { reason: "not structural" }), lines: [2, 2], anchor: { line: 2 } };
  assert.deepEqual(statuses[0], base);
  assert.equal(statuses[1].staleEvidence?.element.path, "src/worker.ts");
  const { staleEvidence, ...withFlag } = statuses[1];
  assert.deepEqual(withFlag, { ...base, stale: true });
  assert.deepEqual(statuses[2], { ...base, stale: false });
});

async function stalenessFixture(t, files, date = DOCUMENT_DATE) {
  const root = await makeRepo(t, { "doc.md": "# Worker\nThe worker dispatches jobs.\n", ...files });
  await git(root, ["init", "--quiet"]);
  const initial = await commitFixture(root, date);
  return { root, initial };
}

test("Task 8.1 checks a directory with over 200 elements in at most four operand Git calls", async t => {
  const files = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`bulk/file-${i}.txt`, "original\n"]));
  const { root } = await stalenessFixture(t, files);
  await writeFile(path.join(root, "bulk/file-200.txt"), "changed\n");
  const commit = await commitFixture(root, LATER_DATE);
  const probe = await makeRepo(t, { "count.cjs": `
    const cp = require("node:child_process");
    const fs = require("node:fs");
    const { promisify } = require("node:util");
    const original = cp.execFile;
    const scoped = /^(?:\\.\\/)?bulk(?:\\/|$)/;
    function record(file, args) {
      if (file === "git" && (args.some(arg => scoped.test(arg)) ||
          args.includes("check-ignore") || args.includes("merge-base"))) {
        fs.appendFileSync(process.env.TASK8_CALLS, JSON.stringify(args) + "\\n");
      }
    }
    cp.execFile = function(file, args, ...rest) {
      record(file, args);
      return original.call(this, file, args, ...rest);
    };
    cp.execFile[promisify.custom] = function(file, args, ...rest) {
      record(file, args);
      return original[promisify.custom].call(this, file, args, ...rest);
    };
  ` });
  const callsFile = path.join(probe, "calls");
  const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("exists", "bulk/"))], {
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(path.join(probe, "count.cjs"))}`, TASK8_CALLS: callsFile },
  });
  assert.deepEqual(result.staleEvidence?.element, { path: "bulk/file-200.txt", commit, time: seconds(LATER_DATE) });
  const calls = (await readFile(callsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  t.diagnostic(`counted ${calls.length} operand Git calls`);
  assert.ok(calls.length <= 4, `expected at most 4 operand Git calls, saw ${calls.length}`);
  assert.equal(calls.filter(args => args.includes("log")).length, 1);
  assert.equal(calls.filter(args => args.includes("status")).length, 1);
});

for (const [label, date] of [["equal", DOCUMENT_DATE], ["inverted", "2024-01-01T12:00:00Z"]]) {
  test(`Task 8.2 uses ancestry with ${label} committer times`, async t => {
    const { root, initial } = await stalenessFixture(t, { "worker.ts": "export {};\n" });
    await writeFile(path.join(root, "worker.ts"), "export const changed = true;\n");
    const commit = await commitFixture(root, date);
    const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("exists", "worker.ts"))]);
    assert.equal(result.stale, true);
    assert.equal(result.staleEvidence.section.commit, initial);
    assert.deepEqual(result.staleEvidence.element, { path: "worker.ts", commit, time: seconds(date) });
  });
}

test("Task 8.2 recognizes a section refresh committed after the element with an older clock", async t => {
  const { root } = await stalenessFixture(t, { "worker.ts": "export {};\n" });
  await writeFile(path.join(root, "worker.ts"), "export const changed = true;\n");
  await commitFixture(root, LATER_DATE);
  await writeFile(path.join(root, "doc.md"), "# Worker\nThe worker dispatches jobs.\nThe description is current.\n");
  await commitFixture(root, "2024-01-01T12:00:00Z");
  const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("exists", "worker.ts"))]);
  assert.equal(result.stale, false);
});

test("Task 8.3 records deleted and renamed paths in the same commit", async t => {
  const { root } = await stalenessFixture(t, {
    "src/deleted.txt": "this text is unique to the deleted file\n",
    "src/old name.txt": "this text is unique to the renamed file\n",
  });
  await git(root, ["rm", "--quiet", "--", "src/deleted.txt"]);
  await git(root, ["mv", "--", "src/old name.txt", "moved.txt"]);
  const commit = await commitFixture(root, LATER_DATE);
  const claims = [
    structural("exists", "src/deleted.txt"),
    structural("exists", "src/old name.txt"),
    { id: "descriptive", kind: "descriptive", elements: ["src/old name.txt"] },
  ];
  const { statuses } = await runIntent(t, root, claims.map(anchoredClaim));
  assert.deepEqual(statuses.map(({ value, stale }) => [value, stale]),
    [["not built", true], ["not built", true], ["unchecked", true]]);
  assert.deepEqual(statuses.map(result => result.staleEvidence.element), [
    { path: "src/deleted.txt", commit, time: seconds(LATER_DATE), change: "deleted" },
    ...Array(2).fill({ path: "src/old name.txt", commit, time: seconds(LATER_DATE), change: "renamed" }),
  ]);
});

test("Task 8.3 preserves a deleted literal name containing # and scopes directory claims to directories", async t => {
  const { root } = await stalenessFixture(t, {
    "worker.ts": "export function service() {}\n",
    "worker.ts#service": "literal name\n",
  });
  await git(root, ["rm", "--quiet", "--", "worker.ts#service"]);
  await writeFile(path.join(root, "worker.ts"), "export function service() { return 42; }\n");
  const commit = await commitFixture(root, LATER_DATE);
  const [literal, directory] = (await runIntent(t, root, ["worker.ts#service", "worker.ts/"].map(file =>
    anchoredClaim(structural("exists", file))))).statuses;
  assert.deepEqual(literal.staleEvidence?.element, {
    path: "worker.ts#service", commit, time: seconds(LATER_DATE), change: "deleted",
  });
  assert.equal(directory.value, "not built");
  assert.equal(directory.stale, false);
});

test("Task 8.3 finds deletions when a file and directory take each other's names", async t => {
  const { root } = await stalenessFixture(t, {
    "adapter[old]": "file content\n", "module/index.txt": "directory content\n",
  });
  await rm(path.join(root, "adapter[old]"));
  await rm(path.join(root, "module"), { recursive: true });
  await mkdir(path.join(root, "adapter[old]"));
  await writeFile(path.join(root, "adapter[old]/keep.txt"), "replacement content\n");
  await writeFile(path.join(root, "adapter[old]/remove.txt"), "more content\n");
  await writeFile(path.join(root, "module"), "new file content\n");
  const commit = await commitFixture(root, LATER_DATE);
  // This descendant deletion should not hide the earlier removal of adapter[old] itself.
  await rm(path.join(root, "adapter[old]/remove.txt"));
  await commitFixture(root, "2024-01-04T12:00:00Z");
  const { statuses } = await runIntent(t, root, ["adapter[old]", "module/"].map(file =>
    anchoredClaim(structural("exists", file))));
  assert.deepEqual(statuses.map(({ staleEvidence }) => staleEvidence?.element), [
    { path: "adapter[old]", commit, time: seconds(LATER_DATE), change: "deleted" },
    { path: "module/index.txt", commit, time: seconds(LATER_DATE), change: "deleted" },
  ]);
});

test("Task 8.4 omits ignored element paths and still flags untracked work", async t => {
  const { root } = await stalenessFixture(t, { ".gitignore": "build/\n" });
  await mkdir(path.join(root, "build"));
  await writeFile(path.join(root, "build/out.js"), "export {};\n");
  await writeFile(path.join(root, "new.js"), "export {};\n");
  const { statuses } = await runIntent(t, root, [
    { id: "ignored", kind: "descriptive", elements: ["build/out.js"] },
    structural("exists", "build/"),
    structural("exists", "new.js"),
  ].map(anchoredClaim));
  assert.deepEqual(statuses.map(({ stale, staleReason }) => [stale, staleReason]),
    [[undefined, "element ignored"], [undefined, "element ignored"], [true, undefined]]);
  assert.equal(statuses[2].staleEvidence.element.commit, null);
});

test("Task 8.5 omits staleness at a shallow history boundary", async t => {
  const { root } = await stalenessFixture(t, { "worker.ts": "export {};\n" });
  await writeFile(path.join(root, "worker.ts"), "export const changed = true;\n");
  const shallow = await commitFixture(root, LATER_DATE);
  await writeFile(path.join(root, ".git/shallow"), shallow + "\n");
  const { statuses: [result] } = await runIntent(t, root, [anchoredClaim(structural("exists", "worker.ts"))]);
  assert.equal(result.stale, undefined);
  assert.equal(result.staleReason, "shallow clone");
});

test("Task 8.6 uses the whole headingless document when it starts with YAML front matter", async t => {
  const document = "---\ntitle: worker\n---\nThe worker dispatches jobs.\n";
  const { root } = await stalenessFixture(t, { "doc.md": document, "worker.ts": "export {};\n" });
  await writeFile(path.join(root, "worker.ts"), "export const changed = true;\n");
  await commitFixture(root, LATER_DATE);
  const first = await runIntent(t, root, [anchoredClaim(structural("exists", "worker.ts"))]);
  assert.equal(first.statuses[0].staleEvidence?.section.start, 1);
  await writeFile(path.join(root, "doc.md"), document.replace("title: worker", "title: dispatch"));
  await commitFixture(root, "2024-01-04T12:00:00Z");
  const second = await runIntent(t, root, [anchoredClaim(structural("exists", "worker.ts"))]);
  assert.equal(second.statuses[0].stale, false);
});

test("Task 8.6 explains symlinks and submodules at the operand or on its path", async t => {
  const { root, initial } = await stalenessFixture(t, {
    "src/worker.ts": "export {};\n", "worker.ts": "export {};\n",
  });
  await symlink("src", path.join(root, "linked"));
  await mkdir(path.join(root, "vendor"));
  await writeFile(path.join(root, "vendor/lib.ts"), "export {};\n");
  await git(root, ["update-index", "--add", "--cacheinfo", "160000", initial, "vendor"]);
  const claims = ["linked/", "linked/worker.ts", "vendor/", "vendor/lib.ts", "worker.ts"];
  const { statuses } = await runIntent(t, root, claims.map(file => anchoredClaim(structural("exists", file))));
  assert.deepEqual(statuses.map(({ stale, staleReason }) => [stale, staleReason]), [
    [undefined, "element symlink"], [undefined, "element symlink"],
    [undefined, "element submodule"], [undefined, "element submodule"], [false, undefined],
  ]);
});

test("Task 8.6 contains inventory errors within one claim", async t => {
  const { root } = await stalenessFixture(t, { "worker.ts": "export {};\n" });
  const analyzer = require("../src/analyze.cjs");
  const original = analyzer.repositoryFiles;
  t.mock.method(analyzer, "repositoryFiles", async () => {
    analyzer.repositoryFiles = original;
    throw new Error("inventory failed");
  });
  const claim = anchoredClaim(structural("exists", "worker.ts"));
  const graph = { nodes: [{ id: "file:worker.ts", kind: "file" }], edges: [] };
  const statuses = await checkAnchoredClaims(await realpath(root), graph, [claim, claim]);
  assert.deepEqual(statuses.map(({ value, stale, staleReason }) => [value, stale, staleReason]),
    [["holds", undefined, "element inventory unavailable"], ["holds", false, undefined]]);
});

test("Task 8.6 contains element errors within one claim", async t => {
  const { root } = await stalenessFixture(t, { "bad.ts": "export {};\n", "worker.ts": "export {};\n" });
  const canonicalRoot = await realpath(root);
  const fs = require("node:fs/promises");
  const lstat = fs.lstat;
  t.mock.method(fs, "lstat", async target => {
    if (target === path.join(canonicalRoot, "bad.ts")) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return lstat(target);
  });
  const files = ["bad.ts", "worker.ts"];
  const claims = files.map(file => anchoredClaim(structural("exists", file)));
  const graph = { nodes: files.map(file => ({ id: "file:" + file, kind: "file" })), edges: [] };
  const statuses = await checkAnchoredClaims(canonicalRoot, graph, claims, { repositoryFiles: files });
  assert.deepEqual(statuses.map(({ value, stale, staleReason }) => [value, stale, staleReason]),
    [["holds", undefined, "element revision unavailable"], ["holds", false, undefined]]);
});

for (const [name, suffix, code] of [
  ["JSDoc import tag", "js", specifier => `/** @import {X} from '${specifier}' */\nlet x;`],
  ["relative module augmentation", "ts", specifier => `export {};\ndeclare module '${specifier}' { interface X {} }`],
  ["relative triple-slash types directive", "ts", specifier => `/// <reference types="${specifier}" />\nexport {};`],
]) {
  test(`Task 7.5 ${name} contributes resolved edges and unresolved sites`, async t => {
    const resolved = `src/a/resolved.${suffix}`;
    const unresolved = `src/a/unresolved.${suffix}`;
    const target = "src/b.d.ts";
    const graph = await graphFrom(t, {
      [resolved]: code("../b"), [unresolved]: code("../missing"), [target]: "export interface X {}",
    });
    const line = name === "relative module augmentation" ? 2 : 1;
    assert.deepEqual([resolved, unresolved].map(file => checkClaim(graph, structural("not_depends_on", file, target))), [
      status("contradicted", { evidence: [`${resolved}:${line} -> ${target}`] }),
      status("unchecked", { reason: "incomplete evidence", evidence: [`${unresolved}:${line}: unresolved '../missing'`] }),
    ]);
  });
}

test("intent CLI marks absent quotes and missing docs unanchored without replacing the verdict reason", async t => {
  const root = await makeRepo(t, { "doc.md": "This is a different sentence." });
  const claim = { id: "claim", kind: "descriptive", lines: [1, 1], quote: "The requested sentence." };
  const { statuses } = await runIntent(t, root, [{ ...claim, doc: "doc.md" }, { ...claim, doc: "missing.md" }]);
  const expected = { ...status("unchecked", { reason: "not structural" }), anchor: null, unanchored: true };
  assert.deepEqual(statuses, [expected, expected]);
});

test("intent CLI cannot anchor a quote to a path or symlink outside the repository", async t => {
  const root = await makeRepo(t, { "a.ts": "" });
  const outside = await makeRepo(t, { "doc.md": "A sentence outside the repo." });
  const outsideDoc = path.join(outside, "doc.md");
  await symlink(outside, path.join(root, "linked"));
  const claim = { ...structural("exists", "a.ts"), quote: "A sentence outside the repo." };
  const claims = [outsideDoc, path.relative(root, outsideDoc), "linked/doc.md"].map(doc => ({ ...claim, doc }));
  const { statuses } = await runIntent(t, root, claims);
  assert.deepEqual(statuses, claims.map(() => ({ ...status("holds"), anchor: null, unanchored: true })));
});

test("a part predicate reports location-only evidence when it holds", async t => {
  const graph = await graphFrom(t, { "a.ts": "", "b.ts": "" });
  const holds = structural("exists", "a.ts");
  assert.deepEqual(checkClaim(graph, { ...holds, scope: "part" }),
    status("holds", { reason: "location only; behaviour unchecked" }));
  assert.deepEqual(checkClaim(graph, { ...holds, scope: "full" }), status("holds"));
  assert.deepEqual(checkClaim(graph, holds), status("holds"));
  assert.deepEqual(checkClaim(graph, { ...structural("defines", "a.ts", "missing"), scope: "part" }), status("contradicted"));
  assert.deepEqual(checkClaim(graph, { ...structural("exists", "missing.ts"), scope: "part" }),
    status("not built", { evidence: ["missing.ts"] }));
  assert.deepEqual(checkClaim(graph, { id: "claim", kind: "descriptive", scope: "part" }),
    status("unchecked", { reason: "not structural" }));
});

test("moved classes produce hints for definitions and symbol operands, and absent classes produce none", async t => {
  const graph = await graphFrom(t, {
    "old.py": "class Unrelated: pass\n",
    "new.py": "\nclass Moved: pass\n\nclass Moved: pass\n",
  });
  assert.deepEqual(checkClaim(graph, structural("defines", "old.py", "Absent")), status("contradicted"));
  const hints = ["possibly moved to new.py:2"];
  assert.deepEqual(checkClaim(graph, structural("defines", "old.py", "Moved")), { ...status("contradicted"), hints });
  assert.deepEqual(checkClaim(graph, structural("exists", "missing.py#Moved")),
    { ...status("not built", { evidence: ["missing.py#Moved"] }), hints });
});

test("moved directory hints are sorted, capped, and also find ancestors of mapped files", async t => {
  const graph = await graphFrom(t, {
    "a/lib/deeper/module.ts": "",
    "b/lib/module.ts": "",
    "c/lib/module.ts": "",
    "z/lib/module.ts": "",
    "lib-extra/module.ts": "",
  });
  assert.deepEqual(checkClaim(graph, structural("exists", "old/lib/")), {
    ...status("not built", { evidence: ["old/lib/"] }),
    hints: ["possibly moved to a/lib/", "possibly moved to b/lib/", "possibly moved to c/lib/"],
  });
});

test("moved hints drop test locations when a production location exists", async t => {
  const graph = await graphFrom(t, {
    "infra/repo_utils/a.py": "def a():\n    return 1\n", "tests/infra/repo_utils/test_a.py": "def test_a():\n    pass\n",
    "only_tests/tests/helpers/h.py": "def h():\n    pass\n"
  });
  assert.deepEqual(checkClaim(graph, structural("exists", "repo_utils/")).hints, ["possibly moved to infra/repo_utils/"]);
  assert.deepEqual(checkClaim(graph, structural("exists", "helpers/")).hints, ["possibly moved to only_tests/tests/helpers/"]);
});

test("moved symbol hints prefer qualified names and fall back to the last segment elsewhere", async t => {
  const graph = await graphFrom(t, {
    "a.ts": "class Current { dispatch() {} }",
    "b.ts": "\nclass Replacement { dispatch() {} }",
    "c.ts": "\n\nclass Other { dispatch() {} }",
  });
  assert.deepEqual(checkClaim(graph, structural("defines", "a.ts", "Replacement.dispatch")), {
    ...status("contradicted"), hints: ["possibly moved to b.ts:2"],
  });
  assert.deepEqual(checkClaim(graph, structural("exists", "a.ts#Old.dispatch")), {
    ...status("not built", { evidence: ["a.ts#Old.dispatch"] }),
    hints: ["possibly moved to b.ts:2", "possibly moved to c.ts:3"],
  });
});

test("a missing directory whose name exists as a sibling file is hinted first (Outline app/types.ts)", async t => {
  const graph = await graphFrom(t, {
    "app/types.ts": "export type A = 1;", "app/main.ts": "", "shared/types/index.ts": "", "shared/editor/types/x.ts": ""
  });
  assert.deepEqual(checkClaim(graph, structural("exists", "app/types/")).hints, [
    "exists as a file: app/types.ts", "possibly moved to shared/editor/types/", "possibly moved to shared/types/"]);
});

test("review 2026-11-22: an unresolved substitution-free template import is a coverage gap, not silence", async t => {
  const graph = await graphFrom(t, {
    "a.mjs": "export const load = () => import(`file:///nowhere/b.mjs`);\n",
    "b.mjs": "export const b = 1;\n",
  });
  assert.equal(checkClaim(graph, structural("not_depends_on", "a.mjs", "b.mjs")).value, "unchecked");
});

test("review 2026-11-22: sibling-file hints prefer production locations", async t => {
  const graph = await graphFrom(t, { "tests/types.ts": "", "src/types/index.ts": "" });
  assert.deepEqual(checkClaim(graph, structural("exists", "tests/types/")).hints[0], "possibly moved to src/types/");
});
