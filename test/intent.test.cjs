"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtemp, mkdir, rm, symlink, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { expand, checkClaim, checkAll } = require("../src/intent.cjs");
const { snapshot } = require("../src/snapshot.cjs");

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
  const evidence = ["packages/app/main.ts:1 -> component:packages/ui"];
  assert.deepEqual(checkClaim(graph, structural("depends_on", "packages/app/", "packages/ui/src/")),
    status("holds", { evidence }));
  assert.deepEqual(checkClaim(graph, structural("not_depends_on", "packages/app/", "packages/ui/src/view.ts#render")),
    status("contradicted", { evidence }));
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

async function runIntent(t, root, claims) {
  const directory = await makeRepo(t, { "claims.json": JSON.stringify({ claims }) });
  const args = [path.join(__dirname, "../bin/assessment.cjs"), "intent", root, "--claims", path.join(directory, "claims.json")];
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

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
    status("not built", { evidence: ["ignored/"] }),
    status("not built", { evidence: ["deleted.txt"] }),
    status("not built", { evidence: ["backend/Dockerfile"] }),
    status("not built", { evidence: ["backend/", "docs/"] }),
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
  assert.deepEqual(statuses, [{ ...status("holds"), lines: [3, 3], anchor: { line: 3 } }]);
  assert.deepEqual(summary, { holds: 1 });
});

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
