"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { access, chmod, mkdtemp, mkdir, rm, symlink, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { analyze } = require("../src/analyze.cjs");
const { augment } = require("../src/polyglot.cjs");

const cli = path.join(__dirname, "../bin/assessment.cjs");
const snapshotModule = path.join(__dirname, "../src/snapshot.cjs");

async function fixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "architecture-polyglot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}

async function stubPython(directory, name, version) {
  await mkdir(directory, { recursive: true });
  const executable = path.join(directory, name);
  await writeFile(executable, `#!/bin/sh
case "$*" in
  *--version*) printf 'Python ${version}\\n' ;;
  *) /bin/cat >/dev/null; printf '[]\\n' ;;
esac
`, { mode: 0o700 });
  return executable;
}

function runSnapshot(command, env, cwd) {
  const result = spawnSync(process.execPath, command, { encoding: "utf8", env, cwd });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("the Python CLI flag wins over the environment and reports the interpreter version", async t => {
  const root = await fixture(t, { "a.py": "" });
  const tools = await fixture(t, {});
  const cliPython = await stubPython(tools, "flag-python", "3.12.16");
  const envPython = await stubPython(tools, "env-python", "3.13.4");
  const env = { ...process.env, ARCHITECTURE_ASSESSMENT_PYTHON: envPython };
  assert.equal(runSnapshot([cli, "snapshot", root, "--python", cliPython], env).coverage.pythonVersion, "3.12.16");
  assert.equal(runSnapshot([cli, "snapshot", "--python", cliPython], env, root).coverage.pythonVersion, "3.12.16");
  assert.equal(runSnapshot([cli, "snapshot", root], env).coverage.pythonVersion, "3.13.4");
});

test("Python warns that newer syntax may fail under an interpreter older than 3.10", async t => {
  const root = await fixture(t, { "a.py": "" });
  const tools = await fixture(t, {});
  const oldPython = await stubPython(tools, "old-python", "3.9.21");
  const graph = runSnapshot([cli, "snapshot", root], { ...process.env, ARCHITECTURE_ASSESSMENT_PYTHON: oldPython });
  assert.equal(graph.coverage.pythonVersion, "3.9.21");
  assert.ok(graph.warnings.some(warning => /3\.9\.21.*newer syntax may fail to parse/i.test(warning)));
});

test("Python uses the setting after the environment and searches PATH by version outside the repo", async t => {
  const root = await fixture(t, { "a.py": "" });
  const tools = await fixture(t, {});
  const setting = await stubPython(tools, "setting-python", "3.11.9");
  const envPython = await stubPython(tools, "env-python", "3.12.16");
  const inRepo = await stubPython(root, "python3.14", "3.14.1");
  await stubPython(path.join(tools, "first"), "python3", "3.10.7");
  await stubPython(path.join(tools, "second"), "python3.13", "3.13.4");
  const fromSetting = ["-e", `require(${JSON.stringify(snapshotModule)}).snapshot(process.argv[1], {
    pythonExecutable: process.argv[2]
  }).then(graph => console.log(JSON.stringify(graph)))`, root, setting];
  const env = { ...process.env, PATH: [root, path.join(tools, "first"), path.join(tools, "second")].join(path.delimiter) };
  assert.equal(runSnapshot(fromSetting, { ...env, ARCHITECTURE_ASSESSMENT_PYTHON: envPython }).coverage.pythonVersion, "3.12.16");
  assert.equal(runSnapshot(fromSetting, { ...env, ARCHITECTURE_ASSESSMENT_PYTHON: "" }).coverage.pythonVersion, "3.11.9");
  assert.equal(runSnapshot([cli, "snapshot", root], { ...env, ARCHITECTURE_ASSESSMENT_PYTHON: inRepo }).coverage.pythonVersion, "3.13.4");
});

test("maps npm workspace packages and links a typed HTTP request to its FastAPI handler and mount", async (t) => {
  const root = await fixture(t, {
    "package.json": '{"workspaces":["frontend/*"]}',
    "frontend/customer/package.json": '{\n  "name":"@demo/customer",\n  "dependencies":{"@demo/api-client":"*"}\n}',
    "frontend/client/package.json": '{\n  "name":"@demo/api-client", "exports":"./src/index.ts"\n}',
    "frontend/client/src/index.ts": 'export type { ApiClient } from "./client.js";',
    "frontend/client/src/client.ts": [
      'import createClient from "openapi-fetch";',
      'export function createApiClient() { return createClient(); }',
      'export type ApiClient = ReturnType<typeof createApiClient>;'
    ].join("\n"),
    "frontend/customer/api.ts": [
      'import { createApiClient as make } from "@demo/api-client";',
      "export const api = make();",
    ].join("\n"),
    "frontend/customer/index.tsx": [
      'import { api as service } from "./api";',
      "export function Search() {",
      '  return service.GET("/catalogue-search");',
      "}",
    ].join("\n"),
    "frontend/customer/helper.ts": [
      'import type { ApiClient as Client } from "@demo/api-client";',
      'export function helper(service: Client) {',
      '  { const service = { GET() {} }; service.GET("/catalogue-search"); }',
      '  return service.GET("/catalogue-search");',
      '}',
      'export function unrelated() {',
      '  const { service } = {}; return service.GET("/catalogue-search");',
      '}'
    ].join("\n"),
    "backend/api/__init__.py": "",
    "backend/api/app.py": [
      "import fastapi as f",
      "from . import catalogue",
      "def create_app():",
      "    app = f.FastAPI()",
      "    app.include_router(catalogue.router)",
      "    return app",
    ].join("\n"),
    "backend/api/catalogue.py": [
      "from fastapi import APIRouter as Router",
      "from .helpers import transform as clean",
      "router = Router(prefix='/catalogue-search')",
      "@router.get('')",
      "async def find(query: str) -> str:",
      "    return clean(query)",
    ].join("\n"),
    "backend/api/helpers.py": [
      "class Validator:",
      "    def run(self, value):",
      "        return self.strip(value)",
      "    def strip(self, value):",
      "        return value.strip()",
      "def transform(value):",
      "    return Validator().run(value)",
    ].join("\n"),
  });
  const input = await analyze(root);
  const graph = await augment(root, input);
  assert.deepEqual(graph.coverage.languages, ["TypeScript", "Python"]);
  assert.equal(graph.coverage.fastApiRoutes, 1);
  assert.equal(graph.coverage.httpMatches, 2);
  assert.equal(graph.coverage.workspacePackages, 2);
  assert.ok(input.nodes.every(node => node.label !== "FastAPI backend"));
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const client = graph.nodes.find(node => node.label === "@demo/customer");
  assert.equal(client.file, "frontend/customer/package.json");
  assert.equal(client.line, 2);
  assert.equal(client.parent, undefined);
  assert.equal(graph.nodes.find(node => node.label === "FastAPI backend").parent, undefined);
  assert.ok(graph.edges.some(edge => edge.kind === "dependency" && edge.source === client.id &&
    byId.get(edge.target).label === "@demo/api-client" && edge.line === 3));

  const http = graph.edges.find(edge => edge.kind === "http" && edge.file === 'frontend/customer/index.tsx');
  assert.equal(byId.get(http.source).label, "Search");
  assert.equal(byId.get(http.target).label, "find");
  assert.equal(http.file, "frontend/customer/index.tsx");
  assert.deepEqual([http.method, http.route, http.line, http.targetLine, http.decoratorLine],
    ["GET", "/catalogue-search", 3, 5, 4]);
  assert.deepEqual([http.registrationFile, http.registrationLine, http.confidence],
    ["backend/api/app.py", 5, "inferred"]);
  assert.equal(byId.get(http.target).signature, "(query) -> str");
  assert.deepEqual(graph.edges.filter(edge => edge.kind === "http" && edge.file === "frontend/customer/helper.ts")
    .map(({ line, targetFile, decoratorLine }) => [line, targetFile, decoratorLine]), [[4, 'backend/api/catalogue.py', 4]]);

  const mount = graph.edges.find(edge => edge.kind === "route");
  assert.equal(mount.target, http.target);
  assert.equal(byId.get(mount.source).label, "create_app");
  assert.ok(graph.edges.some(edge => edge.kind === "call" && edge.source === mount.target &&
    byId.get(edge.target).label === "transform"));
  assert.ok(graph.edges.some(edge => edge.kind === "call" && byId.get(edge.source).label === "run" &&
    byId.get(edge.target).label === "strip"));
  assert.ok(graph.edges.every(edge => byId.has(edge.source) && byId.has(edge.target)));
  assert.deepEqual(await augment(root, input), graph);
});

test("handles nested FastAPI mounts and does not link unmounted, ambiguous, or shadowed requests", async (t) => {
  const root = await fixture(t, {
    "api.py": [
      "from fastapi import APIRouter, FastAPI",
      "app = FastAPI()",
      "parent = APIRouter(prefix='/v1')",
      "api = APIRouter(prefix='/things')",
      "orphan = APIRouter(prefix='/orphan')",
      "@api.get('/{id}')",
      "def thing(id): pass",
      "@orphan.get('/x')",
      "def not_mounted(): pass",
      "@app.get('/duplicate')",
      "def first(): pass",
      "@app.get('/duplicate')",
      "def second(): pass",
      "parent.include_router(api, prefix='/people')",
      "app.include_router(parent, prefix='/api')",
    ].join("\n"),
    "client.ts": [
      'import make from "openapi-fetch";',
      "const client = make();",
      'client.GET("/api/v1/people/things/12?limit=1");',
      'client.GET("/orphan/x");',
      'client.GET("/duplicate");',
      'fetch("/api/v1/people/things/12", {method: "POST"});',
      'const cache = {GET(path) { return path; }};',
      'cache.GET("/api/v1/people/things/12");',
    ].join("\n"),
    "shadow.ts": [
      'import make from "openapi-fetch";',
      "const client = make();",
      'export function check(client) { return client.GET("/api/v1/people/things/12"); }',
      'export function mock(fetch) { return fetch("/api/v1/people/things/12"); }',
    ].join("\n"),
  });
  const graph = await augment(root, await analyze(root));
  const edges = graph.edges.filter(edge => edge.kind === "http");
  assert.equal(edges.length, 1);
  assert.equal(edges[0].file, "client.ts");
  assert.equal(edges[0].route, "/api/v1/people/things/{id}");
  assert.deepEqual(edges[0].registrations, [{ file: "api.py", line: 14 }, { file: "api.py", line: 15 }]);
  assert.ok(!graph.edges.some(edge => edge.kind === "route" && edge.route === "/orphan/x"));
});

test("parses only safe project files, without importing or executing Python sources", async (t) => {
  const root = await fixture(t, {
    ".gitignore": "secret.py\n",
    "main.py": [
      'open("python-ran", "w").write("unexpected")',
      'raise RuntimeError("must never execute")',
      "def safe(): return 1",
    ].join("\n"),
    "secret.py": "def hidden(): pass",
    "bad.py": "def missing(): return +",
    "fake-bin/python3": '#!/bin/sh\nexit 9\n',
  });
  const external = await fixture(t, { "data.py": "def external(): pass" });
  await symlink(path.join(external, "data.py"), path.join(root, "linked.py"));
  await chmod(path.join(root, "fake-bin/python3"), 0o755);
  execFileSync("git", ["init", "--template="], { cwd: root, stdio: "ignore" });

  const oldPath = process.env.PATH;
  process.env.PATH = path.join(root, "fake-bin") + path.delimiter + oldPath;
  let graph;
  try {
    graph = await augment(root, await analyze(root));
  } finally {
    process.env.PATH = oldPath;
  }
  assert.ok(graph.nodes.some(node => node.label === "safe"));
  assert.ok(graph.nodes.some(node => node.file === "bad.py"));
  assert.ok(graph.warnings.some(message => message.includes("Python syntax could not be parsed")));
  assert.ok(graph.nodes.every(node => !["linked.py", "secret.py"].includes(node.file)));
  await assert.rejects(access(path.join(root, "python-ran")), { code: "ENOENT" });
});

test("Python calls resolve inherited methods, constructor-typed locals and super()", async (t) => {
  const { cpSync } = require("node:fs");
  const root = await fixture(t, {});
  cpSync(path.join(__dirname, "fixtures/native-engine/pyapp"), root, { recursive: true });
  const input = await analyze(root);
  const graph = await augment(root, input);
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const name = id => { const n = byId.get(id); const parent = byId.get(n.parent); return parent?.kind === "class" ? parent.label + "." + n.label : n.label; };
  const calls = graph.edges.filter(edge => edge.kind === "call").map(edge => [name(edge.source), name(edge.target)]);
  const has = (from, to) => calls.some(([a, b]) => a === from && b === to);
  assert.ok(has("Command.run", "BaseCommand.invoke"), "inherited method via self");
  assert.ok(has("parse", "Context.parse_args"), "constructor-typed local");
  assert.ok(has("Verbose.invoke", "BaseCommand.invoke"), "super()");
  assert.ok(has("main", "Command.run"), "chained constructor call Command().run()");
  assert.ok(has("main", "Command"), "plain constructor edge is kept");
  assert.ok(!calls.some(([a]) => a === "probe"), "unknown receiver stays unresolved");
  assert.ok(graph.coverage.unresolvedCalls >= 1);
});

test("Python calls resolve from parameter, attribute and return annotations", async (t) => {
  const root = await fixture(t, {
    "app/__init__.py": "",
    "app/ctx.py": [
      "from typing import overload",
      "class Base:",
      "    def ping(self): pass",
      "class Ctx(Base):",
      "    def run(self): pass",
      "    @overload",
      "    def invoke(self, a: int) -> int: ...",
      "    @overload",
      "    def invoke(self, a: str) -> str: ...",
      "    def invoke(self, a): pass",
      "class Gen(Base[int]):",
      "    pass",
      "class Other:",
      "    def run(self): pass",
      "def make() -> Ctx: return Ctx()",
      "def maybe() -> Ctx | None: return None",
      "def either() -> Ctx | Other: return Ctx()",
    ].join("\n"),
    "app/use.py": [
      "from __future__ import annotations",
      "import typing as t",
      "from typing import Optional",
      "from . import ctx as cm",
      "from .ctx import Ctx, Other, make, maybe, either",
      "def plain(c: Ctx): c.run()",
      "def quoted(c: 'Ctx'): c.run()",
      "def optional(c: Optional[Ctx]): c.run()",
      "def dotted_optional(c: t.Optional[Ctx]): c.run()",
      "def union_none(c: Ctx | None = None): c.run()",
      "def module_qualified(c: cm.Ctx): c.ping()",
      "def ambiguous(c: Ctx | Other): c.run()",
      "def unknown(c): c.run()",
      "def overloaded(c: Ctx): c.invoke(1)",
      "def generic_base(g: cm.Gen): g.ping()",
      "def rebound_for(c: Ctx):",
      "    for c in cmds: c.run()",
      "async def rebound_async_for(c: Ctx):",
      "    async for c in cmds: c.run()",
      "def rebound_with(c: Ctx):",
      "    with opener() as c: c.run()",
      "def rebound_except(c: Ctx):",
      "    try: pass",
      "    except Exception as c: c.run()",
      "def rebound_walrus(c: Ctx):",
      "    if (c := other_thing()): c.run()",
      "def rebound_comprehension(c: Ctx):",
      "    return [c.run() for c in items]",
      "def reassigned(c: Ctx):",
      "    c = other_thing()",
      "    c.run()",
      "class Holder:",
      "    declared: Ctx",
      "    def __init__(self, given: Ctx, plain: Optional[Ctx] = None):",
      "        self.built = Ctx()",
      "        self.given = given",
      "        self.twice = Ctx()",
      "        self.twice = Other()",
      "    def declared_call(self): self.declared.run()",
      "    def built_call(self): self.built.run()",
      "    def given_call(self): self.given.ping()",
      "    def twice_call(self): self.twice.run()",
      "class Deep:",
      "    def __init__(self, holder: Holder): self.holder = holder",
      "    def go(self): self.holder.given.run()",
      "def returns():",
      "    make().run()",
      "    maybe().run()",
      "    either().run()",
      "    x = make()",
      "    x.run()",
      "    y = maybe()",
      "    y.ping()",
      "def annotated_local():",
      "    v: Ctx = lookup()",
      "    v.run()",
    ].join("\n"),
  });
  const graph = await augment(root, await analyze(root));
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const name = id => { const n = byId.get(id); const parent = byId.get(n.parent); return parent?.kind === "class" ? parent.label + "." + n.label : n.label; };
  const calls = graph.edges.filter(edge => edge.kind === "call").map(edge => [name(edge.source), name(edge.target)]);
  const has = (from, to) => calls.some(([a, b]) => a === from && b === to);
  for (const fn of ["plain", "quoted", "optional", "dotted_optional", "union_none"]) {
    assert.ok(has(fn, "Ctx.run"), `parameter annotation in ${fn}`);
  }
  assert.ok(has("overloaded", "Ctx.invoke"), "@overload stubs do not hide the implementation");
  assert.ok(has("generic_base", "Base.ping"), "Base[T] resolves to Base");
  assert.ok(has("module_qualified", "Base.ping"), "module-qualified annotation, inherited method");
  assert.ok(!calls.some(([a]) => ["ambiguous", "unknown", "reassigned", "rebound_for", "rebound_async_for", "rebound_with", "rebound_except", "rebound_walrus", "rebound_comprehension"].includes(a)), "no guessing");
  assert.ok(has("Holder.declared_call", "Ctx.run"), "class-level attribute annotation");
  assert.ok(has("Holder.built_call", "Ctx.run"), "self.a = Ctx(...)");
  assert.ok(has("Holder.given_call", "Base.ping"), "self.a = annotated parameter");
  assert.ok(!calls.some(([a]) => a === "Holder.twice_call"), "conflicting attribute assignments stay unresolved");
  assert.ok(has("Deep.go", "Ctx.run"), "attribute chain self.holder.given");
  assert.equal(calls.filter(([a, b]) => a === "returns" && b === "Ctx.run").length, 3, "make().run(), maybe().run(), x = make(); x.run()");
  assert.ok(has("returns", "Base.ping"), "x = f() with Optional return");
  assert.ok(has("annotated_local", "Ctx.run"), "annotated local");
  assert.ok(!calls.some(([a, b]) => a === "returns" && b === "Other.run"), "union of two classes is not guessed");
});

async function unusedOf(t, files) {
  const root = await fixture(t, files);
  return (await augment(root, await analyze(root))).unusedImports;
}

test("python: an imported name never used is reported; used, __all__ and re-export names are not", async t => {
  const unused = await unusedOf(t, { "a.py": "import os\nimport sys\nfrom x import y, z\n__all__ = ['z']\nprint(sys.argv)\n" });
  assert.deepEqual(unused.map(u => [u.file, u.name, u.line]), [["a.py", "os", 1], ["a.py", "y", 3]]);
  assert.equal(unused[1].module, "x");
});

test("python: __init__.py imports are re-exports and never reported", async t => {
  const unused = await unusedOf(t, { "pkg/__init__.py": "from .m import f\n", "pkg/m.py": "def f():\n    return 1\n" });
  assert.deepEqual(unused, []);
});

test("ts: unused named, default and namespace imports are reported; type-only uses, JSX uses and side-effect imports are not", async t => {
  const unused = await unusedOf(t, {
    "a.tsx": "import React from 'react';\nimport { A, B } from './b';\nimport * as ns from './c';\nimport type { T } from './t';\nimport './side.css';\nexport const X = (p: T) => <A/>;\n",
  });
  assert.deepEqual(unused.map(u => [u.file, u.name]), [["a.tsx", "B"], ["a.tsx", "ns"]]);
});

test("python: names used only in string annotations count as used", async t => {
  const unused = await unusedOf(t, { "a.py": "from typing import TYPE_CHECKING, Optional\nif TYPE_CHECKING:\n    from m import Y, W, Z, V\n\ndef f(a: \"Y\") -> Optional[\"W[int]\"]:\n    x: \"Z\" = None\n    return x\n" });
  assert.deepEqual(unused.map(u => u.name), ["V"]);
});

test("python: __all__ extended by +=, + and .extend counts as using the listed names", async t => {
  const unused = await unusedOf(t, { "a.py": "from m import a, b, c, d, e\n__all__ = ['a'] + ['b']\n__all__ += ['c']\n__all__.extend(['d'])\n" });
  assert.deepEqual(unused.map(u => u.name), ["e"]);
});

test("python: a string annotation in one file does not break later files or return annotations", async t => {
  const system = "/usr/bin/python3";
  if (!require("node:fs").existsSync(system)) return t.skip("no system python3");
  const root = await fixture(t, {
    "a.py": "def f(x: \"Y\") -> int:\n    return 1\n\ndef g() -> str:\n    return ''\n",
    "b.py": "def h() -> int:\n    return 2\n",
    "c.py": "def k(z: \"Q\") -> int:\n    return 3\n",
  });
  const graph = await augment(root, await analyze(root), { python: system });
  const labels = graph.nodes.filter(n => n.kind === "function").map(n => n.label).sort();
  assert.deepEqual(labels, ["f", "g", "h", "k"]);
  assert.equal(graph.coverage.pythonFiles, 3);
  assert.ok(!graph.warnings.some(w => /did not finish|not analysed/i.test(w)), graph.warnings.join("|"));
  const facts = await require("../src/engine/facts.cjs").collectFacts(root, { python: system });
  assert.deepEqual([...facts.files.keys()].sort(), ["a.py", "b.py", "c.py"]);
  assert.ok(!facts.notAnalysed.some(n => /^not analysed/.test(n.reason)));
});
