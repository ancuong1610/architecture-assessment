"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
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

function family(checked) {
  return status("declares_dependency", "unchecked", checked.map(file => "checked: " + file),
    "exact name not declared; similar packages are");
}

function absence(claimId, value, files) {
  return status(claimId, value, files.map(file => "checked: " + file), "not found in checked files");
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

test("v2.2 checks A3SE-style npm workspace manifests and reports the declaring member line", async t => {
  const root = await fixture(t, {
    "package.json": '{"workspaces":["frontend/apps/*","frontend/packages/*"]}',
    "frontend/apps/customer/package.json": '{\n  "dependencies": {\n    "react": "19"\n  },\n  "devDependencies": {"vite": "6"}\n}',
    "frontend/packages/ui/package.json": '{"dependencies":{"typescript":"5"}}',
    "frontend/apps/customer/nested/package.json": '{"dependencies":{"deep-dependency":"1"}}',
    "tools/package.json": '{"dependencies":{"tool-dependency":"1"}}',
  });
  for (const [name, location] of [["react", "frontend/apps/customer/package.json:3"],
    ["vite", "frontend/apps/customer/package.json:5"], ["typescript", "frontend/packages/ui/package.json:1"]]) {
    assert.deepEqual(await check(root, "declares_dependency", ["package.json", name]),
      status("declares_dependency", "holds", [location]));
  }
  for (const name of ["deep-dependency", "tool-dependency"]) {
    assert.equal((await check(root, "declares_dependency", ["package.json", name])).value, "contradicted");
  }
  assert.equal((await check(root, "declares_dependency", ["tools/package.json", "react"])).value, "contradicted");
});

test("v2.2 includes object and pnpm workspaces from the inventory and retains member gaps", async t => {
  const root = await fixture(t, {
    ".gitignore": "ignored/\n",
    "package.json": '{"workspaces":{"packages":["./plugins/**/widget/","ignored/*"]}}',
    "pnpm-workspace.yaml": "packages:\n  - 'apps/*' # apps\n  - \"packages/**\"\n",
    "plugins/widget/package.json": '{"dependencies":{"direct":"1"}}',
    "plugins/nested/widget/package.json": '{"dependencies":{"nested":"1"}}',
    "apps/mobile/package.json": '{"dependencies":{"mobile":"1"}}',
    "packages/deep/leaf/package.json": '{"dependencies":{"leaf":"1"}}',
    "packages/broken/package.json": "{",
    "ignored/one/package.json": '{"dependencies":{"hidden":"1"}}',
    "node_modules/ignored/package.json": '{"dependencies":{"hidden":"1"}}',
  });
  for (const [name, file] of [["direct", "plugins/widget"], ["nested", "plugins/nested/widget"],
    ["mobile", "apps/mobile"], ["leaf", "packages/deep/leaf"]]) {
    assert.deepEqual(await check(root, "declares_dependency", ["package.json", name]),
      status("declares_dependency", "holds", [file + "/package.json:1"]));
  }
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "hidden"]),
    status("declares_dependency", "unchecked", ["packages/broken/package.json: parse error"], "incomplete evidence"));
});

test("v2.2 accepts pnpm flow lists and leaves unreadable members as gaps", async t => {
  const root = await fixture(t, {
    "package.json": "{}",
    "pnpm-workspace.yaml": "packages: [\n  'apps/*', # include apps\n  '!apps/demo',\n]\n",
    "apps/mobile/package.json": '{"dependencies":{"mobile":"1"}}',
    "apps/demo/package.json": '{"dependencies":{"demo":"1"}}',
  });
  await fs.mkdir(path.join(root, "apps/link"));
  await fs.symlink("../mobile/package.json", path.join(root, "apps/link/package.json"));
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "mobile"]),
    status("declares_dependency", "holds", ["apps/mobile/package.json:1"]));
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "demo"]),
    status("declares_dependency", "unchecked", ["apps/link/package.json: symlink"], "incomplete evidence"));
});

test("v2.2d workspace wildcards skip dot segments", async t => {
  for (const [pattern, archive] of [["apps/*", "apps/.archive"], ["apps/**", "apps/active/.archive"]]) {
    await t.test(pattern, async t => {
      const root = await fixture(t, {
        "package.json": JSON.stringify({ workspaces: [pattern] }),
        [archive + "/package.json"]: '{"dependencies":{"wanted":"1"}}',
      });
      assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
        absence("declares_dependency", "contradicted", ["package.json"]));
    });
  }
});

test("v2.2d workspace symlink entries leave gaps", async t => {
  const root = await fixture(t, {
    "package.json": '{"workspaces":["apps/*"]}',
    "outside/real/package.json": '{"dependencies":{"wanted":"1"}}',
  });
  await fs.mkdir(path.join(root, "apps"));
  await fs.symlink("../outside/real", path.join(root, "apps/link"));
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    status("declares_dependency", "unchecked", ["apps/link: symlink"], "incomplete evidence"));
});

test("v2.2d accepts a pnpm flow mapping", async t => {
  const root = await fixture(t, {
    "package.json": "{}",
    "pnpm-workspace.yaml": "{packages: ['apps/*']}",
    "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
  });
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    status("declares_dependency", "holds", ["apps/main/package.json:1"]));
  await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), '{"packages":["apps/*"]}');
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    status("declares_dependency", "holds", ["apps/main/package.json:1"]));
});

test("v2.2g accepts real-world pnpm files with other top-level keys", async t => {
  const combined = [
    '"packages": [apps/*]',
    "'catalog':",
    "  catalog-only: ^18",
    '"catalogs":',
    "  legacy:",
    "    react: ^17",
    "'onlyBuiltDependencies': [esbuild]",
    '"overrides": {react: ^18}',
    "'patchedDependencies':",
    "  react@18.3.1: patches/react.patch",
    "",
  ].join("\n");
  const yamls = [
    "packages:\n  - \"apps/*\"\ncatalog:\n  react: ^18.3.1\nonlyBuiltDependencies:\n  - esbuild\n",
    "# workspace\ncatalogs:\n  legacy:\n    react: ^17\npackages: ['apps/*']\n",
    "packages: ['apps/*']\ncatalog: {}\n",
    "'packages': ['apps/*']\ncatalog:\n  '@types/node': ^20\n",
    `"packages": ['apps/*']\ncatalog:\n  note: [a 'quoted', {"react":"^18"}]\n`,
    combined,
    "\uFEFF" + combined.replaceAll("\n", "\r\n"),
  ];
  for (const yaml of yamls) {
    const root = await fixture(t, {
      "package.json": "{}",
      "pnpm-workspace.yaml": yaml,
      "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
    });
    assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
      status("declares_dependency", "holds", ["apps/main/package.json:1"]), yaml);
    assert.deepEqual(await check(root, "declares_dependency", ["package.json", "catalog-only"]),
      absence("declares_dependency", "contradicted", ["package.json", "apps/main/package.json"]), yaml);
  }
});

test("v2.2g rejects malformed pnpm workspaces before checking members", async t => {
  const invalid = {
    "duplicate packages": "packages:\n  - apps/*\npackages:\n  - gone/*\n",
    "duplicate flow packages": "{packages: ['apps/*'], packages: ['gone/*']}",
    "unresolved alias": "packages: [*members]\n",
    "tag warning": "catalog: !unknown value\npackages: [apps/*]\n",
    "second document": "packages: ['apps/*']\n---\npackages: ['gone/*']\n",
    "document marker in flow list": "packages: [\n---\n, apps/*]\n",
    "raw control character": "packages: [apps/*, foo\u0007bar]\n",
    "duplicate packages after another key": "packages:\n  - apps/*\ncatalog:\n  react: ^18\npackages:\n  - gone/*\n",
    "empty stream": "# no document\n",
    "sequence at the root": "- apps/*\n",
    "scalar packages": "packages: apps/*\n",
    "mapping packages": "packages: {app: apps/*}\n",
    "empty packages": "packages: []\n",
    "non-string item": "packages: [true]\n",
    "empty mapping value": "packages:\n",
    "unindented flow value": "packages:\n[apps/*]\n",
  };
  for (const [name, yaml] of Object.entries(invalid)) {
    await t.test(name, async t => {
      const root = await fixture(t, {
        "package.json": '{"dependencies":{"root-only":"1"}}',
        "pnpm-workspace.yaml": yaml,
        "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
      });
      assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
        status("declares_dependency", "unchecked", ["pnpm-workspace.yaml: parse error"], "incomplete evidence"));
      assert.deepEqual(await check(root, "declares_dependency", ["package.json", "root-only"]),
        status("declares_dependency", "holds", ["package.json:1"]));
    });
  }
});

test("v2.2g rejects invalid YAML and duplicate decoded keys", async t => {
  const invalid = {
    "multiline catalog scalar from review": String.raw`catalog: 'description
packages: ["apps/\
  *"] # end'`,
    "quoted body scalar hidden by plain apostrophe": String.raw`catalog:
  note: [a', 'description]
packages: ["apps/\
  *"] # end']`,
    "quoted body scalar hidden by apostrophe after plain whitespace": String.raw`catalog:
  note: [a ', 'description]
packages: ["apps/\
  *"] # end']`,
    "escaped duplicate key from review": String.raw`packages: ['apps/*']
"pack\x61ges": ['gone/*']`,
    "literal quoted duplicate key": `"packages": ['apps/*']\n'packages': ['gone/*']`,
    "duplicate nested key": "catalog: { react: 17, react: 18 }\npackages: ['apps/*']",
    "duplicate alias key": "key: &key packages\n*key : [apps/*]\npackages: [gone/*]",
    "inline sequence indicator": "catalog: - value\npackages: ['apps/*']",
    "inline explicit key indicator": "catalog: ? value\npackages: ['apps/*']",
    "inline explicit value indicator": "catalog: : value\npackages: ['apps/*']",
    "multiline body scalar": `catalog:\n  react: "open\\\n  close"\npackages: ['apps/*']`,
  };
  const root = await fixture(t, {
    "package.json": "{}",
    "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
    "gone/main/package.json": '{"dependencies":{"other":"1"}}',
  });
  const expected = status("declares_dependency", "unchecked", ["pnpm-workspace.yaml: parse error"], "incomplete evidence");
  for (const [name, yaml] of Object.entries(invalid)) {
    await t.test(name, async () => {
      await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), yaml);
      assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]), expected);
      if (name === "escaped duplicate key from review") {
        assert.deepEqual(await check(root, "declares_dependency", ["package.json", "other"]), expected);
      }
    });
  }
});

test("v2.2g handles the v2.2f review reproductions", async t => {
  const root = await fixture(t, {
    "package.json": "{}",
    "pnpm-workspace.yaml": "",
    "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
  });
  const gap = status("declares_dependency", "unchecked", ["pnpm-workspace.yaml: parse error"], "incomplete evidence");
  const packages = "packages: [apps/*]";
  const invalid = {
    "dedented compact flow scalar": 'catalog:\n  {[a"]:"open}\npackages: [apps/*] # end"}',
    "invalid plain scalar start": "catalog: @bad\n" + packages,
    "tab indentation": "catalog:\n\treact: ^18\n" + packages,
    "invalid quoted escape": 'catalog:\n  react: "\\q"\n' + packages,
    "raw control character in an ignored value": "catalog:\n  react: ^18\u0007\n" + packages,
    "two leading BOMs": "\uFEFF\uFEFF{packages: [apps/*]}",
  };
  for (const [name, yaml] of Object.entries(invalid)) {
    await t.test(name, async () => {
      await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), yaml);
      for (const dependency of ["wanted", "missing"]) {
        assert.deepEqual(await check(root, "declares_dependency", ["package.json", dependency]), gap);
      }
    });
  }
  const valid = {
    "indented compact flow scalar": 'catalog:\n  {[a"]:"open}\n    #"}\n' + packages,
    "verbatim tag on a literal scalar": "catalog:\n  note: !<tag:yaml.org,2002:str> |\n    text\n" + packages,
    "verbatim tag on a folded scalar": "catalog:\n  note: !<tag:yaml.org,2002:str> >-\n    text\n" + packages,
    "nonbreaking space in a plain scalar": "example: \u00A0[]\n" + packages,
    "pipe in a plain continuation": "catalog:\n  note: hello\n    |\n" + packages,
    "brackets in a plain continuation": "catalog:\n  note: hello\n    [} {]\n" + packages,
  };
  for (const [name, yaml] of Object.entries(valid)) {
    await t.test(name, async () => {
      await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), yaml);
      assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
        status("declares_dependency", "holds", ["apps/main/package.json:1"]));
      assert.deepEqual(await check(root, "declares_dependency", ["package.json", "missing"]),
        absence("declares_dependency", "contradicted", ["package.json", "apps/main/package.json"]));
    });
  }
  for (const directory of ["apps #", "apps ignored: scalar #"]) {
    await t.test("dedented multiline pattern with member in " + directory, async t => {
      const root = await fixture(t, {
        "package.json": "{}",
        "pnpm-workspace.yaml": 'packages: ["apps\nignored: scalar\n#"]',
        [directory + "/package.json"]: '{"dependencies":{"wanted":"1"}}',
      });
      for (const dependency of ["wanted", "missing"]) {
        assert.deepEqual(await check(root, "declares_dependency", ["package.json", dependency]), gap);
      }
    });
  }
});

test("v2.2g permits a mapping without packages and a marked document with resolved aliases", async t => {
  const root = await fixture(t, {
    "package.json": "{}",
    "pnpm-workspace.yaml": "catalog:\n- react\n",
    "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
  });
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    absence("declares_dependency", "contradicted", ["package.json"]));

  await fs.writeFile(path.join(root, "pnpm-workspace.yaml"),
    "---\npattern: &app !!str apps/*\nexample: &members [*app]\npackages: *members\n...\n");
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    status("declares_dependency", "holds", ["apps/main/package.json:1"]));
});

test("v2.2g caps alias count and expansion even under ignored keys", async t => {
  const root = await fixture(t, {
    "package.json": "{}",
    "pnpm-workspace.yaml": "",
    "apps/main/package.json": '{"dependencies":{"wanted":"1"}}',
  });
  const separateAliases = count => Array.from({ length: count }, (_, index) =>
    "  - [&a" + index + " value, *a" + index + "]\n").join("");
  const expansion = [
    "  - &a [value, value]",
    "  - &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
    "  - &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
    "  - [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
  ].join("\n");
  const file = path.join(root, "pnpm-workspace.yaml");
  const workspace = "packages: [apps/*]\nexample:\n";
  await fs.writeFile(file, workspace + separateAliases(100));
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    status("declares_dependency", "holds", ["apps/main/package.json:1"]));
  for (const example of [separateAliases(101), expansion]) {
    await fs.writeFile(file, workspace + example);
    assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
      status("declares_dependency", "unchecked", ["pnpm-workspace.yaml: parse error"], "incomplete evidence"));
  }
});

test("v2.2d preserves YAML string values in workspace patterns", async t => {
  const root = await fixture(t, {
    "package.json": "{}",
    "pnpm-workspace.yaml": "packages:\n  - apps/foo' # comment with ' quote\n",
    "apps/foo'/package.json": '{"dependencies":{"wanted":"1"}}',
    "apps/ space/package.json": '{"dependencies":{"space":"1"}}',
  });
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "wanted"]),
    status("declares_dependency", "holds", ["apps/foo'/package.json:1"]));
  await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), 'packages: ["apps/\n  *"]');
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "space"]),
    status("declares_dependency", "holds", ["apps/ space/package.json:1"]));
});

test("v2.2d exact and competing symlink paths participate in shorthand resolution", async t => {
  await t.test("exact directory", async t => {
    const root = await fixture(t, { "src/pkg/__init__.py": "", "src/pkg/sub/check.py": "needle" });
    await fs.mkdir(path.join(root, "pkg/sub"), { recursive: true });
    await fs.symlink("../../src/pkg/sub/check.py", path.join(root, "pkg/sub/only.txt"));
    assert.deepEqual(await check(root, "contains", ["pkg/sub/", "needle"]),
      status("contains", "unchecked", ["pkg/sub/only.txt: symlink"], "incomplete evidence"));
  });
  await t.test("shorthand for a symlinked directory", async t => {
    const root = await fixture(t, { "src/pkg/__init__.py": "", "real/check.py": "needle" });
    await fs.symlink("../../real", path.join(root, "src/pkg/sub"));
    assert.deepEqual(await check(root, "contains", ["pkg/sub/", "needle"]), {
      ...status("contains", "unchecked", ["src/pkg/sub: symlink"],
        "resolved package path pkg -> src/pkg; incomplete evidence"),
      resolvedArgs: ["src/pkg/sub/", "needle"],
    });
  });
  await t.test("competing basename", async t => {
    const root = await fixture(t, { "lib/check.txt": "needle" });
    await fs.mkdir(path.join(root, "legacy"));
    await fs.symlink("../lib/check.txt", path.join(root, "legacy/check.txt"));
    assert.deepEqual(await check(root, "contains", ["check.txt", "needle"]), {
      ...status("contains", "unchecked", [], "ambiguous bare name"),
      hints: ["ambiguous bare name: legacy/check.txt, lib/check.txt"],
    });
  });
  await t.test("competing package", async t => {
    const root = await fixture(t, { "src/pkg/__init__.py": "", "src/pkg/check.py": "needle" });
    await fs.mkdir(path.join(root, "legacy/pkg"), { recursive: true });
    await fs.symlink("../../src/pkg/__init__.py", path.join(root, "legacy/pkg/__init__.py"));
    for (const op of ["contains", "not_contains"]) {
      assert.deepEqual(await check(root, op, ["pkg/check.py", "needle"]),
        status(op, "not built", ["pkg/check.py"]));
    }
  });
});

test("v2.2 text predicates resolve shorthand paths including both named-test operands", async t => {
  const root = await fixture(t, {
    "backend/src/cct/__init__.py": "",
    "backend/src/cct/api/__init__.py": "",
    "backend/src/cct/api/dependencies.py": "def get_current_actor():\n    return None\n",
    "backend/src/cct/api/test_actor.py": "from .dependencies import get_current_actor\ndef test_actor():\n    assert get_current_actor() is None\n",
    "backend/src/cct/api/package.json": '{"dependencies":{"react":"19"}}',
    "a/duplicate.txt": "needle",
    "b/duplicate.txt": "needle",
  });
  const graph = await require("../src/snapshot.cjs").snapshot(root, { loadFocus: false });
  const reason = "resolved package path cct -> backend/src/cct";
  const target = "backend/src/cct/api/dependencies.py";
  const testFile = "backend/src/cct/api/test_actor.py";
  assert.deepEqual(await check(root, "tested_by", [
    "cct/api/dependencies.py#get_current_actor", "test_actor.py::test_actor"
  ], { graph }), {
    ...status("tested_by", "holds", [testFile + ":1 -> " + target],
      reason + "; resolved bare name test_actor.py -> " + testFile + "; test present; not executed"),
    resolvedArgs: [target + "#get_current_actor", testFile + "::test_actor"],
  });
  assert.deepEqual(await check(root, "contains", ["cct/api/dependencies.py", "return None"]), {
    ...status("contains", "holds", [target + ":2"], reason), resolvedArgs: [target, "return None"],
  });
  assert.deepEqual(await check(root, "not_contains", ["dependencies.py", "return None"]), {
    ...status("not_contains", "contradicted", [target + ":2"], "resolved bare name dependencies.py -> " + target),
    resolvedArgs: [target, "return None"],
  });
  assert.deepEqual(await check(root, "declares_dependency", ["cct/api/package.json", "react"]), {
    ...status("declares_dependency", "holds", ["backend/src/cct/api/package.json:1"], reason),
    resolvedArgs: ["backend/src/cct/api/package.json", "react"],
  });
  assert.deepEqual(await check(root, "contains", ["duplicate.txt", "needle"]), {
    ...status("contains", "unchecked", [], "ambiguous bare name"),
    hints: ["ambiguous bare name: a/duplicate.txt, b/duplicate.txt"]
  });
});

test("v2.2h resolves document-relative paths for every text predicate", async t => {
  const dir = "extensions/cli/";
  const doc = dir + "AGENTS.md";
  const target = dir + "src/continueSDK.ts";
  const testFile = dir + "test/continueSDK.test.ts";
  const root = await fixture(t, {
    [doc]: "CLI architecture.",
    [target]: "export function init() {}",
    [testFile]: 'import { init } from "../src/continueSDK";\ntest("initializes", init);',
    [dir + "config/package.json"]: '{"dependencies":{"example":"1"}}',
    [dir + "src/ignored.ts"]: "export function init() {}",
    ".gitignore": "/src/ignored.ts\n/test/continueSDK.test.ts\n",
  });
  const graph = await require("../src/snapshot.cjs").snapshot(root, { loadFocus: false });
  const reason = "resolved relative to " + dir;
  const cases = [
    ["contains", ["src/continueSDK.ts", "function init"], "holds", [target, "function init"], [target + ":1"], reason],
    ["not_contains", ["./src/continueSDK.ts", "function init"], "contradicted", [target, "function init"], [target + ":1"], reason],
    ["declares_dependency", ["config/", "example"], "holds", [dir + "config/", "example"],
      [dir + "config/package.json:1"], reason],
    ["tested_by", ["src/continueSDK.ts#init", "./test/continueSDK.test.ts::initializes"], "holds",
      [target + "#init", testFile + "::initializes"], [testFile + ":1 -> " + target], reason + "; test present; not executed"],
    ["tested_by", [target + "#init", "test/continueSDK.test.ts::initializes"], "unchecked", undefined,
      ["test/continueSDK.test.ts: ignored"], "ignored by Git (build output or local file); not checkable from the repository"],
    ["contains", ["src/ignored.ts", "function init"], "unchecked", undefined, ["src/ignored.ts: ignored"],
      "ignored by Git (build output or local file); not checkable from the repository"],
    ["contains", ["src/ignored.ts", "x"], "unchecked", undefined, [], "no predicate"],
  ];
  const checked = await checkAnchoredClaims(root, graph,
    cases.map(([op, args]) => ({ ...claim(op, ...args), doc, quote: "CLI architecture." })));
  for (const [index, [op, , value, resolvedArgs, evidence, reason]] of cases.entries()) {
    const { anchor, lines, staleReason, ...result } = checked[index];
    assert.deepEqual(anchor, { line: 1 });
    assert.deepEqual(lines, [1, 1]);
    assert.equal(staleReason, reason === "no predicate" ? undefined : "document is untracked");
    assert.deepEqual(result, { ...status(op, value, evidence, reason), ...(resolvedArgs && { resolvedArgs }) });
  }
});

test("v2.2i compares both readings of Excalidraw's vercel.json", async t => {
  const needle = "https://plus.excalidraw.com/docs/sdk";
  const root = await fixture(t, {
    "README.md": "Deployment settings",
    "dev-docs/README.md": "Deployment settings",
    "vercel.json": "{}",
    "dev-docs/vercel.json": JSON.stringify({ redirect: needle }),
  });
  const checkReadings = async (op, doc) => {
    const [checked] = await checkAnchoredClaims(root, emptyGraph, [
      { ...claim(op, "vercel.json", needle), doc },
    ]);
    return checked;
  };
  const nested = "dev-docs/README.md";
  for (const [op, rootValue, nestedValue] of [["contains", "contradicted", "holds"],
    ["not_contains", "holds", "contradicted"]]) {
    const result = await checkReadings(op, nested);
    assert.equal(result.value, "unchecked");
    assert.equal(result.reason, `two readings: vercel.json gives ${rootValue}, dev-docs/vercel.json gives ${nestedValue}`);
    const fromRoot = await checkReadings(op, "README.md");
    assert.equal(fromRoot.value, rootValue);
    assert.equal(fromRoot.reason, "not found in checked files");
  }
  await fs.writeFile(path.join(root, "vercel.json"), JSON.stringify({ redirect: needle }));
  const same = await checkReadings("contains", nested);
  assert.equal(same.value, "holds");
  assert.match(same.reason, /same result for vercel\.json and dev-docs\/vercel\.json/);
  assert.equal((await checkReadings("contains", "README.md")).reason, null);
});

test("v2.2i leaves ambiguous file names unchecked for every text predicate", async t => {
  const root = await fixture(t, {
    "doc/README.md": "Configuration",
    "a/package.json": "{}",
    "b/package.json": "{}",
    "a/target.ts": "export function target() {}",
    "b/target.ts": "export function target() {}",
    "a/app.test.ts": 'test("runs", () => {});',
    "b/app.test.ts": 'test("runs", () => {});',
    "main.ts": "export function main() {}",
    "main.test.ts": 'test("runs", () => {});',
  });
  const cases = [
    ["contains", ["package.json", "needle"], "package.json"],
    ["not_contains", ["package.json", "needle"], "package.json"],
    ["declares_dependency", ["package.json", "needle"], "package.json"],
    ["tested_by", ["target.ts#target", "main.test.ts::runs"], "target.ts"],
    ["tested_by", ["main.ts#main", "app.test.ts::runs"], "app.test.ts"],
  ];
  const results = await checkAnchoredClaims(root, emptyGraph, cases.map(([op, args]) =>
    ({ ...claim(op, ...args), doc: "doc/README.md" })));
  for (const [index, [op, , bare]] of cases.entries()) {
    const { anchor, unanchored, staleReason, ...result } = results[index];
    assert.deepEqual(result, {
      ...status(op, "unchecked", [], "ambiguous bare name"),
      hints: [`ambiguous bare name: a/${bare}, b/${bare}`],
    });
  }
});

test("v2.2i compares independent path readings of a named-test claim", async t => {
  const namedTest = 'import { run } from "./app";\ntest("runs", run);\n';
  const root = await fixture(t, {
    "doc/README.md": "The test covers the app.",
    "app.ts": "export function run() {}",
    "doc/app.ts": "export function run() {}",
    "app.test.ts": namedTest,
    "doc/app.test.ts": namedTest,
  });
  const graph = await require("../src/snapshot.cjs").snapshot(root, { loadFocus: false });
  const [checked] = await checkAnchoredClaims(root, graph, [
    { ...claim("tested_by", "app.ts#run", "app.test.ts::runs"), doc: "doc/README.md" },
  ]);
  assert.equal(checked.value, "unchecked");
  assert.equal(checked.reason, "two readings: app.ts#run gives holds, doc/app.ts#run gives contradicted");
});

test("contains and not_contains use case-insensitive literal text within a line and exact inventory paths", async t => {
  const root = await fixture(t, { "ci/action.yml": "steps:\r\n- run: OXFMT [check]\r\nsecond\nline",
    "ci-extra/other.md": "unrelated match" });
  for (const [op, match, miss] of [["contains", "holds", "contradicted"], ["not_contains", "contradicted", "holds"]]) {
    assert.deepEqual(await check(root, op, ["ci/", "oxfmt [CHECK]"]), status(op, match, ["ci/action.yml:2"]));
    for (const text of ["second\nline", "unrelated match"]) {
      assert.deepEqual(await check(root, op, ["ci/", text]), absence(op, miss, ["ci/action.yml"]));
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
  assert.deepEqual(await check(root, "not_contains", ["ci/", "needle"]), absence("not_contains", "holds", ["ci/used.yml"]));
  const reason = "ignored by Git (build output or local file); not checkable from the repository";
  assert.deepEqual(await check(root, "contains", ["ci/ignored.yml", "needle"]),
    status("contains", "unchecked", ["ci/ignored.yml: ignored"], reason));
  assert.deepEqual(await check(root, "contains", ["node_modules/x/hidden.txt", "needle"]),
    status("contains", "not built", ["node_modules/x/hidden.txt"]));
  assert.deepEqual(await check(root, "declares_dependency", ["app/", "example"]),
    status("declares_dependency", "unchecked", [], "no manifest"));
  assert.deepEqual(await check(root, "declares_dependency", ["ignored/", "example"]),
    status("declares_dependency", "unchecked", ["ignored/: ignored"], reason));
});

test("missing text operands use Git ignore rules before offering same-name hints", async t => {
  const root = await fixture(t, {
    "extensions/cli/.gitignore": "dist/\n",
    "extensions/cli/src/index.ts": "export {}",
    "binary/pkgJson/.gitignore": "ignored/check.txt\n",
    "binary/pkgJson/ignored/another/check.txt": "needle",
    "binary/pkgJson/linux/package.json": "{}",
    "binary/pkgJson/windows/nested/package.json": "{}",
  });
  const reason = "ignored by Git (build output or local file); not checkable from the repository";
  for (const [op, args, operand] of [
    ["not_contains", ["extensions/cli/dist/", "needle"], "extensions/cli/dist/"],
    ["tested_by", ["extensions/cli/src/", "extensions/cli/dist/app.test.ts::run"], "extensions/cli/dist/app.test.ts"],
    ["tested_by", ["extensions/cli/dist/", "extensions/cli/src/index.ts"], "extensions/cli/dist/"],
    ["contains", ["binary/pkgJson/ignored/check.txt", "needle"], "binary/pkgJson/ignored/check.txt"],
  ]) {
    assert.deepEqual(await check(root, op, args), status(op, "unchecked", [operand + ": ignored"], reason));
  }
  for (const [op, arg] of [["contains", "needle"], ["declares_dependency", "example"]]) {
    const missing = "binary/pkgJson/package.json";
    assert.deepEqual(await check(root, op, [missing, arg]), {
      ...status(op, "not built", [missing]),
      hints: ["same name at binary/pkgJson/linux/package.json", "same name at binary/pkgJson/windows/nested/package.json"],
    });
  }
});

test("tested_by reports incomplete evidence when the test file's language is not analyzed", async t => {
  const file = "extensions/intellij/PluginTest.kt";
  const root = await fixture(t, { [file]: "fun checkPlugin() {}", "core/index.ts": "export {}" });
  const { snapshot } = require("../src/snapshot.cjs");
  const graph = await snapshot(root, { loadFocus: false });
  for (const testOperand of [file, file + "::checkPlugin"]) {
    assert.deepEqual(await check(root, "tested_by", ["core/", testOperand], { graph }),
      status("tested_by", "unchecked", [`1 files in languages not analyzed (e.g. ${file})`], "incomplete evidence"));
  }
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
  for (const name of ["wrong", "not-a-name", "toString"]) {
    assert.deepEqual(await check(root, "declares_dependency", ["app/package.json", name]),
      absence("declares_dependency", "contradicted", ["app/package.json"]));
  }
  // Same name up to case or scope: the document probably means it, so no verdict (dogfooding 2026-11-23).
  assert.deepEqual(await check(root, "declares_dependency", ["app/package.json", "ONE"]), {
    ...family(["app/package.json"]), hints: ["similar declared: one"],
  });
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
    absence("declares_dependency", "contradicted", ["pyproject.toml"]));
  assert.deepEqual(await check(root, "declares_dependency", ["requirements-dev.txt", "DEV-dist"]),
    status("declares_dependency", "holds", ["requirements-dev.txt:4"]));
  assert.deepEqual(await check(root, "declares_dependency", ["requirements-dev.txt", "not-a-dependency.txt"]),
    absence("declares_dependency", "contradicted", ["requirements-dev.txt"]));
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

function importGraph(root, testFile, targetFile, coverage = {}, imported = true) {
  return {
    nodes: [testFile, targetFile].map(file => ({ id: "file:" + file, kind: "file", file })),
    edges: imported ? [{ source: "file:" + testFile, target: "file:" + targetFile, kind: "import", line: 1 }] : [],
    sourceHashes: Object.fromEntries([testFile, targetFile].map(file =>
      [file, createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex")])),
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
      "    def helper(self):", "        def test_nested(): pass", "class Another:", "    pass",
      "class Generic:", "    def test_generic(self): pass",
      "# def test_comment(): pass", '"""', '\\"""', "def test_string(): pass", '"""',
      'note = "test_plain"'
    ].join("\n"),
  });
  const graph = importGraph(root, file, "lib/app.py");
  graph.nodes.push({ id: "python:lib%2Fapp.py#run", kind: "function", file: "lib/app.py" });
  for (const name of ["test_async", "test_ordinary", "Actual::test_method", "Generic::test_generic"]) {
    assert.deepEqual(await check(root, "tested_by", ["lib/app.py#run", file + "::" + name], { graph }),
      status("tested_by", "holds", [`${file}:1 -> lib/app.py`], "test present; not executed"));
  }
  for (const name of ["test_plain", "test_comment", "test_string", "test_nested", "test_method", "Another::test_method", "Actual::test_nested"]) {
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
  const graph = importGraph(root, file, "lib/app.ts");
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
  const graph = importGraph(root, file, "lib/app.js", { unresolvedImportSites: [unresolved] }, false);
  for (const args of [["missing.js", file], ["lib/", "missing.test.js::name"], ["missing/", "missing.test.js"]]) {
    const missing = args.filter(operand => operand.startsWith("missing"));
    assert.deepEqual(await check(root, "tested_by", args, { graph }), status("tested_by", "not built", missing));
  }
  assert.deepEqual(await check(root, "tested_by", ["lib/", file], { graph }),
    status("tested_by", "unchecked", [`${file}:2: unresolved '../lib/unknown'`], "incomplete evidence"));
  assert.deepEqual(await check(root, "tested_by", ["lib/", file], { graph: emptyGraph }),
    status("tested_by", "unchecked", [`${file}: test file changed since analysis`], "incomplete evidence"));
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
  const graph = importGraph(root, file, "app.js");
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
    absence("not_contains", "holds", [".github/workflows/ci.yml"]),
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

test("malformed package dependency groups and values leave parse gaps", async t => {
  const root = await fixture(t, {
    "app/package.json": '{"dependencies":["requests"]}',
    "other/package.json": '{"dependencies":{"requests":null}}',
    "app/good/package.json": '{"devDependencies":{"present":"1"}}',
    "other/good/package.json": '{"dependencies":{"requests":"1"}}',
    "mixed/package.json": '{"dependencies":[],"devDependencies":{"requests":"1"}}',
  });
  for (const [operand, manifest] of [["app/", "app/package.json"], ["other/package.json", "other/package.json"]]) {
    assert.deepEqual(await check(root, "declares_dependency", [operand, "requests"]),
      status("declares_dependency", "unchecked", [manifest + ": parse error"], "incomplete evidence"));
  }
  assert.deepEqual(await check(root, "declares_dependency", ["other/", "requests"]),
    status("declares_dependency", "holds", ["other/good/package.json:1"]));
  assert.deepEqual(await check(root, "declares_dependency", ["mixed/package.json", "requests"]),
    status("declares_dependency", "holds", ["mixed/package.json:1"]));
  assert.deepEqual(await check(root, "declares_dependency", ["mixed/package.json", "absent"]),
    status("declares_dependency", "unchecked", ["mixed/package.json: parse error"], "incomplete evidence"));
});

test("a filtered Git path under a directory operand leaves a gap", async t => {
  const file = "ci/win\\path.txt";
  const root = await fixture(t, { [file]: "needle", "ci/readme": "ordinary" });
  for (const op of ["contains", "not_contains", "declares_dependency"]) {
    assert.deepEqual(await check(root, op, ["ci/", "needle"]),
      status(op, "unchecked", [file + ": unsupported path"], "incomplete evidence"));
  }
});

test("tested_by checks target encoding, size and symlinks before using import evidence", async t => {
  const root = await fixture(t, {
    "app.js": Buffer.concat([Buffer.from("// "), Buffer.from([0xc3, 0x28])]),
    "large.js": Buffer.alloc(1_048_577, 97),
    "test.js": "import './app.js';\ntest('name', () => {});",
  });
  await fs.symlink("app.js", path.join(root, "link.js"));
  const { snapshot } = require("../src/snapshot.cjs");
  // Analyze the invalid UTF-8 target before the oversized file can truncate the graph.
  await fs.rename(path.join(root, "large.js"), path.join(root, "large.txt"));
  const graph = await snapshot(root, { loadFocus: false });
  assert.ok(graph.edges.some(edge => edge.kind === "import" && edge.target === "file:app.js"));
  await fs.rename(path.join(root, "large.txt"), path.join(root, "large.js"));
  for (const gap of ["app.js: not text", "large.js: too large", "link.js: symlink"]) {
    const file = gap.split(":")[0];
    assert.deepEqual(await check(root, "tested_by", [file, "test.js::name"], { graph }),
      status("tested_by", "unchecked", [gap], "incomplete evidence"));
  }
});

test("tested_by rejects an import edge from an older version of the test file", async t => {
  const root = await fixture(t, {
    "app.js": "", "test.js": "import './app.js';\ntest('name', () => {});",
  });
  const { snapshot } = require("../src/snapshot.cjs");
  const graph = await snapshot(root, { loadFocus: false });
  await fs.writeFile(path.join(root, "test.js"), "test('name', () => {});");
  for (const testFile of ["test.js::name", "test.js"]) {
    assert.deepEqual(await check(root, "tested_by", ["app.js", testFile], { graph }),
      status("tested_by", "unchecked", ["test.js: test file changed since analysis"], "incomplete evidence"));
  }
  await fs.writeFile(path.join(root, "test.js"), "test('unclosed");
  assert.deepEqual(await check(root, "tested_by", ["app.js", "test.js::name"], { graph }),
    status("tested_by", "unchecked", ["test.js: test file changed since analysis"], "incomplete evidence"));
});

test("tested_by cannot use a target symbol from an older version of its file", async t => {
  const root = await fixture(t, {
    "app.js": "export function run() {}",
    "test.js": "import './app.js';\ntest('name', () => {});",
  });
  const { snapshot } = require("../src/snapshot.cjs");
  const graph = await snapshot(root, { loadFocus: false });
  await fs.writeFile(path.join(root, "app.js"), "export function newRun() {}");
  for (const name of ["run", "newRun"]) {
    assert.deepEqual(await check(root, "tested_by", ["app.js#" + name, "test.js::name"], { graph }),
      status("tested_by", "unchecked", ["app.js: target symbol file changed since analysis"], "incomplete evidence"));
  }
});

test("Python test names follow AST scope through form feeds and continued definitions", async t => {
  const root = await fixture(t, {
    "app.py": "",
    "tests.py": "import app\nclass C:\n    pass\n    \fdef test_method(): pass\n",
    "continued.py": ["import app", "def \\", "test_method(): pass"].join("\n"),
  });
  const { snapshot } = require("../src/snapshot.cjs");
  const graph = await snapshot(root, { loadFocus: false });
  assert.deepEqual(await check(root, "tested_by", ["app.py", "tests.py::C::test_method"], { graph }),
    status("tested_by", "not built", ["tests.py::C::test_method"]));
  for (const file of ["tests.py", "continued.py"]) {
    assert.deepEqual(await check(root, "tested_by", ["app.py", file + "::test_method"], { graph }),
      status("tested_by", "holds", [file + ":1 -> app.py"], "test present; not executed"));
  }
  const unavailable = { ...graph, pythonOptions: { python: path.join(root, "missing-python") } };
  assert.deepEqual(await check(root, "tested_by", ["app.py", "tests.py::test_method"], { graph: unavailable }),
    status("tested_by", "unchecked", ["tests.py: Python interpreter unavailable"], "incomplete evidence"));
});

test("TOML arrays of tables and multiline inline arrays preserve declaration lines", async t => {
  const root = await fixture(t, {
    "array/pyproject.toml": '[project]\ndependencies = ["requests"]\n[[tool.uv.index]]\nname = "test"\n',
    "inline/pyproject.toml": 'project = { dependencies = [\n  "requests",\n] }\n',
    "invalid/pyproject.toml": '[project]\ndependencies = ["requests"]\ndate = 0000-01-01\n',
  });
  for (const file of ["array/pyproject.toml", "inline/pyproject.toml"]) {
    assert.deepEqual(await check(root, "declares_dependency", [file, "requests"]),
      status("declares_dependency", "holds", [file + ":2"]));
  }
  assert.deepEqual(await check(root, "declares_dependency", ["invalid/pyproject.toml", "requests"]),
    status("declares_dependency", "unchecked", ["invalid/pyproject.toml: parse error"], "incomplete evidence"));
});

test("Greek final sigma matches an uppercase literal prefix case-insensitively", async t => {
  const root = await fixture(t, { "text.txt": "ΟΣΑ" });
  for (const [op, value] of [["contains", "holds"], ["not_contains", "contradicted"]]) {
    for (const text of ["ΟΣ", "ος"]) {
      assert.deepEqual(await check(root, op, ["text.txt", text]), status(op, value, ["text.txt:1"]));
    }
  }
});

test("a confirmed missing file takes precedence over a truncated inventory", async t => {
  const root = await fixture(t, { "present.txt": "needle", "unlisted.txt": "needle" });
  const repositoryFiles = ["present.txt"];
  Object.defineProperty(repositoryFiles, "evidenceInventory", {
    value: { paths: ["missing.txt", "present.txt"], truncated: true, git: true },
  });
  assert.deepEqual(await check(root, "contains", ["missing.txt", "needle"], { repositoryFiles }),
    status("contains", "not built", ["missing.txt"]));
  assert.deepEqual(await check(root, "contains", ["unlisted.txt", "needle"], { repositoryFiles }),
    status("contains", "unchecked", ["scope truncated"], "incomplete evidence"));
});

test("invalid requirements lines and continuations leave parse gaps", async t => {
  const root = await fixture(t, {
    "requirements.txt": "==1.2.3\n",
    "requirements-dev.txt": ["req\\", "uests==1"].join("\n"),
  });
  for (const file of ["requirements.txt", "requirements-dev.txt"]) {
    assert.deepEqual(await check(root, "declares_dependency", [file, "requests"]),
      status("declares_dependency", "unchecked", [file + ": parse error"], "incomplete evidence"));
  }
});

test("contradicted dependency claims hint at up to three similarly named declared packages", async t => {
  const root = await fixture(t, {
    "package.json": '{"dependencies":{"prosemirror-state":"1","prosemirror-view":"1","prosemirror-model":"1","prosemirror-transform":"1","unrelated":"1"}}',
  });
  // Outline: "based on Prosemirror" while only the prosemirror-* family is declared.
  assert.deepEqual(await check(root, "declares_dependency", ["package.json", "ProseMirror"]), {
    ...family(["package.json"]), hints: ["similar declared: prosemirror-view, prosemirror-model, prosemirror-state"],
  });
});

test("dependency hints rank scoped exact names, delimiter prefixes and then substrings", async t => {
  const packages = ["xfoo", "fooTail", "foo-longer", "foo_longer", "foo.bar", "foo-a", "@xyz/foo",
    "@x/foo", "f", "vbar", "xbar", "barrier", "xybar", "@a/bar", "bar-pkg",
    "fmtTail", "xfmt", "fmt_long", "fmt.bb", "fmt-aaa", "fmt.a"];
  const root = await fixture(t, {
    "package.json": JSON.stringify({ dependencies: Object.fromEntries(packages.map(name => [name, "1"])) }),
    "app/package.json": '{"dependencies":{"@other/foo":"1","foo":"1","@abc/foo":"1"}}',
  });
  // Rank 1 (same name modulo scope) and rank 2 (name-delimiter family) give no verdict; a substring alone stays contradicted.
  for (const [query, hints, verdict] of [["foo", "@x/foo, @xyz/foo, foo-a", "family"], ["bar", "@a/bar, bar-pkg, vbar", "family"],
    ["fo", "xfoo, foo-a, @x/foo", "contradicted"], ["fmt", "fmt.a, fmt.bb, fmt-aaa", "family"]]) {
    const base = verdict === "family" ? family(["package.json"]) : absence("declares_dependency", "contradicted", ["package.json"]);
    assert.deepEqual(await check(root, "declares_dependency", ["package.json", query]), { ...base, hints: ["similar declared: " + hints] });
  }
  assert.deepEqual(await check(root, "declares_dependency", ["app/package.json", "@y/foo"]), {
    ...family(["app/package.json"]), hints: ["similar declared: foo, @abc/foo, @other/foo"],
  });
});

test("CI predicates follow supported root package script invocations and report their workflow line", async t => {
  const commands = ["yarn format", "yarn run format", "npm run format", "npm run-script format",
    "pnpm format", "pnpm run format", "bun run format", "npm test", "yarn test",
    'echo "yarn format" && npm run format', '"echo start && npm run format"', "|\n      npm run format"];
  const workflows = Object.fromEntries(commands.map((command, index) => [
    `.github/workflows/${String(index).padStart(2, "0")}.yml`, "steps:\n  - run: " + command,
  ]));
  Object.assign(workflows, {
    ".gitlab-ci.yml": "format:\n  script:\n    - npm run format",
    ".circleci/config.yml": "steps:\n  - run:\n      command: npm run format",
    "azure-pipelines.yml": "steps:\n  - script: npm run format",
  });
  const root = await fixture(t, {
    ...workflows,
    "package.json": JSON.stringify({ scripts: { format: "OXFMT --check", test: "OXFMT --check" } }),
  });
  for (const [op, value] of [["contains", "holds"], ["not_contains", "contradicted"]]) {
    for (const [file, contents] of Object.entries(workflows)) {
      const line = contents.split("\n").length;
      const name = contents.endsWith(" test") ? "test" : "format";
      assert.deepEqual(await check(root, op, [file, "oxfmt"]),
        status(op, value, [`${file}:${line} -> package.json scripts.${name}`], "via package script"));
    }
    for (const [scope, file, line] of [
      [".github/workflows/", ".github/workflows/00.yml", 2], [".circleci/", ".circleci/config.yml", 3],
    ]) {
      assert.deepEqual(await check(root, op, [scope, "oxfmt"]),
        status(op, value, [`${file}:${line} -> package.json scripts.format`], "via package script"));
    }
  }
});

test("CI script matching stays in the requested scope and follows only one level", async t => {
  const workflow = ".github/workflows/nested/ci.yml";
  const root = await fixture(t, {
    [workflow]: [
      "steps:", "  - run: npm test", "  - run: yarn test", "  - run: yarn install",
      "  - run: pnpm dlx some-package", '  - run: echo "text && yarn format"',
      "  - run: echo okay # && npm run format", "    env:", "      MESSAGE: |", "        yarn format",
      "  - run: bun format", "  - run: pnpm outer", "  - run: npm run app-only",
    ].join("\n"),
    ".buildkite/pipeline.yml": "steps:\n  - command: npm run format",
    "ci/action.yml": "run: npm run format",
    "app/package.json": JSON.stringify({ scripts: { "app-only": "oxfmt" } }),
    "package.json": JSON.stringify({ scripts: {
      install: "oxfmt", dlx: "oxfmt", format: "oxfmt", outer: "npm run format",
    } }),
  });
  for (const [op, value] of [["contains", "contradicted"], ["not_contains", "holds"]]) {
    for (const [scope, file] of [
      [".github/workflows/nested/", workflow], [".github/", workflow],
      [".buildkite/", ".buildkite/pipeline.yml"], ["ci/", "ci/action.yml"],
    ]) {
      assert.deepEqual(await check(root, op, [scope, "oxfmt"]), absence(op, value, [file]));
    }
    assert.deepEqual(await check(root, op, [workflow, "toString"]), absence(op, value, [workflow]));
  }
});

test("CI predicates handle folded commands, inline lists and explicit working directories", async t => {
  const workflows = {
    ".github/workflows/folded.yml": "steps:\n  - run: >\n      npm run\n      format",
    ".gitlab-ci.yml": 'job:\n  script: ["echo very, ready", "npm run format"]',
    ".github/workflows/subdir.yml": [
      "steps:", "  - run: cd app && npm run format", "  - run: |", "      cd app",
      "      npm run format", "  - run: npm run format", "    working-directory: app",
      "  - working-directory: 'app'", "    run: npm run format", "  - run: npm run format",
      "    working-directory: ./",
    ].join("\n"),
    "azure-pipelines.yml": "steps:\n  - script: npm run format\n    workingDirectory: app",
  };
  const root = await fixture(t, { ...workflows, "package.json": '{"scripts":{"format":"oxfmt"}}' });
  for (const [file, line] of [
    [".github/workflows/folded.yml", 3], [".gitlab-ci.yml", 2], [".github/workflows/subdir.yml", 10],
  ]) {
    assert.deepEqual(await check(root, "contains", [file, "oxfmt"]),
      status("contains", "holds", [`${file}:${line} -> package.json scripts.format`], "via package script"));
  }
  assert.deepEqual(await check(root, "contains", ["azure-pipelines.yml", "oxfmt"]),
    absence("contains", "contradicted", ["azure-pipelines.yml"]));
  await fs.writeFile(path.join(root, ".gitlab-ci.yml"), [
    "job:", "  script:", "    - cd app", "    - npm run format",
  ].join("\n"));
  assert.deepEqual(await check(root, "contains", [".gitlab-ci.yml", "oxfmt"]),
    absence("contains", "contradicted", [".gitlab-ci.yml"]));
});

test("an unavailable root manifest leaves CI checks unchecked unless a literal match decides", async t => {
  const file = ".github/workflows/ci.yml";
  const literal = ".github/workflows/literal.yml";
  const root = await fixture(t, {
    [file]: "run: npm run format", [literal]: "run: oxfmt", ".circleci/config.yml": "steps: []",
    "package.json": '{"scripts":',
  });
  const manifest = path.join(root, "package.json");
  async function assertGap(evidence) {
    for (const [op, value] of [["contains", "holds"], ["not_contains", "contradicted"]]) {
      for (const scope of [file, ".circleci/"]) {
        assert.deepEqual(await check(root, op, [scope, "oxfmt"]),
          status(op, "unchecked", [evidence], "incomplete evidence"));
      }
      assert.deepEqual(await check(root, op, [".github/workflows/", "oxfmt"]), status(op, value, [literal + ":1"]));
    }
  }
  await assertGap("package.json: parse error");
  await fs.writeFile(manifest, '{"scripts":{"format":42}}');
  await assertGap("package.json: parse error");
  await fs.unlink(manifest);
  await fs.symlink(file, manifest);
  await assertGap("package.json: symlink");
  await fs.unlink(manifest);
  assert.deepEqual(await check(root, "contains", [file, "oxfmt"]), absence("contains", "contradicted", [file]));
  await fs.writeFile(manifest, '{"scripts":{"format":"oxfmt"}}');
  await fs.symlink(file, path.join(root, ".github/workflows/link.yml"));
  assert.deepEqual(await check(root, "contains", [".github/workflows/", "oxfmt"]),
    status("contains", "holds", [literal + ":1"]));
  await fs.unlink(path.join(root, literal));
  assert.deepEqual(await check(root, "contains", [".github/workflows/", "oxfmt"]),
    status("contains", "holds", [file + ":1 -> package.json scripts.format"], "via package script"));
});
