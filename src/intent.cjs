"use strict";

const fs = require("node:fs/promises");
const { posix } = require("node:path");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require("node:fs").constants;
const { localFile } = require("./snapshot.cjs");

const ARITY = new Map([["exists", 1], ["defines", 2], ["depends_on", 2], ["not_depends_on", 2]]);
const SYMBOL_KINDS = new Set(["function", "class", "method"]);
const CODE_FILE = /\.(?:py|[cm]?[jt]s|[jt]sx)$/i;
const FILE_PREFIX = "file:";
const COMPONENT_PREFIX = "component:";

function qualifiedName(node) {
  // JS/TS IDs delimit each scope with '#'. Python encodes the dotted name in one segment.
  const [prefix, ...parts] = node.id.split("#");
  const duplicateSuffix = prefix.startsWith("python:") ? /~\d+(?=\.|$)/g : /~\d+$/;
  return parts.map(part => decodeURIComponent(part.replace(duplicateSuffix, ""))).join(".");
}

function filePaths(graph) {
  return graph.nodes.filter(node => node.kind === "file")
    .map(node => node.file ?? node.id.slice(FILE_PREFIX.length));
}

function expand(graph, operand, files = filePaths(graph)) {
  if (operand.endsWith("/")) {
    const matches = files.filter(file => file.startsWith(operand)).sort();
    return matches.length ? matches : null;
  }
  if (files.includes(operand)) return [operand];
  if (!operand.includes("#")) return null;
  const symbol = graph.nodes.find(node => SYMBOL_KINDS.has(node.kind) &&
    operand.startsWith(node.file + "#") && qualifiedName(node) === operand.slice(node.file.length + 1) &&
    files.includes(node.file));
  return symbol ? [symbol.file] : null;
}

function coverageGaps(coverage, sourceFiles, targetFiles, targetIds) {
  const gaps = [];
  if (coverage.unresolvedImportSitesTruncated) gaps.push("coverage detail truncated");
  const sources = new Set(sourceFiles);
  for (const file of coverage.parseFailures ?? []) {
    if (sources.has(file) && CODE_FILE.test(file)) gaps.push(`${file}: parse errors`);
  }
  const pythonRoots = new Set(targetFiles.map(file => file.replace(/^src\//, "").split("/", 1)[0]));
  const targetExtensions = new Set(targetFiles.map(file => posix.extname(file).toLowerCase()));
  const jsPrefixes = new Set(coverage.pathAliasPrefixes);
  for (const file of targetFiles) jsPrefixes.add(file.split("/", 1)[0]);
  const workspaceNames = new Set((coverage.workspacePackageRoots ?? [])
    .filter(({ directory }) => targetIds.has(COMPONENT_PREFIX + directory)).map(({ name }) => name));
  for (const { file, line, specifier, level } of coverage.unresolvedImportSites ?? []) {
    if (!sources.has(file)) continue;
    let couldNameTarget;
    if (/\.py$/i.test(file)) {
      couldNameTarget = level > 0 || pythonRoots.has(specifier.split(".", 1)[0]);
    } else {
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const extension = posix.extname(specifier.split(/[?#]/, 1)[0]).toLowerCase();
        if (extension && !CODE_FILE.test(extension) && !targetExtensions.has(extension)) continue;
      }
      const segments = specifier.split("/", 2);
      const packageName = specifier.startsWith("@") ? segments.join("/") : segments[0];
      couldNameTarget = /^(?:[./#]|[@~]\/)/.test(specifier) || jsPrefixes.has(segments[0]) ||
        workspaceNames.has(packageName);
    }
    if (couldNameTarget) gaps.push(`${file}:${line}: unresolved '${specifier}'`);
  }
  return gaps;
}

function movedSymbols(graph, file, name) {
  const exact = new Map();
  const fallback = new Map();
  const shortName = name.split(".").at(-1);
  for (const node of graph.nodes) {
    if (!SYMBOL_KINDS.has(node.kind) || !node.file || node.file === file || !node.line) continue;
    const qualified = qualifiedName(node);
    const matches = qualified === name ? exact : qualified.split(".").at(-1) === shortName ? fallback : null;
    if (matches) matches.set(node.file, Math.min(matches.get(node.file) ?? Infinity, node.line));
  }
  return [...(exact.size ? exact : fallback)].map(([file, line]) => `${file}:${line}`);
}

function movedHints(graph, { op, args }, missing) {
  const locations = new Set();
  const symbols = op === "defines" ? [args] : args.flatMap(operand => {
    const separator = operand.lastIndexOf("#");
    return separator > 0 && !operand.endsWith("/")
      ? [[operand.slice(0, separator), operand.slice(separator + 1)]] : [];
  });
  for (const [file, name] of symbols) {
    for (const location of movedSymbols(graph, file, name)) locations.add(location);
  }
  const directoryNames = new Set(missing.filter(operand => operand.endsWith("/"))
    .map(operand => operand.split("/").at(-2)));
  if (directoryNames.size) {
    for (const file of filePaths(graph)) {
      const segments = file.split("/");
      segments.slice(0, -1).forEach((segment, index) => {
        if (directoryNames.has(segment)) locations.add(segments.slice(0, index + 1).join("/") + "/");
      });
    }
  }
  // A newcomer read "possibly moved to tests/..." as the new home of production code;
  // test locations are only offered when nothing else matches.
  const production = [...locations].filter(location => !isTestLocation(location));
  return (production.length ? production : [...locations]).sort().slice(0, 3)
    .map(location => `possibly moved to ${location}`);
}

function isTestLocation(location) {
  const segments = location.replace(/:\d+$/, "").split("/").filter(Boolean);
  const name = segments.at(-1) ?? "";
  return segments.some(segment => ["test", "tests", "__tests__", "spec", "specs"].includes(segment)) ||
    /^test_|_test\.py$|\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
}

function checkClaim(graph, claim, { repositoryFiles } = {}) {
  const status = (value, reason = null, evidence = []) => {
    const result = { claimId: claim.id, value, reason, time: claim.time ?? "current", evidence };
    if (value === "holds" && claim.scope === "part") result.reason = "location only; behaviour unchecked";
    if (value === "not built" || value === "contradicted") {
      const hints = movedHints(graph, claim.predicate, value === "not built" ? evidence : []);
      if (hints.length) result.hints = hints;
    }
    return result;
  };
  if (claim.kind !== "structural") return status("unchecked", "not structural");
  const { op, args } = claim.predicate ?? {};
  if (!ARITY.has(op) || !Array.isArray(args) || args.length !== ARITY.get(op) ||
      args.some(arg => typeof arg !== "string")) {
    return status("unchecked", "no predicate");
  }

  // The second argument to defines is a qualified name, so only the file must exist.
  const operands = op === "defines" ? args.slice(0, 1) : args;
  const files = op === "exists" ? repositoryFiles : undefined;
  const expansions = operands.map(operand => expand(graph, operand, files));
  const missing = operands.filter((_, index) => expansions[index] === null);
  if (missing.length) return status("not built", null, missing);
  if (op === "exists") return status("holds");
  if (op === "defines") {
    const [file, name] = args;
    const defined = graph.nodes.some(node => node.file === file && SYMBOL_KINDS.has(node.kind) &&
      qualifiedName(node) === name);
    return status(defined ? "holds" : "contradicted");
  }

  const [sourceFiles, targetFiles] = expansions;
  const sources = new Set(sourceFiles.map(file => FILE_PREFIX + file));
  const targets = new Set(targetFiles.map(file => FILE_PREFIX + file));
  for (const file of targetFiles) {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      targets.add(COMPONENT_PREFIX + file.slice(0, slash));
    }
  }
  const edge = graph.edges.find(edge => edge.kind === "import" && sources.has(edge.source) && targets.has(edge.target));
  const positive = op === "depends_on";
  if (edge) {
    const evidence = `${edge.source.slice(FILE_PREFIX.length)}:${edge.line} -> ${edge.target.replace(/^file:/, "")}`;
    return status(positive ? "holds" : "contradicted", null, [evidence]);
  }
  const gaps = coverageGaps(graph.coverage ?? {}, sourceFiles, targetFiles, targets);
  if (gaps.length) return status("unchecked", "incomplete evidence", gaps);
  return status(positive ? "contradicted" : "holds");
}

function checkAll(graph, claims, options) {
  return claims.map(claim => checkClaim(graph, claim, options));
}

function plainMarkdownLines(text) {
  return text
    .replace(/\[([^\[\]]+)\](\((?:[^()]|\([^()]*\))*\)|\[[^\[\]]*\])/g,
      (_, label, destination) => label + destination.replace(/[^\r\n]/g, ""))
    .replace(/(?<!\*)(\*{1,3})(?=\S)([^*]*?[^*\s])\1(?!\*)/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)([^\r\n]*?\S)\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/`+/g, "")
    .split(/\r\n?|\n/)
    .map(line => line.trim().replace(/\s+/g, " "));
}

async function claimDocument(root, doc) {
  let handle;
  try {
    const file = await localFile(root, doc);
    if (!file) return null;
    handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!(await handle.stat()).isFile()) return null;
    const parts = [];
    const lineStarts = [];
    let offset = 0;
    plainMarkdownLines(await handle.readFile("utf8")).forEach((text, index) => {
      if (!text) return;
      parts.push(text);
      lineStarts.push({ offset, line: index + 1 });
      offset += text.length + 1;
    });
    return { text: parts.join(" "), lineStarts };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function nameOccursInFile(root, [file, qualified]) {
  const name = qualified.split(".").at(-1);
  if (!name) return false;
  const absolute = await localFile(root, file);
  if (!absolute) return false;
  const bytes = await require("./polyglot.cjs").readSource(absolute);
  if (!bytes) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\p{ID_Continue}$])${escaped}(?![\p{ID_Continue}$])`, "u")
    .test(bytes.toString("utf8"));
}

async function checkAnchoredClaims(root, graph, claims, options) {
  const statuses = checkAll(graph, claims, options);
  const documents = new Map();
  for (const [index, { doc, quote, predicate }] of claims.entries()) {
    const status = statuses[index];
    // Only the repository-backed check can consult names that are absent from the graph.
    if (status.value === "contradicted" && predicate.op === "defines" &&
        await nameOccursInFile(root, predicate.args)) {
      status.value = "unchecked";
      status.reason = "name present but not an indexed symbol";
      delete status.hints;
    }
    if (doc === undefined) continue;
    const text = typeof quote === "string" ? plainMarkdownLines(quote).filter(Boolean).join(" ") : "";
    if (text && !documents.has(doc)) documents.set(doc, await claimDocument(root, doc));
    const document = documents.get(doc);
    const offset = text && document ? document.text.indexOf(text) : -1;
    if (offset < 0) {
      status.anchor = null;
      status.unanchored = true;
    } else {
      const { line } = document.lineStarts.findLast(start => start.offset <= offset);
      status.anchor = { line };
      status.lines = [line, line];
    }
  }
  return statuses;
}

module.exports = { expand, checkClaim, checkAll, checkAnchoredClaims };
