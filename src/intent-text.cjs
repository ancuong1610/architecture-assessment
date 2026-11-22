"use strict";

const fs = require("node:fs/promises");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require("node:fs").constants;
const { posix } = require("node:path");
const ts = require("typescript");
const { localFile, localPath, localStat } = require("./snapshot.cjs");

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
  const files = [...new Set(inventory?.paths ?? repositoryFiles)].filter(file =>
    localPath(file) && !file.split("/").includes("node_modules")).sort();
  return {
    files,
    paths: new Set(files),
    regular: inventory ? new Set(repositoryFiles) : undefined,
    gaps: inventory?.truncated ? ["scope truncated"] : [],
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
  const gaps = [...inventory.gaps];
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

async function readText(root, { absolute, stat: inspected }, file) {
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
        return { text: utf8.decode(buffer.subarray(0, offset)) };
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

function packageLine(text, name) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError("Expected a package object");
  const groups = [...DEPENDENCY_GROUPS].filter(group => {
    if (!Object.hasOwn(parsed, group)) return false;
    const entries = parsed[group];
    return entries && typeof entries === "object" && !Array.isArray(entries) && Object.hasOwn(entries, name);
  });
  if (!groups.length) return undefined;

  // JSON.parse determines membership. The syntax tree supplies exact key locations.
  const source = ts.parseJsonText("package.json", text);
  const objects = source.statements[0].expression.properties;
  const locations = groups.map(group => {
    const object = objects.findLast(property => property.name.text === group).initializer;
    const key = object.properties.findLast(property => property.name.text === name).name;
    return source.getLineAndCharacterOfPosition(key.getStart(source)).line + 1;
  });
  return Math.min(...locations);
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
      skip(multiline);
      while (peek() !== ']') {
        items.push(value(depth + 1, multiline));
        skip(multiline);
        if (peek() === ']') break;
        expect(',');
        skip(multiline);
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
      if (!days[month - 1] || day < 1 || day > days[month - 1] || Number(date[4]) > 23) fail();
    }
    if (scalar !== 'true' && scalar !== 'false' && !number.test(scalar) && !baseInteger.test(scalar) && !date) fail();
    return { kind: 'scalar', line: valueLine };
  }

  skip(true);
  while (offset < text.length) {
    if (peek() === '[') {
      take();
      const parts = key();
      expect(']');
      table = root;
      for (const part of parts) table = branch(table, part, 'implicit');
      if (table.kind !== 'implicit') fail();
      table.kind = 'table';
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

function pyprojectDependencies(source) {
  const root = parseIntentToml(source);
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
      if (allowInclude && item.kind === 'inline' && item.entries.size === 1 &&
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
  return dependencies.sort((left, right) => left.line - right.line);
}


function manifestLine(file, text, name) {
  const manifest = posix.basename(file);
  if (manifest === "package.json") return packageLine(text, name);
  const normalize = value => value.toLowerCase().replace(/[-_.]+/g, "-");
  const requested = normalize(name);
  const matches = value => value && normalize(value) === requested;
  if (manifest === "pyproject.toml") return pyprojectDependencies(text).find(entry => matches(entry.name))?.line;
  const index = text.split(/\r\n?|\n/).findIndex(line => matches(leadingPythonName(line)));
  return index < 0 ? undefined : index + 1;
}

async function checkText(root, inventory, op, [operand, arg]) {
  const manifest = op === "declares_dependency";
  const supported = file => MANIFEST.test(posix.basename(file));
  const { files, gaps, otherFilesPresent } = await scope(root, inventory, operand, manifest ? supported : undefined);
  const needle = arg.toLowerCase();
  const checked = [];
  let present = otherFilesPresent;
  for (const file of files) {
    const entry = await inspect(root, file);
    if (entry.gap) gaps.push(entry.gap);
    if (!entry.absolute) continue;
    present = true;
    if (manifest && !supported(file)) continue;
    const result = await readText(root, entry, file);
    if (result.gap) {
      gaps.push(result.gap);
      continue;
    }

    let line;
    if (manifest) {
      try {
        line = manifestLine(file, result.text, arg);
        if (checked.length < 5) checked.push(file);
      } catch {
        gaps.push(file + ": parse error");
        continue;
      }
    } else {
      const index = result.text.split(/\r\n?|\n/).findIndex(text => text.toLowerCase().includes(needle));
      if (index >= 0) line = index + 1;
    }
    if (line !== undefined) return verdict(op === "not_contains" ? "contradicted" : "holds", [file + ":" + line]);
  }
  if (gaps.length) return incomplete(gaps);
  if (!present) return verdict("not built", [operand]);
  if (manifest && !checked.length) return verdict("unchecked", [], "no manifest");
  return verdict(op === "not_contains" ? "holds" : "contradicted", checked);
}

function pythonTestName(text, name) {
  // Remove string bodies and comments without shifting lines or the indentation of code.
  const code = text.replace(/#[^\r\n]*|("""|''')(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|$)|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/g,
    token => token.replace(/[^\r\n]/g, " "));
  const segments = name.split("::");
  if (segments.length > 2) return false;
  const [className, method] = segments.length === 2 ? segments : [undefined, name];
  const scopes = [];
  let continuation = false;
  let brackets = 0;
  for (const line of code.split(/\r\n?|\n/)) {
    if (!line.trim()) continue;
    if (!continuation) {
      const indent = /^[\t ]*/.exec(line)[0];
      const depth = [...indent].reduce((width, char) => char === "\t" ? width + 8 - width % 8 : width + 1, 0);
      while (scopes.length && scopes.at(-1).depth >= depth) scopes.pop();
      const definition = /^\s*(?:async[ \t]+)?def[ \t]+([\p{ID_Start}_][\p{ID_Continue}]*)[ \t]*(?:\(|\[)/u.exec(line);
      if (definition?.[1] === method && (className === undefined || scopes.at(-1)?.className === className)) return true;
      const klass = /^\s*class[ \t]+([\p{ID_Start}_][\p{ID_Continue}]*)[ \t]*(?::|\(|\[)/u.exec(line);
      if (klass || definition) scopes.push({ className: klass?.[1], depth });
    }
    for (const character of line.match(/[()[\]{}]/g) ?? []) {
      brackets += "([{".includes(character) ? 1 : -1;
    }
    continuation = brackets > 0 || line.endsWith("\\");
  }
  return false;
}

function testName(file, text, name) {
  if (/\.py$/i.test(file)) return pythonTestName(text, name);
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

function targetPath(operand, inventory) {
  if (inventory.paths.has(operand) || operand.endsWith("/")) return operand;
  for (let separator = operand.lastIndexOf("#"); separator > 0; separator = operand.lastIndexOf("#", separator - 1)) {
    const file = operand.slice(0, separator);
    if (inventory.paths.has(file)) return file;
  }
  return operand;
}

async function checkTest(root, inventory, graph, [target, test], coverageGaps, expand) {
  const { file, name } = testOperand(test);
  const coverage = graph.coverage ?? {};
  const analyzedFiles = new Set(graph.nodes.filter(node => node.kind === "file").map(node => node.file ?? node.id.slice(5)));
  // Local syntax failures are attributed to individual files in parseFailures.
  const incompleteAnalysis = (coverage.incomplete && !coverage.parseFailures?.length) ||
    graph.origin?.startsWith("CodeBoarding");
  const targetFile = targetPath(target, inventory);
  const testScope = await scope(root, inventory, file);
  const targetScope = await scope(root, inventory, targetFile);
  const targetFiles = [];
  for (const path of targetScope.files) {
    const { absolute, gap } = await inspect(root, path);
    if (absolute) targetFiles.push(path);
    if (gap) targetScope.gaps.push(gap);
  }
  const testFile = testScope.files.length ? await inspect(root, file) : {};
  if (testFile.gap) testScope.gaps.push(testFile.gap);
  const missing = [];
  if (!targetFiles.length && !targetScope.gaps.length) missing.push(target);
  if (!testFile.absolute && !testScope.gaps.length) missing.push(test);
  let symbolUnverified = false;
  if (targetFile !== target && targetFiles.length && !expand(graph, target, targetFiles)) {
    if (coverage.truncated || incompleteAnalysis || coverage.parseFailures?.includes(targetFile) || !analyzedFiles.has(targetFile)) {
      symbolUnverified = true;
      targetScope.gaps.push(target + ": symbol not verified");
    } else {
      missing.push(target);
    }
  }
  if (missing.length) return verdict("not built", missing);

  if (testFile.absolute) {
    const result = await readText(root, testFile, file);
    let testGap = result.gap;
    if (!testGap && name !== undefined) {
      try {
        if (coverage.parseFailures?.includes(file)) throw new SyntaxError("Invalid test source");
        if (!testName(file, result.text, name)) return verdict("not built", [test]);
      } catch {
        testGap = file + ": parse error";
      }
    }
    if (testGap) testScope.gaps.push(testGap);
    else if (!symbolUnverified) {
      const targets = new Set(targetFiles.map(path => "file:" + path));
      const direct = graph.edges.find(edge => edge.kind === "import" && edge.source === "file:" + file && targets.has(edge.target));
      if (direct) {
        const location = Number.isInteger(direct.line) && direct.line > 0 ? file + ":" + direct.line : file;
        return verdict("holds", [location + " -> " + direct.target.slice(5)], "test present; not executed");
      }
    }
  }

  const gaps = [...targetScope.gaps, ...testScope.gaps, ...coverageGaps(coverage, file, targetFiles, graph.edges)];
  if (!analyzedFiles.has(file)) gaps.push(file + ": not analyzed");
  if (incompleteAnalysis) gaps.push("analysis incomplete");
  if (coverage.unresolvedImports > (coverage.unresolvedImportSites?.length ?? 0) && !coverage.unresolvedImportSitesTruncated) {
    gaps.push("coverage detail unavailable");
  }
  return gaps.length ? incomplete(gaps) : verdict("contradicted");
}

async function checkTextPredicate(root, graph, { op, args }, inventory, coverageGaps, expand) {
  if (!validOperands(op, args)) return verdict("unchecked", [], "no predicate");
  if (inventory.unavailable) return incomplete(["Git inventory unavailable"]);
  return op === "tested_by"
    ? checkTest(root, inventory, graph, args, coverageGaps, expand)
    : checkText(root, inventory, op, args);
}

module.exports = { OPERATIONS, checkTextPredicate, textInventory, textOperands };
