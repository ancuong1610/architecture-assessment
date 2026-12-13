"use strict";

const assert = require("node:assert/strict");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { analyze } = require("../src/analyze.cjs");
const { augment } = require("../src/polyglot.cjs");

test("the Python collector records response model, status, operation id, error codes, parameters and model fields", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "polyglot-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "app"), { recursive: true });
  await writeFile(path.join(root, "app/main.py"), [
    "from dataclasses import dataclass",
    "from typing import Annotated",
    "from fastapi import APIRouter, Depends, FastAPI, Query, status",
    "from pydantic import BaseModel",
    "",
    "class Item(BaseModel):",
    "    name: str",
    "    count: int | None = None",
    "",
    "@dataclass",
    "class Point:",
    "    x: int",
    "    y: int = 0",
    "",
    "def get_repo(): ...",
    "Repo = Annotated[object, Depends(get_repo)]",
    "router = APIRouter(prefix='/items')",
    "",
    "@router.post('/{item_id}', response_model=Item, status_code=status.HTTP_201_CREATED,",
    "             operation_id='createItem', responses={404: {}, 422: {}})",
    "def create(item_id: str, body: Item, repo: Repo, db: object = Depends(get_repo), q: int = 1) -> Item:",
    "    return body",
    "",
    "app = FastAPI()",
    "app.include_router(router)",
    ""
  ].join("\n"));
  const graph = await augment(root, await analyze(root));
  const { endpoints, models, aliases } = graph.pythonApi;
  const [endpoint] = endpoints;
  assert.equal(endpoint.route, "/items/{item_id}");
  assert.deepEqual([endpoint.responseModel, endpoint.statusCode, endpoint.operationId, endpoint.responseKeys, endpoint.returns],
    ["Item", 201, "createItem", [404, 422], "Item"]);
  assert.deepEqual(endpoint.params.map(p => [p.name, p.type, p.injected]),
    [["item_id", "str", false], ["body", "Item", false], ["repo", "Repo", false], ["db", "object", true], ["q", "int", false]]);
  assert.equal(aliases.find(a => a.name === "Repo").injected, true);
  assert.deepEqual(models.map(m => m.label).sort(), ["Item", "Point"]);
  assert.deepEqual(models.find(m => m.label === "Item").fields, [{ name: "name", type: "str" }, { name: "count", type: "int | None" }]);
  assert.deepEqual(models.find(m => m.label === "Point").decorators, ["dataclass"]);
  assert.equal(Object.keys(graph).includes("pythonApi"), false);
});

test('a script file is parsed once for its unused imports, imported names and references', () => {
  const { scriptFileFacts } = require('../src/polyglot.cjs');
  const ts = require('typescript');
  let parses = 0;
  const parse = (name, body) => { parses++; return ts.createSourceFile(name, body, ts.ScriptTarget.Latest, true); };
  const facts = scriptFileFacts('a.ts', 'import { b, unused } from "./b";\nexport default function main() { return b(); }\nconst table = ["byName"];\n', parse);
  assert.equal(parses, 1);
  assert.deepEqual(facts.unusedImports.map(item => item.name), ['unused']);
  assert.deepEqual(facts.importedNames.map(item => item.name), ['b', 'unused']);
  assert.ok(facts.references.names.includes('b') && facts.references.names.includes('byName'));
  assert.equal(facts.references.defaultExport, 'main');
});
