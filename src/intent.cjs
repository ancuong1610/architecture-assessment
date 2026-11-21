"use strict";

const fs = require("node:fs/promises");
const { posix } = require("node:path");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require("node:fs").constants;
const { git, localFile, localPath } = require("./snapshot.cjs");

const ARITY = new Map([["exists", 1], ["defines", 2], ["depends_on", 2], ["not_depends_on", 2]]);
const SYMBOL_KINDS = new Set(["function", "class", "method"]);
const CODE_FILE = /\.(?:py|[cm]?[jt]s|[jt]sx)$/i;
const IMPORT_SOURCE = /\.(?:py|[cm]?[jt]s|[jt]sx|vue|svelte|astro)$/i;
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

function unanalyzedSources(operand, repositoryFiles, analyzedFiles) {
  if (!repositoryFiles) return [];
  const analyzed = new Set(analyzedFiles ?? []);
  return inventoryPaths(operand, repositoryFiles).filter(file => IMPORT_SOURCE.test(file) && !analyzed.has(file))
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

function coverageGaps(coverage, sourceFiles, targetFiles, targetComponents, packageImports) {
  const gaps = [];
  if (coverage.truncated) gaps.push("analysis truncated");
  if (coverage.unresolvedImportSitesTruncated) gaps.push("coverage detail truncated");
  const sources = new Set(sourceFiles);
  for (const file of coverage.parseFailures ?? []) {
    if (sources.has(file) && CODE_FILE.test(file)) gaps.push(`${file}: parse errors`);
  }
  const pythonRoots = new Set(targetFiles.flatMap(file => file.split("/").slice(0, -1)));
  const targetExtensions = new Set(targetFiles.map(file => posix.extname(file).toLowerCase()));
  const targetDirectories = new Set(targetFiles.map(file => posix.dirname(file)));
  const jsPrefixes = new Set(coverage.pathAliasPrefixes);
  for (const file of targetFiles) jsPrefixes.add(file.split("/", 1)[0]);
  const workspaceRoots = new Map((coverage.workspacePackageRoots ?? [])
    .filter(({ directory }) => targetComponents.has(COMPONENT_PREFIX + directory))
    .map(({ name, directory }) => [name, directory]));
  const packageSites = new Set(packageImports.map(({ source, line, target }) =>
    `${source.slice(FILE_PREFIX.length)}:${line}: imports package ${target.slice(COMPONENT_PREFIX.length)}`));
  gaps.push(...packageSites);
  for (const { file, line, specifier, level, targetPath } of coverage.unresolvedImportSites ?? []) {
    if (!sources.has(file)) continue;
    let couldNameTarget;
    if (specifier === "<dynamic>") {
      couldNameTarget = true;
    } else if (/\.py$/i.test(file)) {
      couldNameTarget = level > 0 || pythonRoots.has(specifier.split(".", 1)[0]);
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
  if (op === "defines" && args[0].endsWith("/")) {
    return status("unchecked", "no predicate");
  }

  // The second argument to defines is a qualified name, so only the file must exist.
  const operands = op === "defines" ? args.slice(0, 1) : args;
  const files = filePaths(graph);
  if (op === "defines" && args[0].includes("#") && !files.includes(args[0]) && !repositoryFiles?.includes(args[0])) {
    return status("unchecked", "no predicate");
  }
  const expansions = operands.map(operand => {
    if (op === "exists") return expand(graph, operand, repositoryFiles ?? files);
    if (op === "defines" || repositoryFiles?.includes(operand)) return files.includes(operand) ? [operand] : null;
    return expand(graph, operand, files);
  });
  const missing = operands.filter((_, index) => expansions[index] === null);
  const coverage = graph.coverage ?? {};
  const symlinkGaps = op === "depends_on" || op === "not_depends_on"
    ? symlinkSourceGaps(args[0], coverage.symlinks ?? [], expansions[0]) : [];
  if (op !== "exists" && missing.length) {
    const unanalyzed = repositoryFiles && missing.some(operand =>
      inventoryPaths(operand, repositoryFiles).some(file => !files.includes(file)));
    if (unanalyzed || (expansions[0] === null && symlinkGaps.length)) {
      const gaps = op === "defines" ? [] : [...unanalyzedSources(args[0], repositoryFiles, expansions[0]), ...symlinkGaps];
      return status("unchecked", "not analyzed", gaps);
    }
  }
  if (missing.length) return status("not built", null, missing);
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
  const targetComponents = new Set();
  for (const file of targetFiles) {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      targetComponents.add(COMPONENT_PREFIX + file.slice(0, slash));
    }
  }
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
  const gaps = coverageGaps(coverage, sourceFiles, targetFiles, targetComponents, packageImports);
  gaps.push(...unanalyzedSources(args[0], repositoryFiles, sourceFiles), ...symlinkGaps);
  if (gaps.length) return status("unchecked", "incomplete evidence", gaps);
  return status(op === "depends_on" ? "contradicted" : "holds");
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
  const headings = [];
  let fence;
  let comment = false;
  let paragraph;
  for (const [index, line] of lines.entries()) {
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

function newestBlamedLine(porcelain, uncommitted) {
  const times = new Map();
  let commit;
  let latest;
  for (const line of porcelain.split("\n")) {
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ \d+(?: \d+)?$/.exec(line);
    if (header) commit = header[1];
    else if (commit && line.startsWith("committer-time ")) times.set(commit, Number(line.slice(15)));
    else if (commit && line.startsWith("\t")) {
      const revision = /^0+$/.test(commit) ? uncommitted : { commit, time: times.get(commit) };
      if (!Number.isFinite(revision.time)) return null;
      if (!latest || revision.time > latest.time) latest = revision;
      commit = undefined;
    }
  }
  return latest;
}

async function elementFiles(root, kind, operands, files) {
  if (kind === "structural") {
    return [...new Set(operands.flatMap(operand => inventoryPaths(operand, files)))].filter(localPath).sort();
  }
  const paths = new Set();
  for (const operand of operands) {
    if (typeof operand !== "string") continue;
    const directory = operand.endsWith("/");
    const file = directory ? operand.slice(0, -1) : operand;
    if (!localPath(file)) continue;
    if (!directory && (files.includes(file) || await localFile(root, file))) paths.add(file);
    else for (const entry of inventoryPaths(file + "/", files)) paths.add(entry);
  }
  return [...paths].filter(localPath).sort();
}

function stalenessCheck(root, options) {
  const uncommitted = { commit: null, time: Math.floor(Date.now() / 1000) };
  const gitOptions = { env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" } };
  const runGit = args => git(root, args, gitOptions);
  const tracked = new Map();
  const sections = new Map();
  const elements = new Map();
  let workTree;
  let inventory = options?.repositoryFiles;

  async function sectionRevision(doc, start, end) {
    try {
      const blame = await runGit(["-c", "blame.ignoreRevsFile=", "blame", "--porcelain", "--no-textconv",
        "-L", start + "," + end, "--", doc]);
      return newestBlamedLine(blame, uncommitted);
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

  async function elementRevision(file) {
    const changes = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all",
      "--no-renames", "--ignore-submodules=all", "--", file]);
    if (changes) return { path: file, ...uncommitted };
    const log = (await runGit(["log", "-1", "--no-show-signature", "--format=%H %ct", "--", file])).trim();
    if (!log) return { path: file, ...uncommitted };
    const [commit, time] = log.split(" ");
    return { path: file, commit, time: Number(time) };
  }

  return async (claim, status, document, line) => {
    const { doc, kind, predicate } = claim;
    let operands;
    if (kind === "descriptive" && Array.isArray(claim.elements)) operands = claim.elements;
    if (kind === "structural" && status.reason !== "no predicate") {
      operands = predicate.op === "defines" ? predicate.args.slice(0, 1) : predicate.args;
    }
    if (!operands) return {};
    workTree ??= await runGit(["rev-parse", "--is-inside-work-tree"]).then(value => value.trim() === "true", () => false);
    if (!workTree) return { staleReason: "outside a Git work tree" };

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

    inventory ??= await require("./analyze.cjs").repositoryFiles(root);
    let newest;
    for (const file of await elementFiles(root, kind, operands, inventory)) {
      if (!elements.has(file)) elements.set(file, await elementRevision(file).catch(() => null));
      const element = elements.get(file);
      if (!element || !Number.isFinite(element.time)) return { staleReason: "element revision unavailable" };
      if (element.time > revision.time && (!newest || element.time > newest.time)) newest = element;
    }
    if (!newest) return { stale: false };
    return { stale: true, staleEvidence: { section: { doc, start, end, ...revision }, element: newest } };
  };
}

async function checkAnchoredClaims(root, graph, claims, options) {
  const statuses = checkAll(graph, claims, options);
  const documents = new Map();
  const checkStaleness = stalenessCheck(root, options);
  for (const [index, claim] of claims.entries()) {
    const { doc, quote, predicate } = claim;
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
    if (!documents.has(doc)) documents.set(doc, await claimDocument(root, doc));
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
    if (document) Object.assign(status, await checkStaleness(claim, status, document, status.anchor?.line));
  }
  return statuses;
}

module.exports = { qualifiedName, expand, checkClaim, checkAll, checkAnchoredClaims };
