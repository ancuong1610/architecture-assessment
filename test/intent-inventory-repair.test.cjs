"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { repositoryFiles } = require("../src/analyze.cjs");

test("repositoryFiles reports an external symlink without resolving its target", async (t) => {
  const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "inventory-repair-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, "repo");
  fs.mkdirSync(path.join(root, "ci"), { recursive: true });
  fs.writeFileSync(path.join(fixture, "external.txt"), "external evidence");
  fs.writeFileSync(path.join(root, "regular.txt"), "local evidence");
  const link = path.join(root, "ci/link");
  fs.symlinkSync(path.join(fixture, "external.txt"), link);
  execFileSync("git", ["init", "--quiet", root]);
  const resolved = [];
  const original = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, "native", (name, ...args) => {
    resolved.push(String(name));
    return original(name, ...args);
  });
  const files = await repositoryFiles(root);
  assert.equal(resolved.includes(link), false, "inventory must not resolve a symlink target");
  assert.deepEqual([...files], ["regular.txt"]);
  assert.deepEqual(files.evidenceInventory.symlinks, ["ci/link"]);
});
