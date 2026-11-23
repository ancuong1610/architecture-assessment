"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const { fileURLToPath, pathToFileURL } = require("node:url");
const ts = require("typescript");

const git = promisify(execFile);
const MAX_FILES = 3000;
const MAX_FILE_BYTES = 750_000;
const MAX_SOURCE_BYTES = 24_000_000;
const MAX_INVENTORY_ENTRIES = 100_000;
const MAX_SYMBOLS = 20_000;
const MAX_EDGES = 50_000;
const MAX_UNRESOLVED_IMPORT_SITES = 20_000;
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const EXCLUDED_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "dist", "build", "coverage", ".next", ".output", ".turbo", ".venv", "vendor"]);

function relativeTo(root, absolute) {
  const relative = path.relative(root, absolute);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

// Only accept the same canonical path. Git lists symlinks as files and a regular
// leaf under a symlinked directory would otherwise appear to be inside the repo.
function regularFile(absolute) {
  try {
    if (fs.realpathSync.native(absolute) !== absolute) return undefined;
    const stat = fs.lstatSync(absolute);
    return stat.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function gitSymlinks(root, paths) {
  const directories = new Map([[root, undefined]]);
  function findLink(absolute) {
    const directory = path.dirname(absolute);
    if (!directories.has(directory)) directories.set(directory, findLink(directory));
    const ancestor = directories.get(directory);
    if (ancestor) return ancestor;
    if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) return relativeTo(root, absolute);
  }

  const symlinks = new Set();
  for (const file of paths) {
    const absolute = path.resolve(root, file);
    if (relativeTo(root, absolute) !== file) continue;
    try {
      const link = findLink(absolute);
      if (link) symlinks.add(link);
    } catch {
      // Git can list paths that are missing or inaccessible in the working tree.
    }
  }
  return [...symlinks].sort();
}

async function inventory(root, warnings, { includeSymlinks = false } = {}) {
  try {
    const { stdout } = await git("git", ["-c", "core.fsmonitor=false", "ls-files", "-z",
      "--cached", "--others", "--exclude-standard", "--deduplicate", "--", "."], {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 12_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    const rows = stdout.split("\0").filter(Boolean);
    const paths = rows.slice(0, MAX_INVENTORY_ENTRIES);
    const symlinks = includeSymlinks ? gitSymlinks(root, paths) : [];
    return { paths, symlinks, truncated: rows.length > MAX_INVENTORY_ENTRIES, git: true };
  } catch {
    warnings.push("Git inventory unavailable. Directory scan respects built-in exclusions and may include .gitignore matches.");
  }

  const paths = [];
  const symlinks = [];
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    if (visited >= MAX_INVENTORY_ENTRIES) return { paths, symlinks, truncated: true };
    const directory = pending.pop();
    let entries;
    try {
      if (fs.realpathSync.native(directory) !== directory) continue;
      entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    } catch {
      warnings.push(`Could not list ${relativeTo(root, directory) || "."}.`);
      continue;
    }
    for (const entry of entries) {
      if (++visited > MAX_INVENTORY_ENTRIES) return { paths, symlinks, truncated: true };
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory() && !EXCLUDED_DIRS.has(entry.name)) pending.push(absolute);
      else if (entry.isFile()) paths.push(relativeTo(root, absolute));
      else if (includeSymlinks && entry.isSymbolicLink()) symlinks.push(relativeTo(root, absolute));
    }
  }
  return { paths, symlinks, truncated: false };
}

async function repositoryFiles(root) {
  const evidenceInventory = await inventory(root, [], { includeSymlinks: true });
  const symlinks = new Set(evidenceInventory.symlinks);
  const files = [...new Set(evidenceInventory.paths)].filter(file => {
    const absolute = path.resolve(root, file);
    if (relativeTo(root, absolute) !== file) return false;
    for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
      if (symlinks.has(file.slice(0, end))) return false;
    }
    // Inventory already checks ancestors with lstat. Never canonicalize a Git
    // entry: doing so follows a symlink before evidence can report the gap.
    try {
      return fs.lstatSync(absolute).isFile();
    } catch {
      return false;
    }
  });
  // Structural callers use regular files; text checks also need to account for skipped Git entries.
  Object.defineProperty(files, "evidenceInventory", { value: evidenceInventory });
  return files;
}

function readBounded(absolute) {
  const stat = regularFile(absolute);
  if (stat && stat.size <= MAX_FILE_BYTES) {
    try {
      const bytes = fs.readFileSync(absolute);
      return bytes.length <= MAX_FILE_BYTES ? bytes : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// Preserve TypeScript's BOM decoding while hashing the unmodified input bytes.
function sourceText(bytes) {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, bytes.length & ~1));
    return body.swap16().toString("utf16le");
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return bytes.toString("utf8", bom ? 3 : 0);
}

function compilerSettings(root, host, warnings) {
  const config = ["tsconfig.json", "jsconfig.json"]
    .map((name) => path.join(root, name))
    .find((name) => host.fileExists(name));
  let options = {};
  if (config) {
    const result = ts.readConfigFile(config, host.readFile);
    if (result.error) warnings.push(`Could not parse ${path.basename(config)}. Using default resolver settings.`);
    else {
      const parsed = ts.parseJsonConfigFileContent(result.config, {
        ...host, useCaseSensitiveFileNames: true, readDirectory: () => [],
      }, root, undefined, config);
      options = parsed.options;
      if (parsed.errors.some((error) => error.code !== 18003)) {
        warnings.push(`${path.basename(config)} has configuration diagnostics. Some resolutions may be incomplete.`);
      }
    }
  }
  return {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    ...options,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    noLib: false,
    types: [],
  };
}

function createProgram(root, files, warnings) {
  const compilerLib = fs.realpathSync.native(path.dirname(ts.getDefaultLibFilePath({})));
  const sourcePaths = new Set(files.keys());
  const safePaths = new Map();
  const allowed = (name) => {
    const absolute = path.resolve(root, name);
    const relative = relativeTo(root, absolute);
    const compilerRelative = relativeTo(compilerLib, absolute);
    if (sourcePaths.has(absolute)) return absolute;
    if (compilerRelative && /^lib(?:\.[\w.-]+)?\.d\.ts$/i.test(compilerRelative)) return absolute;
    if (relative && !relative.split("/").some((part) => EXCLUDED_DIRS.has(part)) &&
        /\.json$/i.test(relative)) return absolute;
    return undefined;
  };
  const readFile = (name) => {
    const safe = allowed(name);
    if (!safe) return undefined;
    if (files.has(safe)) return files.get(safe);
    if (!safePaths.has(safe)) {
      const bytes = readBounded(safe);
      safePaths.set(safe, bytes && sourceText(bytes));
    }
    return safePaths.get(safe);
  };
  const directoryExists = (name) => {
    const absolute = path.resolve(root, name);
    const relative = relativeTo(root, absolute);
    if (absolute !== compilerLib &&
        (relative === null || relative.split("/").some((part) => EXCLUDED_DIRS.has(part)))) return false;
    try {
      return fs.realpathSync.native(absolute) === absolute && fs.statSync(absolute).isDirectory();
    } catch {
      return false;
    }
  };
  const hostConstraints = {
    fileExists: (name) => readFile(name) !== undefined,
    readFile,
    directoryExists,
    realpath: (name) => path.resolve(root, name),
    getCurrentDirectory: () => root,
    getDirectories: () => [],
  };
  const options = compilerSettings(root, hostConstraints, warnings);
  // Keep aliases from every loaded tsconfig, including inherited paths later overridden by the root.
  const pathAliasPrefixes = new Set();
  for (const [name, contents] of safePaths) {
    if (contents === undefined || !/^tsconfig.*\.json$/i.test(path.basename(name))) continue;
    const { config } = ts.parseConfigFileTextToJson(name, contents);
    for (const key of Object.keys(config?.compilerOptions?.paths ?? {})) {
      const prefix = key.split(/[/*]/, 1)[0];
      if (prefix) pathAliasPrefixes.add(prefix);
    }
  }
  const compilerHost = {
    ...ts.createCompilerHost(options),
    ...hostConstraints,
    getSourceFile(name, languageVersion) {
      const contents = readFile(name);
      if (contents === undefined) return undefined;
      return ts.createSourceFile(name, contents, languageVersion, true);
    },
  };
  const resolutionCache = ts.createModuleResolutionCache(root, (name) => name, options);
  const typeResolutionCache = ts.createTypeReferenceDirectiveResolutionCache(root, (name) => name, options);
  return {
    program: ts.createProgram([...sourcePaths], options, compilerHost),
    pathAliasPrefixes: [...pathAliasPrefixes].sort(),
    resolveModule(specifier, referrer) {
      return ts.resolveModuleName(specifier, referrer, options, compilerHost, resolutionCache)
        .resolvedModule?.resolvedFileName;
    },
    resolveTypeReference(specifier, referrer) {
      return ts.resolveTypeReferenceDirective(specifier, referrer, options, compilerHost, undefined, typeResolutionCache)
        .resolvedTypeReferenceDirective?.resolvedFileName;
    },
  };
}

function declaredSymbol(node, source) {
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    const name = declarationName(node, source);
    if (name) return { kind: "class", name };
  }
  if (ts.isFunctionDeclaration(node) && node.body) {
    const name = declarationName(node, source);
    if (name) return { kind: "function", name };
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const name = declarationName(node, source);
    if (name) return { kind: "function", name };
  }
  if (ts.isConstructorDeclaration(node) && node.body) return { kind: "method", name: "constructor" };
  if ((ts.isMethodDeclaration(node) || ts.isAccessor(node)) && node.body) {
    return { kind: "method", name: node.name.getText(source).slice(0, 120) };
  }
  return undefined;
}

function declarationName(node, source) {
  const parent = node.parent;
  if ((ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) &&
      parent.initializer === node) {
    return parent.name.getText(source).slice(0, 120);
  }
  if (node.name) return node.name.getText(source).slice(0, 120);
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.right === node && ts.isPropertyAccessExpression(parent.left)) {
    return parent.left.name.getText(source).slice(0, 120);
  }
  if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
    return "default export";
  }
  if (ts.isExportAssignment(parent) && !parent.isExportEquals) return "default export";
  return undefined;
}

function isImportMetaUrl(node) {
  return node && ts.isPropertyAccessExpression(node) && node.name.text === "url" &&
    ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
}

function requireResolution(callee, checker) {
  if (!ts.isIdentifier(callee) || callee.text !== "require") return;
  const declarations = checker.getSymbolAtLocation(callee)?.declarations ?? [];
  if (!declarations.length || declarations.some(declaration => declaration.flags & ts.NodeFlags.Ambient)) return "local";
  for (const declaration of declarations) {
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer ||
        !ts.isCallExpression(declaration.initializer)) continue;
    const factory = declaration.initializer.expression;
    if (!ts.isIdentifier(factory)) continue;
    const createRequire = checker.getSymbolAtLocation(factory)?.declarations?.some(binding => {
      if (!ts.isImportSpecifier(binding) || (binding.propertyName ?? binding.name).text !== "createRequire") return false;
      const { moduleSpecifier } = binding.parent.parent.parent;
      return ts.isStringLiteral(moduleSpecifier) && /^(?:node:)?module$/.test(moduleSpecifier.text);
    });
    if (!createRequire) continue;
    return isImportMetaUrl(declaration.initializer.arguments[0]) ? "local" : "unknown";
  }
}

function isRelativeModuleSpecifier(name) {
  return /^\.{1,2}(?:[\\/]|$)/.test(name);
}

function moduleImport(node, checker) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node)) &&
      node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) return { specifier: node.moduleSpecifier };
  if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name) && isRelativeModuleSpecifier(node.name.text)) {
    return { specifier: node.name };
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression) {
    return { specifier: node.moduleReference.expression };
  }
  if (ts.isImportTypeNode(node)) {
    return { specifier: ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument };
  }
  if (ts.isCallExpression(node) && node.arguments.length) {
    const callee = node.expression;
    const [specifier] = node.arguments;
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return { specifier };
    const resolveCall = ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve";
    const resolution = requireResolution(resolveCall ? callee.expression : callee, checker);
    if (resolution) return { specifier, unknownBase: resolution === "unknown" || (resolveCall && node.arguments.length > 1) };
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "mock" &&
        ts.isIdentifier(callee.expression) && ["jest", "vi"].includes(callee.expression.text) &&
        ts.isStringLiteralLike(specifier)) return { specifier };
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" &&
      node.arguments?.length === 2 && isImportMetaUrl(node.arguments[1])) {
    return { specifier: node.arguments[0], url: true };
  }
  return undefined;
}

function lineOf(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function resolveFileUrl(specifier, referrer) {
  try {
    return fileURLToPath(new URL(specifier, pathToFileURL(referrer)));
  } catch {
    return undefined;
  }
}

function relativeSpecifier(specifier) {
  return /^(?:[./]|[a-z][a-z\d+.-]*:)/i.test(specifier) ? specifier : "./" + specifier;
}

function recordUnresolvedImport(coverage, file, line, specifier, level = 0, targetPath) {
  coverage.unresolvedImports++;
  if (coverage.unresolvedImportSites.length < MAX_UNRESOLVED_IMPORT_SITES) {
    const site = { file, line, specifier, level };
    if (targetPath !== undefined) site.targetPath = targetPath;
    coverage.unresolvedImportSites.push(site);
  } else {
    coverage.unresolvedImportSitesTruncated = true;
  }
}

async function analyze(inputRoot) {
  const root = fs.realpathSync.native(path.resolve(inputRoot));
  if (!fs.statSync(root).isDirectory()) throw new Error("Select a repository directory.");
  const warnings = [];
  const discovered = await inventory(root, warnings, { includeSymlinks: true });
  const coverage = {
    filesAnalyzed: 0, filesSkipped: 0, unresolvedImports: 0, unresolvedCalls: 0,
    unresolvedImportSites: [], parseFailures: [],
    truncated: discovered.truncated, languages: [],
  };
  if (!discovered.git) coverage.inventoryUnavailable = true;
  if (discovered.symlinks.length) coverage.symlinks = discovered.symlinks.sort();
  const files = new Map();
  const sourceHash = createHash("sha256");
  const sourceHashes = Object.create(null);
  let totalBytes = 0;
  for (const relative of [...new Set(discovered.paths)].sort()) {
    if (!SOURCE.test(relative) || relative.split("/").some((part) => EXCLUDED_DIRS.has(part))) continue;
    const absolute = path.resolve(root, relative);
    if (relativeTo(root, absolute) !== relative) continue;
    const stat = regularFile(absolute);
    if (!stat || stat.size > MAX_FILE_BYTES || files.size >= MAX_FILES || totalBytes + stat.size > MAX_SOURCE_BYTES) {
      coverage.filesSkipped++;
      if (stat) coverage.truncated = true;
      continue;
    }
    const bytes = readBounded(absolute);
    if (!bytes) {
      coverage.filesSkipped++;
      coverage.parseFailures.push(relative);
      continue;
    }
    const contents = sourceText(bytes);
    totalBytes += Buffer.byteLength(contents);
    files.set(absolute, contents);
    sourceHashes[relative] = createHash("sha256").update(bytes).digest("hex");
    sourceHash.update(JSON.stringify([relative, contents]));
  }
  coverage.filesAnalyzed = files.size;
  if ([...files.keys()].some((file) => /\.[cm]?tsx?$/i.test(file))) coverage.languages.push("TypeScript");
  if ([...files.keys()].some((file) => /\.[cm]?jsx?$/i.test(file))) coverage.languages.push("JavaScript");

  const result = { project: path.basename(root), nodes: [], edges: [], coverage, warnings,
    sourceHash: sourceHash.digest("hex"), sourceHashes };
  if (!files.size) {
    warnings.push("No supported TypeScript or JavaScript source files found.");
    coverage.parseFailures.sort();
    return result;
  }

  const { program, resolveModule, resolveTypeReference, pathAliasPrefixes } = createProgram(root, files, warnings);
  if (pathAliasPrefixes.length) coverage.pathAliasPrefixes = pathAliasPrefixes;
  const checker = program.getTypeChecker();
  const usedIds = new Set();
  const fileNodes = new Map();
  const declarations = new Map();
  const symbols = new Map();
  let syntaxFailures = 0;
  const sources = [];
  for (const file of files.keys()) {
    const source = program.getSourceFile(file);
    if (source) sources.push(source);
    else coverage.parseFailures.push(relativeTo(root, file));
  }

  const addNode = (node) => {
    usedIds.add(node.id);
    result.nodes.push(node);
  };
  for (const source of sources) {
    const file = relativeTo(root, source.fileName);
    const parts = file.split("/");
    let parent;
    let prefix = "";
    for (const directory of parts.slice(0, -1)) {
      prefix = prefix ? prefix + "/" + directory : directory;
      const id = "component:" + prefix;
      if (!usedIds.has(id)) addNode({ id, label: directory, kind: "component", parent });
      parent = id;
    }
    const fileId = "file:" + file;
    addNode({ id: fileId, label: parts.at(-1), kind: "file", parent, file, line: 1 });
    fileNodes.set(source.fileName, fileId);
    if (program.getSyntacticDiagnostics(source).length) {
      syntaxFailures++;
      coverage.parseFailures.push(file);
    }

    const visit = (node, owner) => {
      const declared = declaredSymbol(node, source);
      if (declared && declarations.size < MAX_SYMBOLS) {
        const scope = owner === fileId ? "symbol:" + encodeURIComponent(file) : owner;
        const stem = scope + "#" + encodeURIComponent(declared.name);
        let id = stem;
        let suffix = 2;
        while (usedIds.has(id)) id = stem + "~" + suffix++;
        const signed = declared.kind !== "class" && checker.getSignatureFromDeclaration(node);
        const signature = signed ? checker.signatureToString(signed, node).slice(0, 300) : undefined;
        const endLine = source.getLineAndCharacterOfPosition(Math.max(node.getStart(source), node.getEnd() - 1)).line + 1;
        addNode({ id, label: declared.name, kind: declared.kind, parent: owner, file, line: lineOf(source, node), endLine, signature });
        declarations.set(node, id);
        const name = node.name ?? node.parent?.name;
        const symbol = name && checker.getSymbolAtLocation(name);
        if (symbol && !symbols.has(symbol)) symbols.set(symbol, id);
        owner = id;
      } else if (declared) {
        coverage.truncated = true;
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    ts.forEachChild(source, (node) => visit(node, fileId));
  }
  if (syntaxFailures) {
    coverage.incomplete = true;
    warnings.push(`Syntax diagnostics in ${syntaxFailures} file(s). Extracted facts may be incomplete.`);
  }

  const addEdge = (source, target, kind, file, line) => {
    if (result.edges.length >= MAX_EDGES) {
      coverage.truncated = true;
      return;
    }
    result.edges.push({ source, target, kind, file, line });
  };
  for (const source of sources) {
    const file = relativeTo(root, source.fileName);
    const fileId = fileNodes.get(source.fileName);
    const recordImport = (resolved, specifier, line, targetPath) => {
      const target = fileNodes.get(resolved);
      if (target) addEdge(fileId, target, "import", file, line);
      else recordUnresolvedImport(coverage, file, line, specifier, 0, targetPath);
    };
    for (const { fileName, pos } of source.referencedFiles) {
      const line = source.getLineAndCharacterOfPosition(pos).line + 1;
      recordImport(path.resolve(path.dirname(source.fileName), fileName), relativeSpecifier(fileName), line);
    }
    for (const { fileName, pos } of source.typeReferenceDirectives) {
      if (!isRelativeModuleSpecifier(fileName)) continue;
      const line = source.getLineAndCharacterOfPosition(pos).line + 1;
      recordImport(resolveTypeReference(fileName, source.fileName), fileName, line);
    }
    const visit = (node, owner) => {
      owner = declarations.get(node) ?? owner;
      const imported = moduleImport(node, checker);
      if (imported) {
        const { specifier, unknownBase, url } = imported;
        const line = lineOf(source, specifier);
        if (!unknownBase && ts.isStringLiteralLike(specifier)) {
          // A substitution-free template literal counts only when it resolves; otherwise it stays a gap.
          const template = !ts.isStringLiteral(specifier);
          const resolved = url ? resolveFileUrl(specifier.text, source.fileName) :
            checker.getSymbolAtLocation(specifier)?.declarations
              ?.find(ts.isSourceFile)?.fileName ?? resolveModule(specifier.text, source.fileName);
          const targetPath = url && resolved ? relativeTo(root, resolved) ?? undefined : undefined;
          if (template && !resolved) recordUnresolvedImport(coverage, file, line, "<dynamic>");
          else recordImport(resolved, url ? relativeSpecifier(specifier.text) : specifier.text, line, targetPath);
        } else {
          recordUnresolvedImport(coverage, file, line, "<dynamic>");
        }
      } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.declaration;
        let target = declaration && declarations.get(declaration);
        if (!target && declaration?.name) target = symbols.get(checker.getSymbolAtLocation(declaration.name));
        if (!target && ts.isNewExpression(node)) {
          let symbol = checker.getSymbolAtLocation(node.expression);
          if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
          target = symbols.get(symbol);
        }
        if (target) addEdge(owner, target, "call", file, lineOf(source, node));
        else coverage.unresolvedCalls++;
      }
      for (const doc of node.jsDoc ?? []) visit(doc, owner);
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    ts.forEachChild(source, (node) => visit(node, fileId));
  }

  if (coverage.truncated) warnings.push("Analysis reached inventory, source, symbol, or relationship limits.");
  coverage.parseFailures.sort();
  return result;
}

module.exports = { analyze, recordUnresolvedImport, repositoryFiles };
