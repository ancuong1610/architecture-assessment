"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, mkdir, rm, symlink, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { analyze } = require("../src/analyze.cjs");

async function fixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "asaa-analysis-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const absolute = path.join(root, name);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  }
  return root;
}

test("drills into symbols and resolves imports and calls with locations", async (t) => {
  const root = await fixture(t, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@api/*": ["./src/backend/*"] } } }),
    "src/frontend/Login.tsx": [
      'import { Auth } from "@api/auth";',
      "export const SignIn = (username: string) => new Auth().login(username);",
    ].join("\n"),
    "src/backend/auth.ts": [
      "function normalize(user: string) { return user.toLowerCase(); }",
      "export class Auth {",
      "  login(user: string) { return normalize(user); }",
      "}",
    ].join("\n"),
    "src/backend/sameName.ts": "export function normalize(user: string) { return user; }",
    "notes.md": "Docs are data.",
  });
  const graph = await analyze(root);
  assert.equal(graph.coverage.filesAnalyzed, 3);
  assert.deepEqual(graph.coverage.languages, ["TypeScript"]);
  assert.deepEqual(await analyze(root), graph);

  const find = (label, file) => graph.nodes.find((node) => node.label === label && node.file === file);
  const login = find("login", "src/backend/auth.ts");
  const auth = find("Auth", "src/backend/auth.ts");
  const client = find("SignIn", "src/frontend/Login.tsx");
  const normalize = find("normalize", "src/backend/auth.ts");
  assert.equal(login.parent, auth.id);
  assert.equal(login.kind, "method");
  assert.equal(client.kind, "function");
  assert.match(client.signature, /username: string/);
  assert.equal(find("Login.tsx", "src/frontend/Login.tsx").parent, "component:src/frontend");
  assert.ok(graph.edges.some((edge) => edge.kind === "call" && edge.source === client.id &&
    edge.target === login.id && edge.file === client.file && edge.line === 2));
  assert.ok(graph.edges.some((edge) => edge.kind === "call" && edge.source === login.id &&
    edge.target === normalize.id && edge.file === login.file && edge.line === 3));
  assert.ok(graph.edges.some((edge) => edge.kind === "import" &&
    edge.source === "file:src/frontend/Login.tsx" && edge.target === "file:src/backend/auth.ts" && edge.line === 1));
});

test("uses nonignored Git files and refuses symlinked sources", async (t) => {
  const root = await fixture(t, {
    ".gitignore": "ignored.ts\n",
    "entry.mts": 'export { read } from "./linked.mts";\n',
    "ignored.ts": "export const ignored = true;",
    "node_modules/third-party/index.ts": "export const external = true;",
  });
  const outside = await fixture(t, { "secrets.mts": "export const read = () => 42;" });
  await symlink(path.join(outside, "secrets.mts"), path.join(root, "linked.mts"));
  execFileSync("git", ["init", "--template="], { cwd: root, stdio: "ignore" });
  const graph = await analyze(root);
  assert.deepEqual(graph.nodes.map((node) => node.file), ["entry.mts"]);
  assert.equal(graph.coverage.filesSkipped, 1);
  assert.equal(graph.coverage.unresolvedImports, 1);
  assert.deepEqual(graph.edges, []);
});

test("works in a subdirectory of a Git repository", async (t) => {
  const root = await fixture(t, {
    "application/entry.js": 'const load = () => import("./stuff.js");',
    "application/stuff.js": "export function load() {}",
    "other/module.js": "export const code = 1;",
  });
  execFileSync("git", ["init", "--template="], { cwd: root, stdio: "ignore" });
  const graph = await analyze(path.join(root, "application"));
  assert.equal(graph.coverage.filesAnalyzed, 2);
  assert.equal(graph.nodes.some((node) => node.file === "other/module.js"), false);
  assert.ok(graph.edges.some((edge) => edge.kind === "import" && edge.target === "file:stuff.js"));
});

test("resolves CommonJS exports and ignores shadowed require as an import", async (t) => {
  const root = await fixture(t, {
    "app.cjs": [
      'const { work } = require("./work.cjs");',
      "exports.app = () => work(4);",
      'function loader(require) { return require("./work.cjs"); }',
    ].join("\n"),
    "work.cjs": "module.exports.work = function work(x) { return x; };",
  });
  const graph = await analyze(root);
  const app = graph.nodes.find((node) => node.label === "app");
  const work = graph.nodes.find((node) => node.label === "work");
  assert.equal(app.kind, "function");
  assert.deepEqual(graph.edges.filter((edge) => edge.kind === "import"), [
    { kind: "import", source: "file:app.cjs", target: "file:work.cjs", file: "app.cjs", line: 1 },
  ]);
  assert.ok(graph.edges.some((edge) => edge.kind === "call" && edge.source === app.id && edge.target === work.id));
});

test("shows empty language coverage and oversized candidate count", async (t) => {
  const root = await fixture(t, {
    "README.md": "No code",
    "generated.ts": "x".repeat(760_000),
  });
  const graph = await analyze(root);
  assert.deepEqual(graph.nodes, []);
  assert.equal(graph.coverage.filesAnalyzed, 0);
  assert.equal(graph.coverage.filesSkipped, 1);
  assert.equal(graph.coverage.truncated, true);
  assert.ok(graph.warnings.some((warning) => warning.includes("No supported")));
});

test("resolves a dynamic import whose specifier is a template literal without substitutions", async (t) => {
  const root = await fixture(t, {
    "entry.ts": "export const load = () => import(`./feature.ts`);\nexport const other = (name: string) => import(`./${name}.ts`);",
    "feature.ts": "export const feature = 1;",
  });
  const graph = await analyze(root);
  assert.ok(graph.edges.some((edge) => edge.kind === "import" && edge.source === "file:entry.ts" && edge.target === "file:feature.ts"));
  assert.equal(graph.coverage.unresolvedImports, 1);
});
