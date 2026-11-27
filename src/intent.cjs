"use strict";

const fs = require("node:fs/promises");
const { posix } = require("node:path");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require("node:fs").constants;
const { git, localFile, localPath, localStat: elementStat } = require("./snapshot.cjs");
const { OPERATIONS, checkTextPredicate, operandResolver, textInventory, textOperands } = require("./intent-text.cjs");

const ARITY = new Map([["exists", 1], ["defines", 2], ["depends_on", 2], ["not_depends_on", 2],
  ...[...OPERATIONS].map(op => [op, 2])]);
const SYMBOL_KINDS = new Set(["function", "class", "method"]);
const CODE_FILE = /\.(?:py|[cm]?[jt]s|[jt]sx)$/i;
const IMPORT_SOURCE = /\.(?:py|[cm]?[jt]s|[jt]sx|vue|svelte|astro)$/i;
const UNPARSED_SOURCE = /\.(?:kt|kts|java|scala|groovy|go|rs|swift|m|mm|c|h|cc|cpp|hpp|cs|fs|rb|php|dart|lua|ex|exs|erl|clj|hs|ml|r|jl|zig)$/i;
const PYTHON_SOURCE = /\.py$/i;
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

function inventoryPaths(operand, files) {
  if (operand.endsWith("/")) return files.filter(file => file.startsWith(operand));
  // Check exact paths before stripping a symbol name. A filename may itself contain '#'.
  let file = operand;
  while (true) {
    if (files.includes(file)) return [file];
    const separator = file.lastIndexOf("#");
    if (separator <= 0) return [];
    file = file.slice(0, separator);
  }
}

function unparsedSourceGap(files) {
  const unparsed = files.filter(file => UNPARSED_SOURCE.test(file)).sort();
  if (unparsed.length) return `${unparsed.length} files in languages not analyzed (e.g. ${unparsed[0]})`;
}

function missingPaths(operands, files) {
  return operands.flatMap(({ path, allowsSymbol }) => {
    if (!allowsSymbol || path.endsWith("/") || !path.includes("#")) return [{ path }];
    const [knownFile] = inventoryPaths(path, files);
    if (knownFile) return knownFile === path ? [{ path }] : [];
    // A missing symbol operand can still point to an ignored source file. Check
    // the literal path first, since '#' is also valid in file names.
    const slash = Math.max(0, path.lastIndexOf("/"));
    for (let separator = path.lastIndexOf("#"); separator > slash; separator = path.lastIndexOf("#", separator - 1)) {
      const base = path.slice(0, separator);
      if (IMPORT_SOURCE.test(base) || UNPARSED_SOURCE.test(base)) return [{ path, symbolFile: base }];
    }
    return [{ path }];
  });
}

function addSameNameHints(status, missing, files) {
  const hints = new Set(status.hints);
  for (const { path, symbolFile } of missing) {
    if (symbolFile || !path.includes("/") || !localPath(path)) continue;
    const parent = path.slice(0, path.lastIndexOf("/") + 1);
    const name = posix.basename(path);
    const matches = [...new Set(files.filter(file =>
      file !== path && file.startsWith(parent) && file.endsWith("/" + name) && localPath(file)))].sort();
    for (const file of matches.slice(0, 3)) hints.add("same name at " + file);
  }
  if (hints.size) status.hints = [...hints];
}

function importTargetLanguage(file) {
  // Everything outside the Python family is a potential JS/TS module or asset.
  return PYTHON_SOURCE.test(file) ? "python" : "javascript";
}

function canReachTarget(source, targetLanguages) {
  if (!IMPORT_SOURCE.test(source)) return true;
  return targetLanguages.has(importTargetLanguage(source));
}

function unanalyzedSources(sourceInventory, analyzedFiles, targetLanguages) {
  const analyzed = new Set(analyzedFiles ?? []);
  return sourceInventory.filter(file => IMPORT_SOURCE.test(file) && !analyzed.has(file) &&
    (!targetLanguages || canReachTarget(file, targetLanguages)))
    .sort().map(file => `${file}: not analyzed`);
}

function symlinkSourceGaps(operand, symlinks, analyzedFiles) {
  const directory = operand.endsWith("/");
  const file = analyzedFiles?.[0] ?? operand;
  return symlinks.filter(link => directory
    ? link.startsWith(operand) || operand.startsWith(link + "/")
    : file === link || file.startsWith(link + "/") || (!analyzedFiles && file.startsWith(link + "#")))
    .map(link => `${link}: symlink not analyzed`);
}

function coverageGaps(coverage, sourceFiles, targetFiles, packageImports) {
  const gaps = [];
  if (coverage.truncated) gaps.push("analysis truncated");
  if (coverage.unresolvedImportSitesTruncated) gaps.push("coverage detail truncated");
  const sources = new Set(sourceFiles);
  for (const file of coverage.parseFailures ?? []) {
    if (sources.has(file) && CODE_FILE.test(file)) gaps.push(`${file}: parse errors`);
  }
  const pythonTargets = targetFiles.filter(file => PYTHON_SOURCE.test(file));
  const javascriptTargets = targetFiles.filter(file => !PYTHON_SOURCE.test(file));
  const pythonNames = new Set(pythonTargets.flatMap(file => {
    const segments = file.split("/");
    segments[segments.length - 1] = posix.basename(file, posix.extname(file));
    return segments;
  }));
  const targetExtensions = new Set(javascriptTargets.map(file => posix.extname(file).toLowerCase()));
  const targetDirectories = new Set(javascriptTargets.map(file => posix.dirname(file)));
  const jsPrefixes = new Set(coverage.pathAliasPrefixes);
  for (const file of javascriptTargets) jsPrefixes.add(file.split("/", 1)[0]);
  const javascriptComponents = componentIds(javascriptTargets);
  const workspaceRoots = new Map((coverage.workspacePackageRoots ?? [])
    .filter(({ directory }) => javascriptComponents.has(COMPONENT_PREFIX + directory))
    .map(({ name, directory }) => [name, directory]));
  const targetLanguages = new Set(targetFiles.map(importTargetLanguage));
  const packageSites = new Set(packageImports.filter(({ source }) =>
    canReachTarget(source.slice(FILE_PREFIX.length), targetLanguages)).map(({ source, line, target }) =>
    `${source.slice(FILE_PREFIX.length)}:${line}: imports package ${target.slice(COMPONENT_PREFIX.length)}`));
  gaps.push(...packageSites);
  for (const { file, line, specifier, level, targetPath } of coverage.unresolvedImportSites ?? []) {
    if (!sources.has(file)) continue;
    const python = PYTHON_SOURCE.test(file);
    if (!(python ? pythonTargets.length : javascriptTargets.length)) continue;
    let couldNameTarget;
    if (specifier === "<dynamic>") {
      couldNameTarget = true;
    } else if (python) {
      couldNameTarget = level > 0 || pythonNames.has(specifier.split(".", 1)[0]);
    } else {
      // A relative file URL has a fixed directory unless a symlink redirects the path.
      if (targetPath !== undefined && !targetDirectories.has(posix.dirname(targetPath)) &&
          !coverage.symlinks?.some(link => targetPath === link || targetPath.startsWith(link + "/"))) continue;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const extension = posix.extname(specifier.split(/[?#]/, 1)[0]).toLowerCase();
        if (extension && !CODE_FILE.test(extension) && !targetExtensions.has(extension)) continue;
      }
      const segments = specifier.split("/", 2);
      const packageName = specifier.startsWith("@") ? segments.join("/") : segments[0];
      const directory = workspaceRoots.get(packageName);
      if (directory !== undefined && packageSites.has(`${file}:${line}: imports package ${directory}`)) continue;
      couldNameTarget = targetPath !== undefined || /^(?:[./#]|[@~]\/)/.test(specifier) || jsPrefixes.has(segments[0]) ||
        directory !== undefined;
    }
    if (couldNameTarget) gaps.push(`${file}:${line}: unresolved '${specifier}'`);
  }
  return gaps;
}

function componentIds(files) {
  const ids = new Set();
  for (const file of files) {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      ids.add(COMPONENT_PREFIX + file.slice(0, slash));
    }
  }
  return ids;
}

function testCoverageGaps(coverage, file, targets, edges) {
  const components = componentIds(targets);
  const packageImports = edges.filter(edge =>
    edge.kind === "import" && edge.source === FILE_PREFIX + file && components.has(edge.target));
  return {
    gaps: coverageGaps(coverage, [file], targets, packageImports),
    reachable: canReachTarget(file, new Set(targets.map(importTargetLanguage))),
    unparsed: unparsedSourceGap([file]),
  };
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
  // A documented folder that is a single file of the same name (app/types/ vs app/types.ts) is the likeliest reading.
  const missingDirectories = new Set(missing.filter(operand => operand.endsWith("/")).map(operand => operand.slice(0, -1)));
  const siblingFiles = missingDirectories.size ? [...filePaths(graph)].filter(file =>
    missingDirectories.has(file.replace(/\.[^./]+$/, ""))).sort() : [];
  const productionSiblings = siblingFiles.filter(file => !isTestLocation(file));
  const hints = [...productionSiblings.map(file => `exists as a file: ${file}`),
    ...(production.length ? production : [...locations]).sort().map(location => `possibly moved to ${location}`)];
  // Test locations come last, as for moved folders.
  return [...hints, ...siblingFiles.filter(isTestLocation).map(file => `exists as a file: ${file}`)].slice(0, 3);
}

function isTestLocation(location) {
  const segments = location.replace(/:\d+$/, "").split("/").filter(Boolean);
  const name = segments.at(-1) ?? "";
  return segments.some(segment => ["test", "tests", "__tests__", "spec", "specs"].includes(segment)) ||
    /^test_|_test\.py$|\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
}

function validPredicate({ op, args } = {}) {
  return ARITY.has(op) && Array.isArray(args) && args.length === ARITY.get(op) &&
    args.every(arg => typeof arg === "string");
}

function resolveOperands(claim, resolve) {
  const { predicate } = claim;
  if (claim.kind !== "structural" || !predicate || !validPredicate(predicate)) return [];
  const { op, args } = predicate;
  const symbolOperands = op === "tested_by" || (!OPERATIONS.has(op) && op !== "defines");
  return args.map((arg, index) => {
    if (index > 0 && !["depends_on", "not_depends_on", "tested_by"].includes(op)) return { operand: arg };
    const separator = op === "tested_by" && index === 1 ? "::" : symbolOperands ? "#" : undefined;
    return resolve(arg, separator, claim.doc);
  });
}

function claimPathOperands(claim, args = claim.predicate?.args) {
  const paths = [];
  if (claim.predicate) resolveOperands({ ...claim, predicate: { ...claim.predicate, args } }, (operand, separator) => {
    paths.push({ operand, separator });
    return { operand };
  });
  return paths;
}

function resolveClaim(claim, operands) {
  const reasons = new Set(operands.map(result => result.reason).filter(Boolean));
  const hints = new Set(operands.map(result => result.hint).filter(Boolean));
  const resolvedArgs = operands.some(({ operand }, index) => operand !== claim.predicate.args[index])
    ? operands.map(result => result.operand) : undefined;
  return { claim: resolvedArgs ? { ...claim, predicate: { op: claim.predicate.op, args: resolvedArgs } } : claim,
    resolvedArgs, reasons, hints, ignored: operands.map(result => result.ignored).filter(Boolean) };
}

function claimReadings(claim, operands) {
  const readings = [operands];
  const comparisons = [];
  if (!operands.some(result => result.hint)) {
    for (const [index, { operand, alternate }] of operands.entries()) {
      if (!alternate) continue;
      // Compare each path with the other operands fixed, even when they also have alternatives.
      for (const [root, reading] of readings.slice().entries()) {
        comparisons.push({ operand, alternate, root, relative: readings.length });
        readings.push(reading.map((result, position) => position === index ? { operand: alternate } : result));
      }
    }
  }
  return { readings: readings.map(reading => resolveClaim(claim, reading)), comparisons };
}

function compareReadings(statuses, comparisons) {
  const [status] = statuses;
  if (!comparisons.length || statuses.every(result => result.reason === "no predicate")) return status;
  const notes = new Set();
  for (const { operand, alternate, root, relative } of comparisons) {
    const left = statuses[root].value;
    const right = statuses[relative].value;
    if (left !== right) {
      status.value = "unchecked";
      status.reason = `two readings: ${operand} gives ${left}, ${alternate} gives ${right}`;
      status.evidence = [];
      delete status.hints;
      return status;
    }
    notes.add(`same result for ${operand} and ${alternate}`);
  }
  if (notes.size) status.reason = [...notes, status.reason].filter(Boolean).join("; ");
  return status;
}

function applyResolution(status, { resolvedArgs, reasons, hints }) {
  if (status.reason === "no predicate") return status;
  if (resolvedArgs) status.resolvedArgs = resolvedArgs;
  if (hints.size) {
    status.value = "unchecked";
    status.reason = "ambiguous bare name";
    status.evidence = [];
    status.hints = [...hints];
  } else if (reasons.size) {
    status.reason = [...reasons, status.reason].filter(Boolean).join("; ");
  }
  return status;
}

function graphResolver(graph, { repositoryFiles } = {}) {
  const inventory = repositoryFiles?.evidenceInventory;
  let resolve;
  return (operand, separator, doc) => {
    resolve ??= operandResolver(inventory?.paths ?? repositoryFiles ?? filePaths(graph), {
      symlinks: inventory?.symlinks ?? graph.coverage?.symlinks,
      truncated: inventory?.truncated ?? (!repositoryFiles && graph.coverage?.truncated),
      unavailable: inventory ? !inventory.git : graph.coverage?.inventoryUnavailable,
    });
    return resolve(operand, separator, doc);
  };
}

function checkResolvedClaim(graph, claim, { repositoryFiles } = {}, fallbackInventory) {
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
  if (!validPredicate(claim.predicate ?? undefined)) {
    return status("unchecked", "no predicate");
  }
  if (OPERATIONS.has(op)) return status("unchecked", "needs repository");
  if (op === "defines" && args[0].endsWith("/")) {
    return status("unchecked", "no predicate");
  }

  // The second argument to defines is a qualified name, so only the file must exist.
  const operands = op === "defines" ? args.slice(0, 1) : args;
  const files = filePaths(graph);
  const existenceFiles = repositoryFiles ?? (fallbackInventory?.evidenceInventory?.git ? fallbackInventory : files);
  if (op === "defines" && args[0].includes("#") && !files.includes(args[0]) && !repositoryFiles?.includes(args[0])) {
    return status("unchecked", "no predicate");
  }
  const expansions = operands.map(operand => {
    if (op === "exists") return expand(graph, operand, existenceFiles);
    if (op === "defines" || repositoryFiles?.includes(operand)) return files.includes(operand) ? [operand] : null;
    return expand(graph, operand, files);
  });
  const coverage = graph.coverage ?? {};
  const dependency = op === "depends_on" || op === "not_depends_on";
  const symlinkGaps = dependency
    ? symlinkSourceGaps(args[0], coverage.symlinks ?? [], expansions[0]) : [];
  const coverageTargets = dependency && expansions[1] && repositoryFiles && args[1].endsWith("/")
    ? [...new Set([...expansions[1], ...inventoryPaths(args[1], repositoryFiles)])] : expansions[1];
  const targetLanguages = dependency && coverageTargets ? new Set(coverageTargets.map(importTargetLanguage)) : null;
  const sourceInventory = dependency && repositoryFiles ? inventoryPaths(args[0], repositoryFiles) : [];
  const unparsed = dependency && unparsedSourceGap(repositoryFiles ? sourceInventory :
    inventoryPaths(args[0], fallbackInventory ?? files));
  if (expansions[0] === null && targetLanguages && (repositoryFiles || unparsed)) {
    const knownScope = args[0].endsWith("/") || sourceInventory.includes(args[0]);
    const importSources = sourceInventory.filter(file => IMPORT_SOURCE.test(file));
    if (unparsed || (!symlinkGaps.length && knownScope && importSources.length &&
        !importSources.some(file => canReachTarget(file, targetLanguages)))) {
      expansions[0] = [];
    }
  }
  const missing = operands.filter((_, index) => expansions[index] === null);
  if (op !== "exists" && missing.length) {
    const unanalyzed = repositoryFiles && missing.some(operand =>
      inventoryPaths(operand, repositoryFiles).some(file => !files.includes(file)));
    if (unanalyzed || (expansions[0] === null && symlinkGaps.length)) {
      const gaps = op === "defines" ? [] :
        [...unanalyzedSources(sourceInventory, expansions[0], targetLanguages), ...symlinkGaps];
      return status("unchecked", "not analyzed", gaps);
    }
  }
  if (missing.length) {
    return {
      ...status("not built", null, missing),
      missingOperands: missing.map(path => ({ path, allowsSymbol: op !== "defines" })),
    };
  }
  if (op === "exists") return status("holds");
  if (op === "defines") {
    const [file, name] = args;
    const defined = graph.nodes.some(node => node.file === file && SYMBOL_KINDS.has(node.kind) &&
      qualifiedName(node) === name);
    if (!defined && coverage.truncated) return status("unchecked", "incomplete evidence", ["analysis truncated"]);
    return status(defined ? "holds" : "contradicted");
  }

  const [sourceFiles, targetFiles] = expansions;
  const sources = new Set(sourceFiles.map(file => FILE_PREFIX + file));
  const targets = new Set(targetFiles.map(file => FILE_PREFIX + file));
  const targetComponents = componentIds(targetFiles);
  const targetOperand = args[1];
  const packageImports = [];
  for (const edge of graph.edges) {
    if (edge.kind !== "import" || !sources.has(edge.source)) continue;
    if (targetComponents.has(edge.target)) {
      const directory = edge.target.slice(COMPONENT_PREFIX.length) + "/";
      if (!targetOperand.endsWith("/") || !directory.startsWith(targetOperand)) {
        packageImports.push(edge);
        continue;
      }
    } else if (!targets.has(edge.target)) continue;
    const evidence = `${edge.source.slice(FILE_PREFIX.length)}:${edge.line} -> ${edge.target.replace(/^file:/, "")}`;
    return status(op === "depends_on" ? "holds" : "contradicted", null, [evidence]);
  }
  const gaps = coverageGaps(coverage, sourceFiles, coverageTargets, packageImports);
  gaps.push(...unanalyzedSources(sourceInventory, sourceFiles, targetLanguages), ...symlinkGaps);
  if (unparsed) gaps.push(unparsed);
  if (gaps.length) return status("unchecked", "incomplete evidence", gaps);
  return status(op === "depends_on" ? "contradicted" : "holds");
}

function checkClaim(graph, claim, options) {
  return checkAll(graph, [claim], options)[0];
}

function checkAll(graph, claims, options) {
  const resolve = graphResolver(graph, options);
  let files = options?.repositoryFiles;
  return claims.map(claim => {
    if (OPERATIONS.has(claim.predicate?.op)) return checkResolvedClaim(graph, claim, options);
    const { readings, comparisons } = claimReadings(claim, resolveOperands(claim, resolve));
    const statuses = readings.map(resolution => {
      const { missingOperands, ...status } = checkResolvedClaim(graph, resolution.claim, options);
      applyResolution(status, resolution);
      if (missingOperands && !resolution.hints.size) {
        files ??= filePaths(graph);
        addSameNameHints(status, missingPaths(missingOperands, files), files);
      }
      return status;
    });
    return compareReadings(statuses, comparisons);
  });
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
    const markdown = await handle.readFile("utf8");
    plainMarkdownLines(markdown).forEach((text, index) => {
      if (!text) return;
      parts.push(text);
      lineStarts.push({ offset, line: index + 1 });
      offset += text.length + 1;
    });
    return { text: parts.join(" "), lineStarts, markdown };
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

function markdownSections(markdown) {
  const lines = markdown.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const frontMatterEnd = /^\uFEFF?---[ \t]*$/.test(lines[0])
    ? lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line))
    : -1;
  const headings = [];
  let fence;
  let comment = false;
  let paragraph;
  for (const [index, line] of lines.entries()) {
    if (index <= frontMatterEnd) continue;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) {
        fence = undefined;
      }
      continue;
    }
    if (comment || /^ {0,3}<!--/.test(line)) {
      comment = !line.includes("-->");
      paragraph = undefined;
      continue;
    }
    if (delimiter && (delimiter[1][0] === "~" || !delimiter[2].includes("`"))) {
      fence = delimiter[1];
      paragraph = undefined;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (heading) {
      headings.push({ start: index + 1, level: heading[1].length });
      paragraph = undefined;
    } else if (underline) {
      if (paragraph !== undefined) headings.push({ start: paragraph, level: underline[1][0] === "=" ? 1 : 2 });
      paragraph = undefined;
    } else if (/^ {0,3}\S/.test(line) && !/^\s*(?:[><]|\d+[.)]\s|[*+-](?:\s|$)|(?:[*_-]\s*){3,}$)/.test(line)) {
      paragraph ??= index + 1;
    } else {
      paragraph = undefined;
    }
  }
  return { headings, lineCount: lines.length };
}

function sectionRange(document, line) {
  document.sections ??= markdownSections(document.markdown);
  const { headings, lineCount } = document.sections;
  const at = headings.findLastIndex(heading => heading.start <= line);
  if (at < 0) return { start: 1, end: lineCount };
  const { start, level } = headings[at];
  const next = headings.find((heading, index) => index > at && heading.level <= level);
  return { start, end: next ? next.start - 1 : lineCount };
}

function blamedRevisions(porcelain, uncommitted) {
  const times = new Map();
  const revisions = new Map();
  let commit;
  for (const line of porcelain.split("\n")) {
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ \d+(?: \d+)?$/.exec(line);
    if (header) commit = header[1];
    else if (commit && line.startsWith("committer-time ")) times.set(commit, Number(line.slice(15)));
    else if (commit && line.startsWith("\t")) {
      if (/^0+$/.test(commit)) return [uncommitted];
      const time = times.get(commit);
      if (!Number.isFinite(time)) return [];
      if (!revisions.has(commit)) revisions.set(commit, { commit, time });
      commit = undefined;
    }
  }
  return [...revisions.values()];
}

function containsPath(parent, file) {
  return file === parent || file.startsWith(parent + "/");
}

function changedPaths(diff) {
  // Git emits status and paths as separate NUL-delimited fields with -z.
  const fields = diff.split("\0");
  const changes = new Map();
  for (let i = 0; i + 1 < fields.length && fields[i].trim(); i += 2) {
    const type = fields[i].trim()[0];
    changes.set(fields[i + 1], type);
    if (type === "R" || type === "C") i++;
  }
  return changes;
}

function ignoredOperandCheck(runGit) {
  const checked = new Map();
  function check(file) {
    if (!checked.has(file)) {
      checked.set(file, runGit(["check-ignore", "--no-index", "-q", "--", "./" + file], {
        // check-ignore accepts filenames, so prefix them instead of using pathspec options.
        literalPathspecs: false,
      }).then(() => true, () => false));
    }
    return checked.get(file);
  }
  return async operand => {
    const file = operand.replace(/\/$/, "");
    if (!localPath(file)) return false;
    if (file === operand) return check(file);
    const [ignored, childIgnored] = await Promise.all([check(file), check(file + "/x")]);
    return ignored || childIgnored;
  };
}

async function ignoredPath({ path, symbolFile }, checkIgnored) {
  if (await checkIgnored(path)) return path;
  if (symbolFile && await checkIgnored(symbolFile)) return symbolFile;
}

function guardResolution(resolve, checkIgnored) {
  return async (operand, separator, doc) => {
    const result = resolve(operand, separator, doc);
    if (!result.reason && !result.hint && !result.relativePaths?.length) return result;
    const [original] = missingPaths([{
      path: separator === "::" ? operand.split("::", 1)[0] : operand,
      allowsSymbol: separator === "#",
    }], []);
    const ignored = await ignoredPath(original, checkIgnored);
    if (ignored) return { operand, ignored };
    // If no shorthand matched, an ignored document-relative path explains the miss.
    for (const path of result.relativePaths ?? []) {
      if (await checkIgnored(path)) return { operand, ignored: path };
    }
    return result;
  };
}

function stalenessCheck(root, options, runGit, loadInventory) {
  const uncommitted = { commit: null, time: Math.floor(Date.now() / 1000) };
  const tracked = new Map();
  const sections = new Map();
  const elements = new Map();
  const comparisons = new Map();
  let repo;
  let specialPaths;
  let inventory = options?.repositoryFiles;

  async function sectionRevision(doc, start, end) {
    try {
      const blame = await runGit(["-c", "blame.ignoreRevsFile=", "blame", "--porcelain", "--no-textconv",
        "-L", start + "," + end, "--", doc]);
      const revisions = blamedRevisions(blame, uncommitted);
      if (revisions.length < 2) return revisions[0];
      // A descendant's line update takes precedence even if its clock is behind.
      const tips = new Set((await runGit(["merge-base", "--independent",
        ...revisions.map(revision => revision.commit)])).trim().split("\n"));
      return revisions.sort((a, b) => b.time - a.time).find(revision => tips.has(revision.commit));
    } catch {
      // A staged new document has no lines in HEAD. This includes an unborn branch.
      const head = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"]).catch(error => {
        if (error.code === 1) return "";
        throw error;
      });
      if (!head || !(await runGit(["ls-tree", "-z", "HEAD", "--", doc]))) return uncommitted;
      return null;
    }
  }

  async function ignored(file) {
    try {
      return Boolean(await runGit(["check-ignore", "--stdin", "-z"], {
        // check-ignore accepts filenames rather than pathspec magic.
        literalPathspecs: false, input: "./" + file + "\0",
      }));
    } catch (error) {
      if (error.code === 1) return false;
      throw error;
    }
  }

  async function elementRevision(file, stat, directory, prefix) {
    for (const [path, reason] of specialPaths) {
      if (containsPath(path, file) || (directory && containsPath(file, path))) return { staleReason: reason };
    }
    if (stat?.isSymbolicLink()) return { staleReason: "element symlink" };
    const operand = file + (directory ? "/" : "");
    const matches = path => directory ? path.startsWith(operand) : path === file;
    const present = stat?.isDirectory() === directory;
    if (await ignored(operand)) return { staleReason: "element ignored" };
    if (present && !stat.isFile() && !stat.isDirectory()) return { staleReason: "element revision unavailable" };

    const changes = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all",
      "--no-renames", "--ignore-submodules=all", "--", operand]);
    const dirty = changes.split("\0").filter(Boolean).map(row => row.slice(3 + prefix.length)).filter(matches).sort();
    for (const path of dirty) {
      if (!localPath(path)) throw new Error("Invalid Git status path");
      if (path !== file && (await elementStat(root, path))?.isSymbolicLink()) {
        return { staleReason: "element symlink" };
      }
    }
    if (dirty.length) return { path: dirty[0], ...uncommitted };

    // An old file path can now name a directory. Exclude its descendants so
    // their removals cannot shadow the commit that removed the file itself.
    const exactFile = !present && !directory;
    const repoPath = prefix + file;
    const pathspecs = exactFile
      ? [":(top,literal)" + repoPath, ":(top,exclude,glob)" + repoPath.replace(/[\\*?[\]]/g, "\\$&") + "/**"]
      : [operand];
    const log = await runGit(["log", "-1", "--no-show-signature", "--no-relative", "--no-renames",
      "--diff-merges=first-parent", "--format=%H %ct", "--name-status", "-z",
      ...(!present ? ["--diff-filter=DR"] : []), "--", ...pathspecs], { literalPathspecs: !exactFile });
    if (!log) return null;
    const boundary = log.indexOf("\0");
    const [commit, time] = log.slice(0, boundary).split(" ");
    const changed = changedPaths(log.slice(boundary + 1));
    const path = [...changed.keys()].filter(name => name.startsWith(prefix))
      .map(name => name.slice(prefix.length)).filter(matches).sort()[0];
    if (!path) return null;
    const revision = { path, commit, time: Number(time) };
    if (!present) {
      // A scoped diff reports a rename out of the scope as a deletion. Inspect
      // the whole commit to recover the rename, using the old path as evidence.
      const fullDiff = await runGit(["show", "--format=", "--no-show-signature", "--no-relative",
        "--diff-merges=first-parent", "--find-renames", "--diff-filter=DR", "--name-status", "-z", commit]);
      revision.change = changedPaths(fullDiff).get(prefix + path) === "R" ? "renamed" : "deleted";
    }
    return revision;
  }

  async function cachedElement(file, stat, directory, prefix) {
    const key = directory ? file + "/" : file;
    if (!elements.has(key)) elements.set(key, await elementRevision(file, stat, directory, prefix));
    return elements.get(key);
  }

  async function operandRevision(operand, kind, prefix) {
    const explicitDirectory = operand.endsWith("/");
    const file = explicitDirectory ? operand.slice(0, -1) : operand;
    if (!localPath(file)) return null;
    const stat = await elementStat(root, file);
    const directory = explicitDirectory || (kind === "descriptive" && stat?.isDirectory() === true);
    const literal = await cachedElement(file, stat, directory, prefix);
    if (literal || stat || directory || kind !== "structural" || !file.includes("#")) return literal;
    // Probe the literal's history before interpreting '#' as a symbol delimiter.
    const symbolFile = inventoryPaths(file, inventory)[0] ?? file.replace(/(\.(?:py|[cm]?[jt]s|[jt]sx))#[^/]+$/i, "$1");
    if (symbolFile === file || !localPath(symbolFile)) return null;
    return cachedElement(symbolFile, await elementStat(root, symbolFile), false, prefix);
  }

  async function isNewer(element, section) {
    if (element.commit === section.commit || section.commit === null) return false;
    if (element.commit === null) return true;
    const laterTime = element.time > section.time;
    // Check for ancestry that would override the timestamp ordering.
    const [ancestor, descendant] = laterTime ? [element.commit, section.commit] : [section.commit, element.commit];
    const key = ancestor + " " + descendant;
    if (!comparisons.has(key)) {
      const isAncestor = await runGit(["merge-base", "--is-ancestor", ancestor, descendant])
        .then(() => true, error => {
          if (error.code === 1) return false;
          throw error;
        });
      comparisons.set(key, isAncestor);
    }
    return laterTime ? !comparisons.get(key) : comparisons.get(key);
  }

  return async (claim, status, document, line) => {
    const { doc, kind, predicate } = claim;
    let operands;
    if (kind === "descriptive" && Array.isArray(claim.elements)) operands = claim.elements;
    if (kind === "structural" && status.reason !== "no predicate") {
      operands = OPERATIONS.has(predicate.op) ? textOperands(predicate) :
        predicate.op === "defines" ? predicate.args.slice(0, 1) : predicate.args;
    }
    if (!operands) return {};
    repo ??= await runGit(["rev-parse", "--is-inside-work-tree", "--is-shallow-repository", "--show-prefix"])
      .then(value => value.split("\n"), () => []);
    const [workTree, shallow, ...prefixLines] = repo;
    if (workTree !== "true") return { staleReason: "outside a Git work tree" };
    if (shallow === "true") return { staleReason: "shallow clone" };
    const prefix = prefixLines.join("\n").slice(0, -1);

    try {
      if (!tracked.has(doc)) tracked.set(doc, Boolean(await runGit(["ls-files", "--cached", "-z", "--", doc])));
      if (!tracked.get(doc)) return { staleReason: "document is untracked" };
    } catch {
      return { staleReason: "document tracking unavailable" };
    }
    if (line === undefined) return {};
    const { start, end } = sectionRange(document, line);
    const key = [doc, start, end].join("\0");
    if (!sections.has(key)) sections.set(key, await sectionRevision(doc, start, end).catch(() => null));
    const revision = sections.get(key);
    if (!revision) return { staleReason: "section revision unavailable" };

    try {
      inventory ??= await loadInventory();
      if (!specialPaths) {
        const index = await runGit(["ls-files", "--stage", "-z", "--", "."]);
        specialPaths = new Map();
        for (const entry of index.split("\0")) {
          const mode = entry.slice(0, 6);
          if (mode === "120000" || mode === "160000") {
            specialPaths.set(entry.slice(entry.indexOf("\t") + 1), mode === "120000" ? "element symlink" : "element submodule");
          }
        }
      }
    } catch {
      return { staleReason: "element inventory unavailable" };
    }

    try {
      let newest;
      for (const operand of [...new Set(operands.filter(value => typeof value === "string"))].sort()) {
        const element = await operandRevision(operand, kind, prefix);
        if (!element) continue;
        if (element.staleReason) return { staleReason: element.staleReason };
        if (!Number.isFinite(element.time)) return { staleReason: "element revision unavailable" };
        if (await isNewer(element, revision) &&
            (!newest || element.time > newest.time || (element.time === newest.time && element.path < newest.path))) {
          newest = element;
        }
      }
      if (!newest) return { stale: false };
      return { stale: true, staleEvidence: { section: { doc, start, end, ...revision }, element: newest } };
    } catch {
      return { staleReason: "element revision unavailable" };
    }
  };
}

async function checkAnchoredClaims(root, graph, claims, options) {
  const statuses = [];
  const documents = new Map();
  const gitOptions = { env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" } };
  const runGit = (args, extra) => git(root, args, { ...gitOptions, ...extra });
  const checkIgnored = ignoredOperandCheck(runGit);
  let liveInventory;
  let inventoryRequest;
  // Reuse successful Git inventories across claims and failed reads within a single claim.
  async function loadInventory() {
    if (liveInventory) return liveInventory;
    inventoryRequest ??= require("./analyze.cjs").repositoryFiles(root);
    liveInventory = await inventoryRequest;
    return liveInventory;
  }
  const checkStaleness = stalenessCheck(root, options, runGit, loadInventory);
  let resolveGraph;
  let graphInventory;
  let inventory;
  let textFiles;
  let resolveText;

  async function evaluate(resolution, textCheck, fallbackInventory) {
    const { claim } = resolution;
    const { predicate } = claim;
    let { missingOperands, ...status } = checkResolvedClaim(graph, claim, options, fallbackInventory);
    if (textCheck) {
      const { missingOperands: missingTextOperands, ...verdict } =
        await checkTextPredicate(root, graph, predicate, inventory, testCoverageGaps, expand);
      missingOperands = missingTextOperands;
      Object.assign(status, verdict);
      if (status.value === "holds" && claim.scope === "part") {
        status.reason = "partial: " + (status.reason ?? "predicate holds");
      }
    }
    // Only the repository-backed check can consult names that are absent from the graph.
    if (status.value === "contradicted" && predicate.op === "defines" &&
        await nameOccursInFile(root, predicate.args)) {
      status.value = "unchecked";
      status.reason = "name present but not an indexed symbol";
      delete status.hints;
    }
    applyResolution(status, resolution);
    if (status.reason !== "no predicate" && (missingOperands?.length || resolution.ignored.length)) {
      if (textCheck) textFiles ??= inventory.regular
        ? inventory.files.filter(file => inventory.regular.has(file)) : inventory.files;
      const files = textCheck ? textFiles : options?.repositoryFiles ??
        await loadInventory().catch(() => filePaths(graph));
      const missing = missingPaths(missingOperands ?? [], files);
      const ignored = [...resolution.ignored];
      for (const path of missing) {
        const file = await ignoredPath(path, checkIgnored);
        if (file) ignored.push(file);
      }
      if (ignored.length) {
        status.value = "unchecked";
        status.reason = "ignored by Git (build output or local file); not checkable from the repository";
        status.evidence = [...new Set(ignored)].map(path => path + ": ignored");
        delete status.hints;
      } else if (!resolution.hints.size) {
        addSameNameHints(status, missing, files);
      }
    }
    return status;
  }

  for (const input of claims) {
    inventoryRequest = undefined;
    const structural = input.kind === "structural" && validPredicate(input.predicate ?? undefined);
    const op = input.predicate?.op;
    const textCheck = structural && OPERATIONS.has(op);
    let resolve = resolveGraph ?? (operand => ({ operand }));
    if (textCheck && !resolveText) {
      inventory = textInventory(options?.textRepositoryFiles ?? options?.repositoryFiles ?? await loadInventory());
      resolveText = guardResolution(operandResolver([...inventory.files, ...inventory.unsupported], inventory), checkIgnored);
    } else if (structural && !textCheck && !resolveGraph) {
      graphInventory = options?.repositoryFiles ?? await loadInventory().catch(() => undefined);
      if (graphInventory) {
        resolveGraph = guardResolution(graphResolver(graph, { repositoryFiles: graphInventory }), checkIgnored);
        resolve = resolveGraph;
      }
    }
    const operands = await Promise.all(resolveOperands(input, textCheck ? resolveText : resolve));
    const { readings, comparisons } = claimReadings(input, operands);
    const checked = [];
    for (const reading of readings) checked.push(await evaluate(reading, textCheck, graphInventory));
    const status = compareReadings(checked, comparisons);
    const { claim } = readings[0];
    const { doc, quote } = claim;
    statuses.push(status);
    if (doc === undefined) continue;
    const text = typeof quote === "string" ? plainMarkdownLines(quote).filter(Boolean).join(" ") : "";
    if (!documents.has(doc)) documents.set(doc, await claimDocument(root, doc));
    const document = documents.get(doc);
    const lineAt = position => document.lineStarts.findLast(start => start.offset <= position).line;
    // A repeated sentence: use the occurrence the claim names, else the first one.
    let offset = text && document ? document.text.indexOf(text) : -1;
    for (let next = offset; next >= 0 && Array.isArray(claim.lines); next = document.text.indexOf(text, next + 1)) {
      if (lineAt(next) === claim.lines[0]) {
        offset = next;
        break;
      }
    }
    if (offset < 0) {
      status.anchor = null;
      status.unanchored = true;
    } else {
      const line = lineAt(offset);
      status.anchor = { line };
      status.lines = [line, lineAt(offset + text.length - 1)];
    }
    if (document) Object.assign(status, await checkStaleness(claim, status, document, status.anchor?.line));
  }
  return statuses;
}

module.exports = { qualifiedName, expand, checkClaim, checkAll, checkAnchoredClaims, plainMarkdownLines, claimPathOperands };
