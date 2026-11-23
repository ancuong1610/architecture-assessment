"use strict";

const fs = require("node:fs/promises");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require("node:fs").constants;
const { createHash } = require("node:crypto");
const { posix } = require("node:path");
const ts = require("typescript");
const { localFile, localPath, localStat } = require("./snapshot.cjs");
const { interpreter, pythonJson } = require("./polyglot.cjs");

const OPERATIONS = new Set(["declares_dependency", "contains", "not_contains", "tested_by"]);
const PACKAGE_NAME = /^(@[a-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const DEPENDENCY_GROUPS = new Set(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]);
const MANIFEST = /^(?:package\.json|pyproject\.toml|requirements[^/]*\.txt)$/;
const MAX_BYTES = 1_048_576;
const MAX_FILES = 5000;
// Darwin's sys/fcntl.h defines O_NOFOLLOW_ANY, which replaces O_NOFOLLOW.
const NOFOLLOW = process.platform === "darwin" ? 0x20000000 : O_NOFOLLOW;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function verdict(value, evidence = [], reason = null) {
  return { value, reason, evidence };
}

function incomplete(gaps) {
  return verdict("unchecked", [...new Set(gaps)], "incomplete evidence");
}

function testOperand(operand) {
  const separator = operand.indexOf("::");
  return separator < 0
    ? { file: operand }
    : { file: operand.slice(0, separator), name: operand.slice(separator + 2) };
}

function textOperands({ op, args }) {
  return op === "tested_by" && typeof args[1] === "string" ? [args[0], testOperand(args[1]).file] : args.slice(0, 1);
}

function operandResolver(files, { symlinks = [], truncated, unavailable } = {}) {
  if (truncated || unavailable) return operand => ({ operand });
  const paths = new Set();
  const directories = new Set();
  const basenames = new Map();
  const packages = new Map();
  const initDirectories = [];
  function add(index, name, path) {
    if (!index.has(name)) index.set(name, []);
    index.get(name).push(path);
  }
  for (const file of [...new Set([...files, ...symlinks])].sort()) {
    if (file.split("/").includes("node_modules")) continue;
    paths.add(file);
    add(basenames, posix.basename(file), file);
    for (let slash = file.lastIndexOf("/"); slash > 0; slash = file.lastIndexOf("/", slash - 1)) {
      const directory = file.slice(0, slash + 1);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
    if (file.endsWith("/__init__.py")) initDirectories.push(posix.dirname(file));
  }
  // Only a top-level import package under a source root (src/, lib/, or a folder with Python project
  // metadata) makes a package-relative path unambiguous. A package moved under another folder
  // (infra/repo_utils) must stay a drift, not be resolved away.
  const sourceRoot = parent => ["src", "lib"].includes(posix.basename(parent)) ||
    ["pyproject.toml", "setup.py", "setup.cfg"].some(name => paths.has(parent + "/" + name));
  // Every same-named package counts toward ambiguity; only one under a source root may be resolved to.
  const eligible = new Set();
  for (const directory of initDirectories) {
    add(packages, posix.basename(directory), directory);
    const parent = posix.dirname(directory);
    if (parent !== "." && !paths.has(parent + "/__init__.py") && sourceRoot(parent)) eligible.add(directory);
  }
  const links = new Set(symlinks);
  const exists = path => path.endsWith("/")
    ? directories.has(path) || links.has(path.slice(0, -1)) : paths.has(path);
  const isExact = path => {
    if (exists(path)) return true;
    if (!links.size) return false;
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
      if (links.has(path.slice(0, end))) return true;
    }
    return false;
  };
  return (operand, separator) => {
    const candidates = [operand];
    if (separator === "::") {
      candidates[0] = testOperand(operand).file;
    } else if (separator === "#" && !operand.endsWith("/")) {
      for (let index = operand.lastIndexOf("#"); index > 0; index = operand.lastIndexOf("#", index - 1)) {
        candidates.push(operand.slice(0, index));
      }
    }
    if (candidates.some(isExact)) return { operand };
    let hint;
    for (const path of candidates) {
      if (!localPath(path.replace(/\/$/, ""))) continue;
      const suffix = operand.slice(path.length);
      const slash = path.indexOf("/");
      if (slash < 0) {
        const matches = basenames.get(path) ?? [];
        if (matches.length === 1 && localPath(matches[0])) {
          return { operand: matches[0] + suffix, reason: `resolved bare name ${path} -> ${matches[0]}` };
        }
        if (matches.length > 1) hint = "ambiguous bare name: " + matches.slice(0, 3).join(", ");
      } else {
        const name = path.slice(0, slash);
        const matches = packages.get(name) ?? [];
        if (matches.length !== 1) continue;
        const [directory] = matches;
        if (!eligible.has(directory)) continue;
        const replacement = directory + path.slice(slash);
        if (localPath(replacement.replace(/\/$/, "")) && exists(replacement)) {
          return { operand: replacement + suffix, reason: `resolved package path ${name} -> ${directory}` };
        }
      }
    }
    return { operand, hint };
  };
}

function validOperands(op, [operand, arg]) {
  if (!localPath(operand.replace(/\/$/, ""))) return false;
  if (op === "declares_dependency") return PACKAGE_NAME.test(arg);
  if (op === "tested_by") {
    const { file, name } = testOperand(arg);
    return localPath(file) && name !== "";
  }
  const length = [...arg].length;
  return length >= 2 && length <= 200;
}

function textInventory(repositoryFiles) {
  const inventory = repositoryFiles.evidenceInventory;
  const symlinks = (inventory?.symlinks ?? []).filter(file => !file.split("/").includes("node_modules"));
  const candidates = [...new Set([...(inventory?.paths ?? repositoryFiles), ...symlinks])].filter(file =>
    !file.split("/").includes("node_modules")).sort();
  const files = candidates.filter(localPath);
  return {
    files,
    paths: new Set(files),
    unsupported: candidates.filter(file => !localPath(file)),
    regular: inventory ? new Set(repositoryFiles) : undefined,
    symlinks,
    truncated: inventory?.truncated,
    unavailable: inventory && !inventory.git
  };
}

async function inspect(root, file) {
  try {
    const stat = await localStat(root, file);
    if (!stat) return {};
    if (stat.isSymbolicLink()) return { gap: file + ": symlink" };
    if (!stat.isFile()) return { gap: file + ": not a regular file" };
    const absolute = await localFile(root, file);
    return absolute ? { absolute, stat } : { gap: file + ": unreadable" };
  } catch {
    return { gap: file + ": unreadable" };
  }
}

async function scope(root, inventory, operand, selects) {
  const directory = operand.endsWith("/");
  const file = directory ? operand.slice(0, -1) : operand;
  const candidates = directory ? inventory.files.filter(path => path.startsWith(operand)) :
    inventory.paths.has(file) ? [file] : [];
  const gaps = directory ? inventory.unsupported.filter(path => path.startsWith(operand))
    .map(path => path + ": unsupported path") : [];
  const files = directory && selects ? candidates.filter(selects) : candidates;
  let otherFilesPresent = false;
  if (files !== candidates) {
    for (const candidate of candidates) {
      if (selects(candidate)) continue;
      if (inventory.regular?.has(candidate)) {
        otherFilesPresent = true;
        continue;
      }
      const entry = await inspect(root, candidate);
      if (entry.gap) gaps.push(entry.gap);
      if (entry.absolute) otherFilesPresent = true;
    }
  }
  if (files.length > MAX_FILES) gaps.push("scope truncated");
  // A listed symlink can stand in for the requested directory or one of its parents.
  for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
    const parent = file.slice(0, end);
    if (parent === file && !directory && files.length) continue;
    if (!inventory.paths.has(parent) || inventory.regular?.has(parent)) continue;
    const { gap } = await inspect(root, parent);
    if (gap?.endsWith(": symlink")) gaps.push(gap);
  }
  return { files: files.slice(0, MAX_FILES), gaps, otherFilesPresent };
}

async function missingOperand(root, inventory, operand, present, gaps) {
  if (present || gaps.length) return false;
  if (!inventory.truncated) return true;
  const file = operand.replace(/\/$/, "");
  if (file.split("/").includes("node_modules")) return true;
  try {
    return !await localStat(root, file);
  } catch {
    return false;
  }
}

async function readText(root, { absolute, stat: inspected }, file, includeBytes = false) {
  try {
    const handle = await fs.open(absolute, O_RDONLY | NOFOLLOW | O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return { gap: file + ": not a regular file" };
      // O_NOFOLLOW covers the last component. Verify the opened inode against the
      // safely inspected path before reading, in case an ancestor was replaced.
      if (stat.dev !== inspected.dev || stat.ino !== inspected.ino || !await localFile(root, file)) {
        return { gap: file + ": changed while opening" };
      }
      if (stat.size > MAX_BYTES) return { gap: file + ": too large" };
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_BYTES) return { gap: file + ": too large" };
      if (offset !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) {
        return { gap: file + ": changed while reading" };
      }
      try {
        const bytes = buffer.subarray(0, offset);
        return { text: utf8.decode(bytes), bytes: includeBytes ? bytes : undefined };
      } catch {
        return { gap: file + ": not text" };
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { gap: file + (error.code === "ELOOP" ? ": symlink" : ": unreadable") };
  }
}

function packageDependencies(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError("Expected a package object");
  // JSON.parse determines membership. The syntax tree supplies exact key locations.
  const source = ts.parseJsonText("package.json", text);
  const objects = source.statements[0].expression.properties;
  const dependencies = [];
  let malformed = false;
  for (const group of DEPENDENCY_GROUPS) {
    if (!Object.hasOwn(parsed, group)) continue;
    const entries = parsed[group];
    if (!entries || typeof entries !== "object" || Array.isArray(entries) ||
        Object.values(entries).some(value => typeof value !== "string")) {
      malformed = true;
      continue;
    }
    const object = objects.findLast(property => property.name.text === group).initializer;
    const lines = new Map(object.properties.map(({ name }) =>
      [name.text, source.getLineAndCharacterOfPosition(name.getStart(source)).line + 1]));
    for (const name of Object.keys(entries)) dependencies.push({ name, line: lines.get(name) });
  }
  return { dependencies: dependencies.sort((left, right) => left.line - right.line), malformed };
}
// Keep TOML source locations at the value and key, where dependency evidence is reported.
function parseIntentToml(source) {
  const text = source.replace(/\r\n/g, '\n');
  let offset = 0;
  let line = 1;
  const root = { entries: new Map(), kind: 'table' };
  let table = root;
  const peek = () => text[offset];
  function fail() {
    throw new SyntaxError(`Invalid or unsupported TOML on line ${line}`);
  }
  function take() {
    const character = text[offset++];
    if (character === '\n') line++;
    return character;
  }
  function expect(character) {
    if (peek() !== character) fail();
    take();
  }
  function skip(multiline = false) {
    while (offset < text.length) {
      if (peek() === ' ' || peek() === '\t' || (multiline && peek() === '\n')) {
        take();
      } else if (multiline && peek() === '#') {
        while (offset < text.length && peek() !== '\n') {
          if (/[\x00-\x08\x0B-\x1F\x7F]/.test(take())) fail();
        }
      } else {
        break;
      }
    }
  }
  function string(allowMultiline) {
    const quote = take();
    const triple = allowMultiline && text.startsWith(quote.repeat(2), offset);
    if (triple) {
      offset += 2;
      if (peek() === '\n') take();
    }
    let result = '';
    while (offset < text.length) {
      const character = take();
      if (character === quote) {
        if (!triple) return result;
        if (text.startsWith(quote.repeat(2), offset)) {
          offset += 2;
          for (let count = 0; count < 2 && peek() === quote; count++) result += take();
          return result;
        }
      }
      if (/[\x00-\x08\x0B-\x1F\x7F]/.test(character) || (!triple && character === '\n')) fail();
      if (character !== '\\' || quote === "'") {
        result += character;
        continue;
      }
      if (triple && /^[ \t]*\n/.test(text.slice(offset))) {
        while (/[ \t\n]/.test(peek() || '')) take();
        continue;
      }
      const escape = take();
      const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
      if (Object.hasOwn(simple, escape)) {
        result += simple[escape];
      } else if (escape === 'u' || escape === 'U') {
        const length = escape === 'u' ? 4 : 8;
        const hex = text.slice(offset, offset + length);
        if (hex.length !== length || /[^\da-f]/i.test(hex)) fail();
        const point = Number.parseInt(hex, 16);
        if (point > 0x10FFFF || (point >= 0xD800 && point <= 0xDFFF)) fail();
        result += String.fromCodePoint(point);
        offset += length;
      } else {
        fail();
      }
    }
    fail();
  }
  function key() {
    const parts = [];
    do {
      if (parts.length > 0) take();
      skip();
      const keyLine = line;
      let name;
      if (peek() === '"' || peek() === "'") {
        name = string(false);
      } else {
        const match = /^[A-Za-z0-9_-]+/.exec(text.slice(offset));
        if (!match) fail();
        name = match[0];
        offset += name.length;
      }
      parts.push({ name, line: keyLine });
      skip();
    } while (peek() === '.');
    return parts;
  }
  function branch(parent, part, kind) {
    const existing = parent.entries.get(part.name);
    if (existing) {
      if (!['implicit', 'table', 'dotted'].includes(existing.kind)) fail();
      if (kind === 'dotted' && existing.kind === 'table') fail();
      if (kind === 'dotted' && existing.kind === 'implicit') existing.kind = 'dotted';
      return existing;
    }
    const node = { entries: new Map(), kind, keyLine: part.line };
    parent.entries.set(part.name, node);
    return node;
  }
  function assign(parent, parts, value) {
    for (const part of parts.slice(0, -1)) parent = branch(parent, part, 'dotted');
    const final = parts.at(-1);
    if (parent.entries.has(final.name)) fail();
    parent.entries.set(final.name, { ...value, keyLine: final.line });
  }
  function value(depth = 0, multiline = true) {
    if (depth > 100) fail();
    skip();
    const valueLine = line;
    if (peek() === '"' || peek() === "'") return { kind: 'string', text: string(multiline), line: valueLine };
    if (peek() === '[') {
      take();
      const items = [];
      skip(true);
      while (peek() !== ']') {
        items.push(value(depth + 1));
        skip(true);
        if (peek() === ']') break;
        expect(',');
        skip(true);
      }
      take();
      return { kind: 'array', items, line: valueLine };
    }
    if (peek() === '{') {
      take();
      const node = { kind: 'inline', entries: new Map(), line: valueLine };
      skip();
      if (peek() !== '}') {
        while (true) {
          const parts = key();
          expect('=');
          assign(node, parts, value(depth + 1, false));
          skip();
          if (peek() === '}') break;
          expect(',');
        }
      }
      take();
      return node;
    }
    const start = offset;
    while (offset < text.length && !/[\n#,\]}]/.test(peek())) take();
    const scalar = text.slice(start, offset).replace(/[ \t]+$/, '');
    const number = /^[+-]?(?:inf|nan|(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)$/;
    const baseInteger = /^0(?:x[\da-fA-F](?:_?[\da-fA-F])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/;
    const dateTime = /^(?:(\d{4})-(\d{2})-(\d{2})(?:[Tt ]([0-2]\d):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?|(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?)$/;
    const date = dateTime.exec(scalar);
    if (date?.[1]) {
      const month = Number(date[2]);
      const day = Number(date[3]);
      const year = Number(date[1]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (year < 1 || !days[month - 1] || day < 1 || day > days[month - 1] || Number(date[4]) > 23) fail();
    }
    if (scalar !== 'true' && scalar !== 'false' && !number.test(scalar) && !baseInteger.test(scalar) && !date) fail();
    return { kind: 'scalar', line: valueLine };
  }

  skip(true);
  while (offset < text.length) {
    if (peek() === '[') {
      take();
      const array = peek() === '[';
      if (array) take();
      const parts = key();
      expect(']');
      if (array) expect(']');
      table = root;
      for (const part of parts.slice(0, -1)) {
        const existing = table.entries.get(part.name);
        table = existing?.kind === 'table-array' ? existing.items.at(-1) : branch(table, part, 'implicit');
      }
      const final = parts.at(-1);
      if (array) {
        if (!table.entries.has(final.name)) table.entries.set(final.name, { kind: 'table-array', items: [] });
        const tables = table.entries.get(final.name);
        if (tables.kind !== 'table-array') fail();
        table = { kind: 'table', entries: new Map() };
        tables.items.push(table);
      } else {
        table = branch(table, final, 'implicit');
        if (table.kind !== 'implicit') fail();
        table.kind = 'table';
      }
    } else {
      const parts = key();
      expect('=');
      assign(table, parts, value());
    }
    skip();
    if (peek() && peek() !== '\n' && peek() !== '#') fail();
    skip(true);
  }
  return root;
}

function leadingPythonName(requirement) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(requirement.trim())?.[0];
}

function tomlDependencies(root) {
  const dependencies = [];
  const get = (node, ...keys) => keys.reduce((current, key) => current?.entries?.get(key), node);
  function entries(node) {
    if (!node) return [];
    if (!node.entries) throw new SyntaxError('Expected a TOML dependency table');
    return node.entries;
  }
  function requirements(node, allowInclude = false) {
    if (!node) return;
    if (node.kind !== 'array') throw new SyntaxError('Expected a TOML dependency array');
    for (const item of node.items) {
      if (allowInclude && item.entries?.size === 1 &&
          item.entries.get('include-group')?.kind === 'string') continue;
      if (item.kind !== 'string') throw new SyntaxError('Expected a TOML dependency string');
      const name = leadingPythonName(item.text);
      if (name) dependencies.push({ name, line: item.line });
    }
  }
  function poetry(node) {
    for (const [name, declaration] of entries(node)) {
      dependencies.push({ name, line: declaration.keyLine });
    }
  }
  requirements(get(root, 'project', 'dependencies'));
  for (const [, node] of entries(get(root, 'project', 'optional-dependencies'))) requirements(node);
  const poetryConfig = get(root, 'tool', 'poetry');
  poetry(get(poetryConfig, 'dependencies'));
  for (const [, group] of entries(get(poetryConfig, 'group'))) poetry(get(group, 'dependencies'));
  for (const [, node] of entries(get(root, 'dependency-groups'))) requirements(node, true);
  return dependencies;
}

const TOML_INSPECTOR = `
import json, sys, tomllib

document = tomllib.loads(json.load(sys.stdin), parse_float=lambda value: None)
json.dump(document, sys.stdout, default=lambda value: None)
`;

function tomlNode(value) {
  if (typeof value === "string") return { kind: "string", text: value };
  if (Array.isArray(value)) return { kind: "array", items: value.map(tomlNode) };
  if (!value || typeof value !== "object") return { kind: "scalar" };
  return { entries: new Map(Object.entries(value).map(([key, item]) => [key, tomlNode(item)])) };
}

async function pyprojectDependencies(source, getPython) {
  const { binary } = await getPython(11);
  if (!binary) return tomlDependencies(parseIntentToml(source)).sort((left, right) => left.line - right.line);

  const dependencies = tomlDependencies(tomlNode(await pythonJson(binary, TOML_INSPECTOR, source)));
  if (!dependencies.length) return dependencies;
  // tomllib determines validity and membership. The local parser supplies source lines.
  const lines = new Map();
  try {
    for (const { name, line } of tomlDependencies(parseIntentToml(source))) {
      lines.set(name, Math.min(line, lines.get(name) ?? Infinity));
    }
  } catch {
    // A valid TOML form outside the local parser's grammar still has file-level evidence.
  }
  return dependencies.map(({ name }) => ({ name, line: lines.get(name) }))
    .sort((left, right) => (left.line ?? Infinity) - (right.line ?? Infinity));
}

async function manifestDependencies(file, text, getPython) {
  const manifest = posix.basename(file);
  if (manifest === "package.json") return packageDependencies(text);
  if (manifest === "pyproject.toml") return { dependencies: await pyprojectDependencies(text, getPython) };
  const dependencies = [];
  for (const [index, raw] of text.split(/\r\n?|\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.endsWith("\\")) throw new SyntaxError("Unexpected requirement continuation");
    if (line.startsWith("-")) continue;
    const name = leadingPythonName(line);
    if (!name) throw new SyntaxError("Expected a requirement name");
    dependencies.push({ name, line: index + 1 });
  }
  return { dependencies };
}

function fold(value) {
  // Final sigma and medial sigma are the same letter for a caseless search.
  return value.normalize("NFC").toLocaleLowerCase("und").replaceAll("ς", "σ");
}

function ciScope(operand) {
  return operand.startsWith(".github/workflows/") || operand.startsWith(".circleci/") ||
    operand === ".gitlab-ci.yml" || operand === "azure-pipelines.yml";
}

function unquoteWorkflowCommand(value) {
  if (/^"(?:\\.|[^"\\])*"$/.test(value)) return value.slice(1, -1).replaceAll('\\"', '"');
  if (/^'(?:''|[^'])*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function nonRootWorkflowLines(lines, indents) {
  const excluded = new Set();
  for (const [index, line] of lines.entries()) {
    const setting = /^(\s*)(-\s+)?(?:working-directory|workingDirectory|working_directory):\s*(.*?)\s*(?:\s+#.*)?$/.exec(line);
    if (!setting || excluded.has(index)) continue;
    const directory = unquoteWorkflowCommand(setting[3]);
    if (/^(?:\.|\.\/|\$\{\{\s*github\.workspace\s*\}\}\/?|\$\(Build\.SourcesDirectory\)\/?)?$/.test(directory)) continue;

    // The option belongs to its YAML mapping, which may start on a list item.
    const indent = setting[1].length + (setting[2]?.length ?? 0);
    if (!setting[2]) {
      for (let start = index - 1; start >= 0; start--) {
        if (!lines[start].trim()) continue;
        if (indents[start] < indent) {
          const marker = /^\s*-\s+/.exec(lines[start]);
          if (marker?.[0].length === indent) excluded.add(start);
          break;
        }
        excluded.add(start);
      }
    }
    for (let end = index; end < lines.length; end++) {
      if (!lines[end].trim()) continue;
      if (end !== index && indents[end] < indent) break;
      excluded.add(end);
    }
  }
  return excluded;
}

function workflowScripts(file, lines) {
  const scripts = [];
  const scriptKeys = new Set(["run", "script", "before_script", "after_script", "command", "commands"]);
  const managerCommands = new Set(["add", "audit", "config", "dlx", "exec", "help", "init", "install", "link",
    "list", "outdated", "publish", "remove", "run", "unlink", "update", "upgrade", "why", "workspace", "workspaces"]);
  const invocation = /^\s*(npm|yarn|pnpm|bun)\s+(?:(run-script|run)\s+)?(?:"([^"]+)"|'([^']+)'|([\w.:-]+))(?=$|\s)/;
  // Keep quoted strings together when looking for shell command separators.
  const shellParts = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^"'\\;&|#]|(?<=[^\s;&|])#)+|#.*$/g;
  const indents = lines.map(line => line.length - line.trimStart().length);
  const nonRoot = nonRootWorkflowLines(lines, indents);
  const yaml = /\.ya?ml$/i.test(file);
  let block;
  for (let index = 0; index < lines.length; index++) {
    let shell = lines[index].trim();
    if (!shell || shell.startsWith("#") || nonRoot.has(index)) continue;
    const line = index + 1;
    const indent = indents[index];
    const listMarker = /^-\s+/.exec(shell)?.[0] ?? "";
    let commands;
    if (block && (block.sequence ? !listMarker || indent < block.indent : indent <= block.indent)) block = undefined;
    if (block) {
      if (!block.runsCommands || block.changedDirectory) continue;
      if (block.sequence) shell = unquoteWorkflowCommand(shell.slice(listMarker.length));
      if (block.folded) {
        while (indents[index + 1] === indent && lines[index + 1].trim()) {
          shell += " " + lines[++index].trim();
        }
      }
    } else {
      shell = shell.slice(listMarker.length);
      const key = /^([\w-]+):(?:\s+|$)(.*)$/.exec(shell);
      if (!key && yaml) continue;
      if (key) {
        const runsCommands = scriptKeys.has(key[1]);
        shell = key[2];
        if (/^[|>][1-9+-]{0,2}(?:\s*#.*)?$/.test(shell)) {
          block = { indent: indent + listMarker.length, runsCommands, folded: shell.startsWith(">") };
          continue;
        }
        if (!runsCommands) continue;
        if (!shell) {
          block = { indent: indent + listMarker.length, runsCommands, sequence: true };
          continue;
        }
        if (shell.startsWith("[") && shell.endsWith("]")) {
          // Quotes protect commas inside a command in a YAML flow sequence.
          commands = [...shell.slice(1, -1).matchAll(/(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,'"])+/g)]
            .map(([command]) => unquoteWorkflowCommand(command.trim()));
        }
      }
      if (key || listMarker) shell = unquoteWorkflowCommand(shell);
    }
    const names = new Set();
    for (const command of commands ?? [shell]) {
      let changedDirectory = false;
      for (const [part] of command.matchAll(shellParts)) {
        if (part.startsWith("#")) break;
        if (/^\s*cd(?=\s|$)/.test(part) && !/^\s*cd\s+\.\/?\s*$/.test(part)) {
          changedDirectory = true;
          break;
        }
        const match = invocation.exec(part);
        if (!match) continue;
        const [, manager, explicitRun, doubleQuoted, singleQuoted, bare] = match;
        const name = doubleQuoted ?? singleQuoted ?? bare;
        if (explicitRun === "run-script" && manager !== "npm") continue;
        if (!explicitRun && (manager === "bun" || (manager === "npm" && name !== "test") || managerCommands.has(name))) continue;
        names.add(name);
      }
      if (changedDirectory) {
        if (block) block.changedDirectory = true;
        break;
      }
    }
    for (const name of names) scripts.push({ path: file, line, name });
  }
  return scripts;
}

async function packageScriptMatch(root, inventory, scripts, needle) {
  const manifest = "package.json";
  if (!inventory.paths.has(manifest)) return {};
  const entry = await inspect(root, manifest);
  if (!entry.absolute) return entry;
  const { text, gap } = await readText(root, entry, manifest);
  if (gap) return { gap };
  let commands;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError("Expected a package object");
    if (!Object.hasOwn(parsed, "scripts")) return {};
    commands = parsed.scripts;
    if (!commands || typeof commands !== "object" || Array.isArray(commands) ||
        Object.values(commands).some(command => typeof command !== "string")) {
      throw new SyntaxError("Expected a package scripts object");
    }
  } catch {
    return { gap: manifest + ": parse error" };
  }
  for (const { path, line, name } of scripts) {
    if (Object.hasOwn(commands, name) && fold(commands[name]).includes(needle)) {
      return { evidence: `${path}:${line} -> ${manifest} scripts.${name}` };
    }
  }
  return {};
}

function similarDependencyRank(name, query) {
  if (name.slice(name.indexOf("/") + 1) === query.slice(query.indexOf("/") + 1)) return 1;
  if (["-", ".", "_"].some(separator => name.startsWith(query + separator))) return 2;
  return name.includes(query) ? 3 : 0;
}

function compareSimilarDependencies(left, right) {
  return left.rank - right.rank ||
    (left.rank === 1 ? 0 : left.name.length - right.name.length) ||
    Number(left.name.startsWith("@")) - Number(right.name.startsWith("@")) ||
    left.name.localeCompare(right.name, "und");
}

function packageWorkspacePatterns(text) {
  const { workspaces } = JSON.parse(text);
  const patterns = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
  return Array.isArray(patterns) ? patterns : [];
}

const YAML_QUOTED = /^(?:"(?:\\[\s\S]|[^"\\])*"|'(?:''|[^'])*')/;
const YAML_NON_STRING = /^(?:~|null|true|false|[-+]?(?:0x[\da-f]+|0o[0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|\.inf)|\.nan)$/i;
const YAML_ESCAPES = { '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v',
  f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0',
  L: '\u2028', P: '\u2029' };

function yamlFlowSpace(value) {
  return value.replace(/^[ \t\n]*(?:#[^\n]*(?:\n|$)[ \t\n]*)*/, "");
}

function workspaceYamlScalar(source, flow) {
  const quoted = YAML_QUOTED.exec(source);
  if (quoted) return quoted[0];
  const plain = (flow ? /^[^,\[\]{}\n]*/ : /^[^\n]*/).exec(source)[0];
  const comment = plain.search(/[ \t]#/);
  return comment < 0 ? plain : plain.slice(0, comment);
}

function foldYamlBreaks(breaks) {
  const lines = breaks.split("\n").length - 1;
  return lines === 1 ? " " : "\n".repeat(lines - 1);
}

function workspaceYamlString(value) {
  if (YAML_QUOTED.exec(value)?.[0] === value) {
    const body = value.slice(1, -1);
    if (value.startsWith("'")) return body.replace(/''/g, "'")
      .replace(/(?<![ \t])[ \t]*\n(?:[ \t]*\n)*[ \t]*/g, foldYamlBreaks);
    return body.replace(/\\(\n(?:[ \t]*\n)*[ \t]*|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[^\n])|(?<![ \t])[ \t]*\n(?:[ \t]*\n)*[ \t]*/g,
      (token, escape) => {
        if (escape === undefined) return foldYamlBreaks(token);
        if (escape.startsWith("\n")) return "\n".repeat(escape.split("\n").length - 2);
        if (Object.hasOwn(YAML_ESCAPES, escape)) return YAML_ESCAPES[escape];
        if (escape.length > 1 && /^[xuU]/.test(escape)) return String.fromCodePoint(parseInt(escape.slice(1), 16));
        throw new SyntaxError("Invalid YAML escape");
      });
  }
  if (!value || /^[,"'\[\]{}#&*!>|%@`]|^[-?:](?:\s|$)|:(?:\s|$)/.test(value) || YAML_NON_STRING.test(value)) {
    throw new SyntaxError("Expected a workspace pattern string");
  }
  return value;
}

function workspaceYamlBlockList(source, mappingIndent) {
  const patterns = [];
  const endOfLine = /^[ \t]*(?:#[^\n]*)?(?:\n|$)/;
  const blankLines = /^(?:[ \t]*(?:#[^\n]*)?\n)*/;
  let rest = source.replace(blankLines, "");
  const indent = rest.match(/^ */)[0].length;
  if (rest === source || indent < mappingIndent) throw new SyntaxError("Invalid workspace list indentation");
  while (yamlFlowSpace(rest)) {
    const item = /^( *)-[ \t]+/.exec(rest);
    if (!item || item[1].length !== indent) throw new SyntaxError("Invalid workspace block list");
    const body = rest.slice(item[0].length);
    const scalar = workspaceYamlScalar(body, false);
    const end = endOfLine.exec(body.slice(scalar.length));
    if (!end) throw new SyntaxError("Unexpected workspace YAML content");
    patterns.push(workspaceYamlString(scalar.replace(/[ \t]+$/, "")));
    rest = body.slice(scalar.length + end[0].length).replace(blankLines, "");
  }
  if (!patterns.length) throw new SyntaxError("Expected a workspace block list");
  return patterns;
}

function checkIgnoredPnpmValue(value) {
  const plain = value.split(/[ \t]#/, 1)[0].trim();
  if (plain === "" || plain === "{}" || plain === "[]") return;
  if (/["'\[\]{}&*!|>]|^[-?:](?:[ \t]|$)/.test(plain)) {
    throw new SyntaxError("Unsupported inline workspace YAML value");
  }
}

function checkIgnoredPnpmBody(line) {
  const brackets = [];
  let node = "start";
  let end = 0;
  for (; end < line.length; end++) {
    const char = line[end];
    if (char === " " || char === "\t") continue;
    if (char === "#" && /[ \t]/.test(line[end - 1])) break;
    const next = line[end + 1] ?? " ";
    const separated = next === " " || next === "\t";
    const mapping = char === ":" && (separated ||
      (brackets.length && (node === "quoted" || /[,\[\]{}]/.test(next))));
    if (mapping || (brackets.length && char === ",") ||
        (node === "start" && separated && (char === "-" || char === "?"))) {
      node = "start";
      continue;
    }
    if (brackets.length && (char === "]" || char === "}")) {
      if (brackets.pop() !== (char === "]" ? "[" : "{")) throw new SyntaxError("Mismatched workspace YAML brackets");
      node = "plain";
      continue;
    }
    if (node === "start") {
      if (char === "[" || char === "{") {
        brackets.push(char);
        continue;
      }
      if (char === '"' || char === "'") {
        const quoted = YAML_QUOTED.exec(line.slice(end));
        if (!quoted) throw new SyntaxError("Unclosed workspace YAML quote");
        end += quoted[0].length - 1;
        node = "quoted";
        continue;
      }
      if (char === "!" || char === "&") {
        const property = /^[!&][^ \t,\[\]{}]*/.exec(line.slice(end))[0];
        end += property.length - 1;
        continue;
      }
      if ((char === "|" || char === ">") && /^[|>](?:[+-]?[1-9]?|[1-9][+-])(?=[ \t]|$)/.test(line.slice(end))) {
        throw new SyntaxError("Unsupported workspace YAML block scalar");
      }
    }
    // A space inside a plain scalar does not start a new quoted scalar.
    node = "plain";
  }
  const body = line.slice(0, end);
  const count = pattern => (body.match(pattern) ?? []).length;
  // Check the whole line as well as its syntax. Punctuation in a plain or quoted scalar
  // cannot close a flow collection or a quoted value opened elsewhere on the line.
  if (brackets.length || count(/(?<!\\)(?:\\\\)*"/g) % 2 ||
      (body.replace(/''/g, "").match(/'/g) ?? []).length % 2 ||
      count(/\[/g) !== count(/\]/g) || count(/\{/g) !== count(/\}/g)) {
    throw new SyntaxError("Unbalanced workspace YAML body");
  }
}

// Validate ignored keys and their bodies so they cannot hide a top-level packages-looking line.
function pnpmPackagesSection(text) {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/^[ \t]*\{/.test(source.replace(/^(?:[ \t]*(?:#[^\n]*)?\n)*/, ""))) return source;
  const lines = source.split("\n");
  const kept = [];
  let inPackages = false;
  let seen = false;
  for (const line of lines) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) {
      if (inPackages || !/^[ \t]/.test(line)) kept.push(line);
      continue;
    }
    if (/^[ \t]/.test(line)) {
      if (inPackages) kept.push(line);
      else checkIgnoredPnpmBody(line);
      continue;
    }
    const quoted = YAML_QUOTED.exec(line)?.[0];
    const key = quoted ?? /^[A-Za-z_][\w.-]*/.exec(line)?.[0];
    const separator = key && /^[ \t]*:(?=[ \t]|$)/.exec(line.slice(key.length));
    // A column-0 line that is not a mapping key (a list item, a document marker...) stays with
    // the packages section only if it belongs to it; elsewhere it is unsupported structure.
    if (!separator) {
      if (inPackages) { kept.push(line); continue; }
      throw new SyntaxError("Unsupported workspace YAML content");
    }
    if (quoted?.includes("\\")) throw new SyntaxError("Unsupported workspace YAML key escape");
    inPackages = (quoted ? quoted.slice(1, -1) : key) === "packages";
    if (inPackages) {
      if (seen) throw new SyntaxError("Expected a single packages key");
      seen = true;
      kept.push(line);
    } else {
      checkIgnoredPnpmValue(line.slice(key.length + separator[0].length));
    }
  }
  return kept.join("\n");
}

// Accept only a single packages key and consume the entire document before using any patterns.
function pnpmWorkspacePatterns(text) {
  const source = pnpmPackagesSection(text);
  if (/^(?:---|\.\.\.)(?=[ \t]|$)|[\x00-\x08\x0b-\x1f\x7f-\x84\x86-\x9f]/m.test(source)) {
    throw new SyntaxError("Unsupported workspace YAML content");
  }
  const top = yamlFlowSpace(source);
  const flowMapping = top.startsWith("{");
  const mapping = flowMapping ? yamlFlowSpace(top.slice(1)) : top;
  const key = (flowMapping ? /^(?:(?:'packages'|"packages")[ \t]*:|packages[ \t]*:(?=[ \t\n]|$))/ :
    /^(?:packages|'packages'|"packages")[ \t]*:(?=[ \t\n]|$)/).exec(mapping);
  if (!key) throw new SyntaxError("Expected a single packages key");
  const value = mapping.slice(key[0].length);
  let rest = yamlFlowSpace(value);
  if (!flowMapping) {
    const beforeKey = source.slice(0, source.length - top.length).split("\n").at(-1);
    if (beforeKey.includes("\t")) throw new SyntaxError("Invalid workspace YAML indentation");
    if (!rest.startsWith("[")) return workspaceYamlBlockList(value, beforeKey.length);
    const beforeList = value.slice(0, value.length - rest.length).split("\n");
    const listIndent = beforeList.at(-1);
    if (beforeList.length > 1 && (!/^ +$/.test(listIndent) || listIndent.length <= beforeKey.length)) {
      throw new SyntaxError("Invalid workspace list indentation");
    }
  }
  if (!rest.startsWith("[")) throw new SyntaxError("Expected a workspace flow list");
  const patterns = [];
  rest = yamlFlowSpace(rest.slice(1));
  while (!rest.startsWith("]")) {
    const item = workspaceYamlScalar(rest, true);
    if (!item) throw new SyntaxError("Expected a workspace pattern");
    patterns.push(workspaceYamlString(item.replace(/[ \t]+$/, "")));
    rest = yamlFlowSpace(rest.slice(item.length));
    if (rest.startsWith(",")) rest = yamlFlowSpace(rest.slice(1));
    else if (!rest.startsWith("]")) throw new SyntaxError("Expected a workspace pattern separator");
  }
  rest = yamlFlowSpace(rest.slice(1));
  if (flowMapping) {
    if (rest.startsWith(",")) rest = yamlFlowSpace(rest.slice(1));
    if (!rest.startsWith("}")) throw new SyntaxError("Expected the end of the workspace mapping");
    rest = yamlFlowSpace(rest.slice(1));
  }
  if (rest) throw new SyntaxError("Unexpected workspace YAML content");
  return patterns;
}

function workspaceSegment(pattern) {
  const parts = pattern.split(/\*+/);
  if (parts.length === 1) return name => name === pattern;
  const prefix = parts[0], suffix = parts.at(-1);
  const middle = parts.slice(1, -1);
  return name => {
    if (name.startsWith(".") || !name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    let offset = prefix.length;
    for (const literal of middle) {
      const index = name.indexOf(literal, offset);
      if (index < 0) return false;
      offset = index + literal.length;
    }
    return offset <= name.length - suffix.length;
  };
}

function workspaceMatcher(pattern) {
  if (typeof pattern !== "string") throw new SyntaxError("Expected a workspace pattern");
  const exclude = pattern.startsWith("!");
  const path = (exclude ? pattern.slice(1) : pattern).replace(/^\.\//, "").replace(/\/$/, "");
  if (!localPath(path)) throw new SyntaxError("Invalid workspace pattern");
  const parts = path.split("/").map(part => part === "**" ? null : workspaceSegment(part));
  return { exclude, matches(segments) {
    let positions = new Set([0]);
    for (const part of parts) {
      if (part) {
        positions = new Set([...positions].filter(index => index < segments.length && part(segments[index]))
          .map(index => index + 1));
      } else {
        // A globstar can consume zero segments or advance across visible segments.
        for (const index of positions) {
          if (index < segments.length && !segments[index].startsWith(".")) positions.add(index + 1);
        }
      }
      if (!positions.size) return false;
    }
    return positions.has(segments.length);
  } };
}

async function workspaceManifests(root, inventory, rootText, gaps) {
  function readPatterns(file, parse, text) {
    if (text === undefined) return [];
    try {
      return parse(text).map(workspaceMatcher);
    } catch {
      gaps.push(file + ": parse error");
      return [];
    }
  }
  const workspaces = [readPatterns("package.json", packageWorkspacePatterns, rootText)];
  const pnpm = "pnpm-workspace.yaml";
  if (inventory.paths.has(pnpm)) {
    const entry = await inspect(root, pnpm);
    const result = entry.absolute ? await readText(root, entry, pnpm) : entry;
    if (result.gap) gaps.push(result.gap);
    workspaces.push(readPatterns(pnpm, pnpmWorkspacePatterns, result.text));
  }
  const scopes = workspaces.map(matchers => ({
    include: matchers.filter(matcher => !matcher.exclude),
    exclude: matchers.filter(matcher => matcher.exclude),
  })).filter(({ include }) => include.length);
  if (!scopes.length) return [];
  const matchesMember = directory => {
    const segments = directory.split("/");
    return scopes.some(({ include, exclude }) =>
      include.some(matcher => matcher.matches(segments)) && !exclude.some(matcher => matcher.matches(segments)));
  };
  const member = file => file.endsWith("/package.json") && matchesMember(posix.dirname(file));
  const links = new Set(inventory.symlinks);
  for (const file of links) {
    if (matchesMember(file) || member(file)) gaps.push(file + ": symlink");
  }
  for (const file of inventory.unsupported.filter(member)) gaps.push(file + ": unsupported path");
  const files = inventory.files.filter(file => !links.has(file) && member(file));
  if (files.length >= MAX_FILES) gaps.push("scope truncated");
  return files.slice(0, MAX_FILES - 1);
}

async function checkText(root, inventory, op, [operand, arg], getPython) {
  const manifest = op === "declares_dependency";
  const followScripts = !manifest && ciScope(operand);
  const found = op === "not_contains" ? "contradicted" : "holds";
  const supported = file => MANIFEST.test(posix.basename(file));
  const { files, gaps, otherFilesPresent } = await scope(root, inventory, operand, manifest ? supported : undefined);
  const needle = fold(arg);
  const checked = [];
  const similar = new Map();
  const scripts = [];
  let present = otherFilesPresent;
  const workspaceRoot = manifest && operand === "package.json" && files.length > 0;
  for (const file of files) {
    const entry = await inspect(root, file);
    if (entry.gap) gaps.push(entry.gap);
    const readable = entry.absolute && (!manifest || supported(file));
    const result = readable ? await readText(root, entry, file) : {};
    if (workspaceRoot && file === operand && (entry.absolute || entry.gap)) {
      files.push(...await workspaceManifests(root, inventory, result.text, gaps));
    }
    if (!entry.absolute) continue;
    present = true;
    if (!readable) continue;
    if (result.gap) {
      gaps.push(result.gap);
      continue;
    }

    if (manifest) {
      try {
        const normalize = value => value.toLowerCase().replace(/[-_.]+/g, "-");
        const matches = posix.basename(file) === "package.json"
          ? name => name === arg : name => normalize(name) === normalize(arg);
        const { dependencies, malformed } = await manifestDependencies(file, result.text, getPython);
        if (malformed) gaps.push(file + ": parse error");
        const match = dependencies.find(({ name }) => matches(name));
        if (match) return verdict("holds", [match.line === undefined ? file : file + ":" + match.line]);
        for (const { name } of dependencies) {
          const folded = fold(name);
          const rank = similarDependencyRank(folded, needle);
          if (rank && !similar.has(folded)) similar.set(folded, { name, rank });
        }
        if (malformed) continue;
      } catch {
        gaps.push(file + ": parse error");
        continue;
      }
    } else {
      const lines = result.text.split(/\r\n?|\n/);
      const index = lines.findIndex(text => fold(text).includes(needle));
      if (index >= 0) return verdict(found, [file + ":" + (index + 1)]);
      if (followScripts) for (const script of workflowScripts(file, lines)) scripts.push(script);
    }
    if (checked.length < 5) checked.push(file);
  }
  if (await missingOperand(root, inventory, operand, present, gaps)) return verdict("not built", [operand]);
  if (followScripts) {
    const { evidence, gap } = await packageScriptMatch(root, inventory, scripts, needle);
    if (evidence) return verdict(found, [evidence], "via package script");
    if (gap) gaps.push(gap);
  }
  if (inventory.truncated) gaps.unshift("scope truncated");
  if (gaps.length) return incomplete(gaps);
  if (manifest && !checked.length) return verdict("unchecked", [], "no manifest");
  // The same name up to case or scope, or a declared family (prosemirror-*), means the document most
  // likely names this package loosely: report it without a verdict instead of a false mismatch.
  const family = [...similar.values()].some(({ rank }) => rank <= 2);
  const result = family
    ? verdict("unchecked", checked.map(file => "checked: " + file), "exact name not declared; similar packages are")
    : verdict(op === "not_contains" ? "holds" : "contradicted",
      checked.map(file => "checked: " + file), "not found in checked files");
  if (similar.size) {
    const names = [...similar.values()].sort(compareSimilarDependencies).slice(0, 3).map(({ name }) => name);
    result.hints = ["similar declared: " + names.join(", ")];
  }
  return result;
}

const PYTHON_TEST_INSPECTOR = `
import ast, base64, json, sys

encoded, name = json.load(sys.stdin)
module = ast.parse(base64.b64decode(encoded))
scope, separator, method = name.partition("::")
body = module.body
if separator:
    body = [member for node in body if isinstance(node, ast.ClassDef) and node.name == scope
            for member in node.body]
else:
    method = scope
json.dump(any(isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == method
              for node in body), sys.stdout)
`;

async function testName(file, { text, bytes }, name, getPython) {
  if (/\.py$/i.test(file)) {
    const { binary } = await getPython();
    if (!binary) return null;
    return pythonJson(binary, PYTHON_TEST_INSPECTOR, [bytes.toString("base64"), name], 1024);
  }
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) return false;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  if (source.parseDiagnostics?.length) throw new SyntaxError("Invalid test source");
  const pending = [source];
  while (pending.length) {
    const node = pending.pop();
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        ["test", "it", "describe"].includes(node.expression.text)) {
      const [arg] = node.arguments;
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === name) return true;
    }
    ts.forEachChild(node, child => { pending.push(child); });
  }
  return false;
}

async function targetPath(root, operand, inventory) {
  if (inventory.paths.has(operand) || operand.endsWith("/")) return operand;
  if (inventory.truncated && operand.includes("#") && await localStat(root, operand).catch(() => null)) return operand;
  for (let separator = operand.lastIndexOf("#"); separator > 0; separator = operand.lastIndexOf("#", separator - 1)) {
    const file = operand.slice(0, separator);
    if (inventory.paths.has(file) || (inventory.truncated && await localStat(root, file).catch(() => null))) return file;
  }
  return operand;
}

function sameSource(bytes, hash) {
  return typeof hash === "string" && createHash("sha256").update(bytes).digest("hex") === hash;
}

async function checkTest(root, inventory, graph, [target, test], coverageGaps, expand, getPython) {
  const { file, name } = testOperand(test);
  const coverage = graph.coverage ?? {};
  const analyzedFiles = new Set(graph.nodes.filter(node => node.kind === "file").map(node => node.file ?? node.id.slice(5)));
  // Local syntax failures are attributed to individual files in parseFailures.
  const incompleteAnalysis = (coverage.incomplete && !coverage.parseFailures?.length) ||
    graph.origin?.startsWith("CodeBoarding");
  const targetFile = await targetPath(root, target, inventory);
  const symbol = targetFile !== target;
  const testScope = await scope(root, inventory, file);
  const targetScope = await scope(root, inventory, targetFile);
  const targetFiles = [];
  for (const path of targetScope.files) {
    const entry = await inspect(root, path);
    if (entry.absolute) targetFiles.push(path);
    const { gap, bytes } = entry.absolute ? await readText(root, entry, path, symbol) : entry;
    if (gap) targetScope.gaps.push(gap);
    if (bytes && !sameSource(bytes, graph.sourceHashes?.[path])) {
      targetScope.gaps.push(path + ": target symbol file changed since analysis");
    }
  }
  const testFile = testScope.files.length ? await inspect(root, file) : {};
  if (testFile.gap) testScope.gaps.push(testFile.gap);
  const missing = [];
  if (await missingOperand(root, inventory, targetFile, targetFiles.length, targetScope.gaps)) missing.push(target);
  if (await missingOperand(root, inventory, file, testFile.absolute, testScope.gaps)) missing.push(test);
  if (symbol && targetFiles.length && !targetScope.gaps.length && !expand(graph, target, targetFiles)) {
    if (coverage.truncated || incompleteAnalysis || coverage.parseFailures?.includes(targetFile) || !analyzedFiles.has(targetFile)) {
      targetScope.gaps.push(target + ": symbol not verified");
    } else {
      missing.push(target);
    }
  }
  if (missing.length) return verdict("not built", missing);

  const importCoverage = coverageGaps(coverage, file, targetFiles, graph.edges);
  const sourceAnalyzed = analyzedFiles.has(file);
  const needsSourceHash = importCoverage.reachable || sourceAnalyzed;
  if (testFile.absolute) {
    const result = await readText(root, testFile, file, true);
    let testGap = result.gap;
    let namedTestFound = true;
    const sourceHash = graph.sourceHashes?.[file];
    if (!testGap && sourceHash && !sameSource(result.bytes, sourceHash)) {
      testGap = file + ": test file changed since analysis";
    }
    if (!testGap && name !== undefined) {
      try {
        if (coverage.parseFailures?.includes(file)) throw new SyntaxError("Invalid test source");
        namedTestFound = await testName(file, result, name, getPython);
        if (namedTestFound === null) testGap = file + ": Python interpreter unavailable";
      } catch {
        testGap = file + ": parse error";
      }
    }
    if (!result.gap && !sourceHash && needsSourceHash) {
      testScope.gaps.push(file + ": test file changed since analysis");
    }
    if (testGap) testScope.gaps.push(testGap);
    else if (!namedTestFound && (sourceHash || !needsSourceHash)) return verdict("not built", [test]);
    else if (sourceHash && !targetScope.gaps.length && !testScope.gaps.length && !inventory.truncated &&
        !coverage.parseFailures?.includes(file)) {
      const targets = new Set(targetFiles.map(path => "file:" + path));
      const direct = graph.edges.find(edge => edge.kind === "import" && edge.source === "file:" + file && targets.has(edge.target));
      if (direct) {
        const location = Number.isInteger(direct.line) && direct.line > 0 ? file + ":" + direct.line : file;
        return verdict("holds", [location + " -> " + direct.target.slice(5)], "test present; not executed");
      }
    }
  }

  const gaps = [...targetScope.gaps, ...testScope.gaps];
  if (inventory.truncated) gaps.unshift("scope truncated");
  if (gaps.length) return incomplete(gaps);
  gaps.push(...importCoverage.gaps);
  if (importCoverage.reachable && !sourceAnalyzed) gaps.push(file + ": not analyzed");
  if (incompleteAnalysis) gaps.push("analysis incomplete");
  if (coverage.unresolvedImports > (coverage.unresolvedImportSites?.length ?? 0) && !coverage.unresolvedImportSitesTruncated) {
    gaps.push("coverage detail unavailable");
  }
  return gaps.length ? incomplete(gaps) : verdict("contradicted");
}

async function checkTextPredicate(root, graph, { op, args }, inventory, coverageGaps, expand) {
  if (!validOperands(op, args)) return verdict("unchecked", [], "no predicate");
  if (inventory.unavailable) return incomplete(["Git inventory unavailable"]);
  let python;
  const getPython = minimum => python ??= interpreter(root, graph.pythonOptions ?? {}, [], minimum);
  return op === "tested_by"
    ? checkTest(root, inventory, graph, args, coverageGaps, expand, getPython)
    : checkText(root, inventory, op, args, getPython);
}

module.exports = { OPERATIONS, checkTextPredicate, operandResolver, textInventory, textOperands };
