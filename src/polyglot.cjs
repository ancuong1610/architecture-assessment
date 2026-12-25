"use strict";

const fs = require("node:fs/promises");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, X_OK } = require("node:fs").constants;
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const ts = require("typescript");
const { recordUnresolvedImport } = require("./analyze.cjs");

const exec = promisify(execFile);
const excluded = new Set([".git", "node_modules", "dist", "build", "vendor", "coverage", ".next",
  ".turbo", ".output", ".venv", "venv", "__pycache__", ".pytest_cache"]);
const JS_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const HTTP_METHOD = /^(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|TRACE)$/;
const LIMIT_FILES = 3_000;
const LIMIT_FILE_BYTES = 750_000;
const LIMIT_SOURCE_BYTES = 24_000_000;
const LIMIT_INVENTORY = 100_000;
const LIMIT_EDGES = 50_000;
const LIMIT_ENDPOINTS = 5_000;

// Only the stdlib parser sees the source. -I -S -B disables environment paths,
// site initialization, and bytecode writes. The Python process never opens files
// in the workspace or imports project modules.
const PYTHON_INSPECTOR = String.raw`
import ast, base64, json, re, sys

remaining = 150000

def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = dotted(node.value)
        return parent + "." + node.attr if parent else ""
    return ""

def literal(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None

def option(call, key, default):
    for item in call.keywords:
        if item.arg == key:
            return literal(item.value)
    if any(item.arg is None for item in call.keywords):
        return None
    return default

def signature(node):
    args = node.args
    rows = [arg.arg for arg in args.posonlyargs]
    if rows:
        rows.append("/")
    rows.extend(arg.arg for arg in args.args)
    if args.vararg:
        rows.append("*" + args.vararg.arg)
    elif args.kwonlyargs:
        rows.append("*")
    rows.extend(arg.arg for arg in args.kwonlyargs)
    if args.kwarg:
        rows.append("**" + args.kwarg.arg)
    suffix = " -> " + ast.unparse(node.returns)[:140] if node.returns is not None else ""
    return ("(" + ", ".join(rows) + ")" + suffix)[:300]

def text(node, limit=140):
    if node is None:
        return None
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value[:limit]
    try:
        return ast.unparse(node)[:limit]
    except Exception:
        return None

def tail(node):
    name = dotted(node.func if isinstance(node, ast.Call) else node)
    if not name and isinstance(node, ast.Subscript):
        name = dotted(node.value)
    return name.split(".")[-1] if name else ""

def status_number(node):
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node.value
    if isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value.isdigit():
        return int(node.value)
    found = re.search(r"(?:^|\.)HTTP_(\d{3})(?:_|$)", dotted(node))
    return int(found.group(1)) if found else None

DEPENDS = ("Depends", "Security")
PARAMETER_KINDS = ("Query", "Path", "Body", "Header", "Cookie", "Form", "File")

def marker(meta, found):
    if isinstance(meta, ast.Call):
        name = tail(meta)
        if name in DEPENDS:
            found["injected"] = True
        elif name in PARAMETER_KINDS:
            found["kind"] = name.lower()

def annotated(annotation):
    # Annotated[T, meta...] -> (T, metadata)
    if isinstance(annotation, ast.Subscript) and tail(annotation.value) == "Annotated":
        items = annotation.slice.elts if isinstance(annotation.slice, ast.Tuple) else [annotation.slice]
        if items:
            return items[0], items[1:]
    return annotation, []

def parameters(node):
    args = node.args
    positional = args.posonlyargs + args.args
    defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
    pairs = list(zip(positional, defaults)) + list(zip(args.kwonlyargs, args.kw_defaults))
    rows = []
    for arg, default in pairs:
        if arg.arg in ("self", "cls"):
            continue
        found = dict(injected=False, kind=None)
        base, metadata = annotated(arg.annotation)
        for meta in metadata:
            marker(meta, found)
        marker(default, found)
        rows.append(dict(name=arg.arg, type=text(base), injected=found["injected"], kind=found["kind"]))
        if len(rows) >= 24:
            break
    return rows

def parameter_text(node):
    rows = []
    for row in parameters(node):
        rows.append(row["name"] + (": " + row["type"] if row["type"] else ""))
    return ", ".join(rows)[:300]

class Inspector(ast.NodeVisitor):
    def __init__(self, tree):
        self.owner = ""
        self.in_class = False
        self.method_class = None
        self.param_types = {}
        self.class_rows = {}
        self.ids = set()
        self.remaining = 15000
        self.output = {key: [] for key in ("symbols", "imports", "calls", "assignments", "registrations", "routes", "bindings", "models", "aliases", "classes")}
        self.import_calls = {"__import__", "importlib.import_module"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                self.import_calls.update(name.asname + ".import_module" for name in node.names
                                         if name.name == "importlib" and name.asname)
            elif isinstance(node, ast.ImportFrom) and not node.level and node.module == "importlib":
                self.import_calls.update(name.asname or name.name for name in node.names if name.name == "import_module")

    def record(self, category, node, **details):
        global remaining
        if remaining <= 0 or self.remaining <= 0:
            raise OverflowError()
        remaining -= 1
        self.remaining -= 1
        self.output[category].append(dict(owner=self.owner, line=node.lineno, **details))

    def visit_ClassDef(self, node):
        self.definition(node, "class")

    def visit_FunctionDef(self, node):
        self.definition(node, "method" if self.in_class else "function")

    visit_AsyncFunctionDef = visit_FunctionDef

    def definition(self, node, kind):
        label = node.name
        stem = self.owner + "." + label if self.owner else label
        key = stem
        count = 2
        while key in self.ids:
            key = stem + "~" + str(count)
            count += 1
        self.ids.add(key)
        start_line = min([node.lineno] + [decorator.lineno for decorator in node.decorator_list])
        self.record("symbols", node, key=key, label=label, kind=kind,
                    startLine=start_line, endLine=node.end_lineno,
                    signature=None if kind == "class" else signature(node),
                    parameters=None if kind == "class" else parameter_text(node),
                    paramList=None if kind == "class" else parameters(node),
                    returns=None if kind == "class" or node.returns is None else text(node.returns),
                    overload=any(tail(item) == "overload" for item in node.decorator_list))
        if kind == "class":
            fields = []
            for item in node.body:
                if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                    label_type = text(item.annotation)
                    if label_type is not None and not label_type.startswith("ClassVar"):
                        fields.append(dict(name=item.target.id, type=label_type))
            bases = [dotted(base) or text(base, 80) or "" for base in node.bases][:8]
            decorators = [tail(item) for item in node.decorator_list][:4]
            self.record("classes", node, key=key, label=label, bases=bases,
                        methods=[item.name for item in node.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))][:80],
                        attrs={})
            self.class_rows[key] = self.output["classes"][-1]
            for field in fields:
                self.class_rows[key]["attrs"][field["name"]] = dict(type=field["type"], declared=True)
            if fields or any(base.split(".")[-1].split("[")[0] == "BaseModel" for base in bases) or "dataclass" in decorators:
                self.record("models", node, key=key, label=label, bases=bases, decorators=decorators,
                            fields=fields[:40], more=max(0, len(fields) - 40))
        for decorator in node.decorator_list:
            if isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Attribute):
                method = decorator.func.attr.upper()
                route = literal(decorator.args[0]) if decorator.args else option(decorator, "path", None)
                if route is not None and isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    methods = [method]
                    if method == "API_ROUTE":
                        values = next((k.value for k in decorator.keywords if k.arg == "methods"), None)
                        methods = [literal(m) for m in values.elts] if isinstance(values, (ast.List, ast.Tuple)) else []
                    responses = next((k.value for k in decorator.keywords if k.arg == "responses"), None)
                    codes = []
                    if isinstance(responses, ast.Dict):
                        codes = [status_number(k) for k in responses.keys if k is not None]
                        codes = sorted(set(code for code in codes if code is not None))[:20]
                    options = {k.arg: k.value for k in decorator.keywords if k.arg}
                    operation = literal(options["operation_id"]) if "operation_id" in options else None
                    for method in methods:
                        self.record("routes", decorator, key=key, receiver=dotted(decorator.func.value),
                                    method=method, path=route,
                                    responseModel=text(options.get("response_model")),
                                    statusCode=status_number(options["status_code"]) if "status_code" in options else None,
                                    operationId=operation, responseKeys=codes,
                                    params=parameters(node), returns=text(node.returns))
            self.visit(decorator)
        header = [node.args, node.returns] if kind != "class" else node.bases + node.keywords
        for item in header + getattr(node, "type_params", []):
            if item is not None:
                self.visit(item)
        previous_owner, previous_class = self.owner, self.in_class
        previous_method, previous_params = self.method_class, self.param_types
        previous_locals = getattr(self, "local_defs", set())
        self.local_defs = set() if kind == "class" else {
            item.name for statement in node.body for item in ast.walk(statement)
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))}
        self.method_class = previous_owner if kind != "class" and previous_class else None
        self.param_types = {} if kind == "class" else {row["name"]: row["type"] for row in parameters(node) if row["type"]}
        self.owner, self.in_class = key, kind == "class"
        if kind != "class":
            args = node.args
            for arg in args.posonlyargs + args.args + args.kwonlyargs + [args.vararg, args.kwarg]:
                if arg:
                    self.record("bindings", arg, name=arg.arg)
        for item in node.body:
            self.visit(item)
        self.owner, self.in_class = previous_owner, previous_class
        self.method_class, self.param_types = previous_method, previous_params
        self.local_defs = previous_locals

    def visit_Import(self, node):
        for name in node.names:
            self.record("imports", node, module=name.name, alias=name.asname or name.name.split(".")[0],
                        level=0, name=None, alias_explicit=bool(name.asname))

    def visit_ImportFrom(self, node):
        for name in node.names:
            if name.name != "*":
                self.record("imports", node, module=node.module or "", alias=name.asname or name.name,
                            level=node.level, name=name.name, alias_explicit=True)
            else:
                # A wildcard import still makes this file depend on the module.
                # The alias "*" binds no usable identifier.
                self.record("imports", node, module=node.module or "", alias="*",
                            level=node.level, name=None, alias_explicit=True)

    def attribute(self, target, value, annotation):
        # self.a = Ctx(...) / self.a = typed_param / self.a: Ctx = ... inside a method: remember the type.
        row = self.class_rows.get(self.method_class)
        if row is None or not (isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self"):
            return
        found = None
        if annotation is not None:
            found = dict(type=text(annotation), declared=True)
        elif isinstance(value, ast.Call) and dotted(value.func):
            found = dict(factory=dotted(value.func))
        elif isinstance(value, ast.Name) and value.id in self.param_types:
            found = dict(type=self.param_types[value.id])
        attrs = row["attrs"]
        if isinstance(attrs.get(target.attr), dict) and attrs[target.attr].get("declared"):
            return  # an explicit annotation outranks inferred assignments
        if found is not None and found.get("declared"):
            attrs[target.attr] = found
        elif target.attr in attrs and attrs[target.attr] != found:
            attrs[target.attr] = None  # conflicting evidence: never guess
        elif target.attr not in attrs and len(attrs) < 60:
            attrs[target.attr] = found

    def assignment(self, target, value, node, annotation=None):
        self.attribute(target, value, annotation)
        if not isinstance(target, ast.Name):
            return
        if not self.owner and isinstance(value, ast.Subscript) and tail(value.value) == "Annotated":
            base, metadata = annotated(value)
            found = dict(injected=False, kind=None)
            for meta in metadata:
                marker(meta, found)
            self.record("aliases", node, name=target.id, type=text(base), injected=found["injected"], kind=found["kind"])
        self.record("bindings", node, name=target.id)
        if isinstance(value, ast.Call):
            factory = dotted(value.func)
            if factory:
                self.record("assignments", node, name=target.id, factory=factory, prefix=option(value, "prefix", ""),
                            annotation=text(annotation) if annotation is not None else None)
                return
        if annotation is not None and self.owner:
            self.record("assignments", node, name=target.id, factory=None, prefix="", annotation=text(annotation))

    def rebind(self, target):
        # for/with/except/walrus/comprehension targets rebind a name: a typed parameter is no longer proven.
        for item in ast.walk(target):
            if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Store):
                self.record("bindings", item, name=item.id)

    def visit_For(self, node):
        self.rebind(node.target)
        self.generic_visit(node)

    visit_AsyncFor = visit_For

    def visit_comprehension(self, node):
        self.rebind(node.target)
        self.generic_visit(node)

    def visit_withitem(self, node):
        if node.optional_vars is not None:
            self.rebind(node.optional_vars)
        self.generic_visit(node)

    def visit_ExceptHandler(self, node):
        if node.name:
            self.record("bindings", node, name=node.name)
        self.generic_visit(node)

    def visit_NamedExpr(self, node):
        self.rebind(node.target)
        self.generic_visit(node)

    def visit_Assign(self, node):
        for item in node.targets:
            self.assignment(item, node.value, node)
        self.generic_visit(node)

    def visit_AnnAssign(self, node):
        self.assignment(node.target, node.value, node, node.annotation)
        self.generic_visit(node)

    def runtime_import(self, node, callee):
        def argument(index, name):
            if index < len(node.args):
                return node.args[index]
            return next((item.value for item in node.keywords if item.arg == name), None)

        module = literal(argument(0, "name"))
        level = 0
        unresolved = False
        fromlist = None
        if callee == "__import__":
            value = argument(4, "level")
            if isinstance(value, ast.Constant) and type(value.value) is int and value.value >= 0:
                level = value.value
            elif value is not None or any(isinstance(arg, ast.Starred) for arg in node.args) or any(
                    item.arg is None for item in node.keywords):
                module = None
            fromlist = argument(3, "fromlist")
        elif module and module.startswith("."):
            stripped = module.lstrip(".")
            level = len(module) - len(stripped)
            package = literal(argument(1, "package"))
            parts = package.split(".") if package else []
            if level <= len(parts):
                module = ".".join(parts[:len(parts) - level + 1] + ([stripped] if stripped else []))
                level = 0
            else:
                unresolved = True
        self.record("imports", node, module=module, level=level, runtime=callee, unresolved=unresolved)
        if module is None or fromlist is None or (isinstance(fromlist, ast.Constant) and fromlist.value is None):
            return
        names = [literal(item) for item in fromlist.elts] if isinstance(fromlist, (ast.List, ast.Tuple)) else [None]
        if any(not name or name == "*" for name in names):
            self.record("imports", node, module=None, level=level, runtime=callee)
        for name in names:
            if name and name != "*":
                self.record("imports", node, module=module, level=level, name=name, runtime=callee)

    def visit_Call(self, node):
        callee = dotted(node.func)
        if not callee and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Call) \
                and isinstance(node.func.value.func, ast.Name) and node.func.value.func.id == "super" \
                and not node.func.value.args and not node.func.value.keywords:
            callee = "super()." + node.func.attr
        elif not callee and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Call):
            # Chained constructor call: Command().run(), pkg.Command(x).run()
            constructor = dotted(node.func.value.func)
            if constructor:
                callee = constructor + "()." + node.func.attr
        if callee:
            self.record("calls", node, callee=callee)
            if callee in self.import_calls:
                self.runtime_import(node, callee)
            if isinstance(node.func, ast.Attribute) and node.func.attr == "include_router":
                router = dotted(node.args[0]) if node.args else ""
                if not router:
                    router = next((dotted(item.value) for item in node.keywords if item.arg == "router"), "")
                if router:
                    self.record("registrations", node, receiver=dotted(node.func.value),
                                router=router, prefix=option(node, "prefix", ""))
        # A local function handed on as a callback is used here, though nothing in this body calls it by name.
        for value in list(node.args) + [item.value for item in node.keywords]:
            if isinstance(value, ast.Name) and value.id in getattr(self, "local_defs", set()):
                self.record("calls", node, callee=value.id)
        self.generic_visit(node)

def reference_names(tree):
    # Names only, for a file past the fact budget: identifiers, attribute names and name-like strings.
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            names.add(node.id)
        elif isinstance(node, ast.Attribute):
            names.add(node.attr)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and len(node.value) <= 200 and node.value.isidentifier():
            names.add(node.value)
    return sorted(names)

rows = []
for file, encoded in json.load(sys.stdin):
    tree = None
    try:
        tree = ast.parse(base64.b64decode(encoded), filename=file)
        inspector = Inspector(tree)
        inspector.visit(tree)
        used = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)}
        def strings(root):
            return [item.value for item in ast.walk(root) if isinstance(item, ast.Constant) and isinstance(item.value, str)]

        def is_all(target):
            return isinstance(target, ast.Name) and target.id == "__all__"

        annotations = []
        for node in ast.walk(tree):
            if isinstance(node, ast.arg) and node.annotation:
                annotations.append(node.annotation)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.returns:
                annotations.append(node.returns)
            elif isinstance(node, ast.AnnAssign):
                annotations.append(node.annotation)
            if isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign)) and node.value is not None:
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                if any(is_all(item) for item in targets):
                    used.update(strings(node.value))
            elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and is_all(node.func.value)
                  and node.func.attr in ("extend", "append")):
                used.update(item for arg in node.args for item in strings(arg))
        for annotation in annotations:
            for annotation_text in strings(annotation):
                try:
                    used.update(item.id for item in ast.walk(ast.parse(annotation_text.strip(), mode="eval")) if isinstance(item, ast.Name))
                except (SyntaxError, ValueError, RecursionError):
                    pass
        attrs = {node.attr for node in ast.walk(tree) if isinstance(node, ast.Attribute)}
        literals = {item for item in strings(tree) if len(item) <= 200 and item.isidentifier()}
        decorated = sorted({min([node.lineno] + [item.lineno for item in node.decorator_list]) for node in ast.walk(tree)
                            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.decorator_list})
        rows.append(dict(file=file, used=sorted(used), attrs=sorted(attrs), literals=sorted(literals), decorated=decorated, **inspector.output))
    except (SyntaxError, ValueError, RecursionError):
        rows.append(dict(file=file, error=True))
    except OverflowError:
        row = dict(file=file, error=True, truncated=True)
        try:
            row["names"] = reference_names(tree)
        except RecursionError:
            pass
        rows.append(row)
json.dump(rows, sys.stdout)
`;

function validFile(file) {
  return typeof file === "string" && !/^[A-Za-z]:|[\\\0]/.test(file) &&
    file.split("/").every(part => part !== "." && part !== ".." && part && !excluded.has(part.toLowerCase()));
}

async function interpreter(root, { python, pythonExecutable, workspaceRoot = root }, warnings, minMinor) {
  const outside = (directory, file) => {
    const relative = path.relative(directory, file);
    return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
  };
  const outsideWorkspace = location => outside(root, location) && outside(workspaceRoot, location);
  const executable = async location => {
    try {
      if (!(await fs.stat(location)).isFile()) return;
      await fs.access(location, X_OK);
      if (minMinor !== undefined) {
        const [major, minor] = (await pythonVersion(location) ?? "").split(".").map(Number);
        if (!(major > 3 || (major === 3 && minor >= minMinor))) return;
      }
      return location;
    } catch {
      return undefined;
    }
  };
  for (const configured of [python, process.env.ARCHITECTURE_ASSESSMENT_PYTHON, pythonExecutable]) {
    if (!configured) continue;
    const location = await fs.realpath(path.resolve(configured)).catch(() => undefined);
    if (location && !outsideWorkspace(location)) {
      warnings.push(`Ignoring configured Python interpreter "${configured}" inside the analyzed repository.`);
      continue;
    }
    const binary = location && await executable(location);
    if (binary || minMinor === undefined) return { configured, binary };
  }
  const directories = (process.env.PATH || "").split(path.delimiter).filter(directory => path.isAbsolute(directory));
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const name of ["python3.14", "python3.13", "python3.12", "python3.11", "python3.10", "python3"]) {
    for (const directory of directories) {
      const location = await fs.realpath(path.join(directory, name + suffix)).catch(() => undefined);
      const binary = location && outsideWorkspace(location) && await executable(location);
      if (binary) return { binary };
    }
  }
  return {};
}

async function pythonVersion(binary) {
  const { stdout, stderr } = await exec(binary, ["-I", "-S", "--version"], {
    cwd: os.tmpdir(), maxBuffer: 16 * 1024, timeout: 3000, windowsHide: true,
  });
  return /^Python\s+(\d+\.\d+(?:\.\d+)?\S*)/m.exec(stdout + "\n" + stderr)?.[1];
}

async function filesIn(root) {
  let found;
  let inventoryTruncated = false;
  try {
    const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", "ls-files",
      "-z", "--cached", "--others", "--exclude-standard", "--deduplicate", "--", "."],
    { cwd: root, maxBuffer: 16 * 1024 * 1024, timeout: 10_000, windowsHide: true });
    found = stdout.split("\0");
  } catch {
    found = [];
    const pending = [""];
    let entries = 0;
    while (pending.length && entries < LIMIT_INVENTORY) {
      const directory = pending.pop();
      let children;
      try {
        const absolute = path.join(root, directory);
        if (await fs.realpath(absolute) !== absolute) continue;
        children = await fs.readdir(absolute, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of children) {
        if (++entries > LIMIT_INVENTORY) {
          inventoryTruncated = true;
          break;
        }
        const relative = directory ? directory + "/" + entry.name : entry.name;
        if (!validFile(relative)) continue;
        if (entry.isDirectory()) pending.push(relative);
        else if (entry.isFile()) found.push(relative);
      }
    }
    inventoryTruncated ||= pending.length > 0;
  }
  return {
    truncated: inventoryTruncated || found.length > LIMIT_INVENTORY,
    files: [...new Set(found.slice(0, LIMIT_INVENTORY).filter(validFile))].sort(),
  };
}

function source(root, file, maxBytes) {
  return validFile(file) ? readSource(path.join(root, file), maxBytes) : undefined;
}

async function readSource(absolute, maxBytes = LIMIT_FILE_BYTES) {
  let handle;
  try {
    if (await fs.realpath(absolute) !== absolute) return undefined;
    handle = await fs.open(absolute, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead === stat.size) return bytes.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    if (handle) await handle.close();
  }
  return undefined;
}

function pythonJson(binary, script, input, maxBuffer = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ["-I", "-S", "-B", "-X", "utf8", "-c", script],
      { cwd: os.tmpdir(), maxBuffer, timeout: 15_000, windowsHide: true }, (error, stdout) => {
        if (error) return reject(error);
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      });
    child.stdin.on("error", () => { /* Exit and timeout are handled by execFile. */ });
    child.stdin.end(JSON.stringify(input));
  });
}

function packageId(directory) {
  return "component:" + directory;
}

function symbolId(file, key) {
  return "python:" + encodeURIComponent(file) + "#" + encodeURIComponent(key);
}

function fileId(file) {
  return "file:" + file;
}

function group(nodes, table, directory) {
  if (!directory || directory === ".") return undefined;
  const id = packageId(directory);
  if (!table.has(id)) {
    const parent = group(nodes, table, path.posix.dirname(directory));
    const node = { id, label: path.posix.basename(directory), kind: "component", parent };
    nodes.push(node);
    table.set(id, node);
  }
  return id;
}

function appendPython(facts, graph, table, add) {
  const byFile = new Map(facts.map(fact => [fact.file, fact]));
  const modules = new Map();
  const ambiguous = new Set();

  for (const fact of facts) {
    const { file, error } = fact;
    const node = { id: fileId(file), label: path.posix.basename(file), kind: "file",
      parent: group(graph.nodes, table, path.posix.dirname(file)), file, line: 1 };
    table.set(node.id, node);
    graph.nodes.push(node);
    if (error) continue;

    const packageFile = file.endsWith("/__init__.py") || file === "__init__.py";
    const prefix = file.split("/").slice(0, -1);
    let first = prefix.length;
    while (first > 0 && byFile.has(prefix.slice(0, first).join("/") + "/__init__.py")) first--;
    const basename = path.posix.basename(file, ".py");
    const canonical = [...prefix.slice(first), ...(packageFile ? [] : [basename])].join(".");
    const full = [...prefix, ...(packageFile ? [] : [basename])].join(".");
    fact.module = canonical || full;
    fact.package = packageFile ? fact.module : fact.module.split(".").slice(0, -1).join(".");
    for (const name of new Set([canonical, full])) {
      if (!name || ambiguous.has(name)) continue;
      if (modules.has(name)) {
        modules.delete(name);
        ambiguous.add(name);
      } else {
        modules.set(name, fact);
      }
    }

    fact.scope = new Map();
    fact.definition = new Map();
    const bindings = (owner) => {
      if (!fact.scope.has(owner)) fact.scope.set(owner, new Map());
      return fact.scope.get(owner);
    };
    for (const symbol of fact.symbols) {
      const id = symbolId(file, symbol.key);
      const node = { id, kind: symbol.kind, label: symbol.label,
        parent: symbol.owner ? symbolId(file, symbol.owner) : fileId(file),
        file, line: symbol.line, startLine: symbol.startLine, endLine: symbol.endLine, signature: symbol.signature || undefined };
      const bases = symbol.kind === 'class' ? (fact.classes ?? []).find(entry => entry.key === symbol.key)?.bases : null;
      if (bases?.length) node.bases = bases;
      table.set(id, node);
      graph.nodes.push(node);
      fact.definition.set(symbol.key, symbol);
      const scope = bindings(symbol.owner);
      // @overload stubs share the name of the real definition: the later, non-stub definition wins.
      if (scope.get(symbol.label)?.declaration?.overload) scope.delete(symbol.label);
      bind(scope, symbol.label, { symbol: node, fact, declaration: symbol });
    }
    for (const entry of fact.imports) {
      if (!entry.runtime) bind(bindings(entry.owner), entry.alias, { imported: entry, fact });
    }
    for (const entry of fact.assignments) bind(bindings(entry.owner), entry.name, { assignment: entry, fact });
    const assignmentLocations = new Set(fact.assignments.map(entry => entry.owner + "\0" + entry.name + "\0" + entry.line));
    for (const entry of fact.bindings) {
      if (!assignmentLocations.has(entry.owner + "\0" + entry.name + "\0" + entry.line)) {
        bind(bindings(entry.owner), entry.name, { shadowed: true, fact });
      }
    }
  }

  function bind(scope, name, value) {
    if (scope.has(name)) scope.set(name, { shadowed: true });
    else scope.set(name, value);
  }

  function importPath(entry, fact) {
    if (entry.module === null || entry.unresolved) return null;
    if (!entry.level) return entry.module;
    const parts = fact.package ? fact.package.split(".") : [];
    if (entry.level > parts.length) return null;
    const base = parts.slice(0, parts.length - entry.level + 1);
    return [...base, ...(entry.module ? [entry.module] : [])].join(".");
  }

  function lookup(fact, owner, name) {
    const origin = owner;
    while (owner) {
      const definition = fact.definition.get(owner);
      if (definition.kind !== "class" || owner === origin) {
        const value = fact.scope.get(owner)?.get(name);
        if (value) return value;
      }
      owner = definition.owner;
    }
    return fact.scope.get("")?.get(name);
  }

  // Looks a method up on a project class, then its bases left to right, depth first (cap 12, cycle guard).
  function findMethod(cls, name, skipOwn, depth, seen = new Set()) {
    const { fact, declaration } = cls;
    const id = fact.file + "\0" + declaration.key;
    if (seen.has(id) || seen.size >= 12) return undefined;
    seen.add(id);
    if (!skipOwn) {
      const own = fact.scope.get(declaration.key)?.get(name);
      if (own?.symbol && own.declaration?.kind === "method") return own;
    }
    const row = (fact.classes ?? []).find(entry => entry.key === declaration.key);
    for (const base of row?.bases ?? []) {
      const resolved = resolve(fact, declaration.owner, base.replace(/\[.*\]$/s, ""), true, depth + 1); // Base[T] is Base
      if (resolved?.symbol && resolved.declaration?.kind === "class") {
        const found = findMethod(resolved, name, false, depth, seen);
        if (found) return found;
      }
    }
    return undefined;
  }

  // --- types from annotations (parameters, attributes, return values) ------------------------
  const isClass = entry => Boolean(entry?.symbol && entry.declaration?.kind === "class");

  function splitTop(text, separator) {
    const parts = [];
    let level = 0, quote = "", start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote) { if (c === quote) quote = ""; continue; }
      if (c === "'" || c === '"') quote = c;
      else if (c === "[" || c === "(") level++;
      else if (c === "]" || c === ")") level--;
      else if (c === separator && level === 0) { parts.push(text.slice(start, i)); start = i + 1; }
    }
    parts.push(text.slice(start));
    return parts.map(part => part.trim());
  }

  // One class name from an annotation, or null when it names several candidates (no guessing).
  function annotationName(text) {
    let value = String(text ?? "").trim();
    for (let round = 0; round < 8 && value; round++) {
      value = value.replace(/^(['"])(.*)\1$/s, "$2").trim();
      const wrapped = /^(?:[\w.]+\.)?(Optional|Annotated|Union)\[(.*)\]$/s.exec(value);
      let parts = splitTop(value, "|");
      if (wrapped) {
        parts = splitTop(wrapped[2], ",");
        if (wrapped[1] !== "Union") parts = parts.slice(0, 1);
      } else if (parts.length === 1) break;
      parts = parts.filter(part => part.replace(/^(['"])(.*)\1$/s, "$2") !== "None");
      if (parts.length !== 1) return null;
      value = parts[0];
    }
    const found = /^([A-Za-z_][\w.]*)(?:\[.*\])?$/s.exec(value);
    return found ? found[1] : null;
  }

  function classFromAnnotation(fact, scope, text, depth) {
    const name = annotationName(text);
    if (!name) return undefined;
    const found = resolve(fact, scope, name, true, depth + 1);
    return isClass(found) ? found : undefined;
  }

  // The class an expression evaluates to: a constructor call, or a call to a function/method annotated `-> Cls`.
  function classOfCall(fact, owner, expression, depth) {
    const found = resolve(fact, owner, expression, false, depth + 1);
    if (isClass(found)) return found;
    if (found?.symbol && found.declaration?.returns) {
      return classFromAnnotation(found.fact, found.declaration.owner, found.declaration.returns, depth + 1);
    }
    return undefined;
  }

  function bindingCount(fact, owner, name) {
    if (!fact.bindingCounts) {
      fact.bindingCounts = new Map();
      for (const entry of fact.bindings) {
        const key = entry.owner + "\0" + entry.name;
        fact.bindingCounts.set(key, (fact.bindingCounts.get(key) ?? 0) + 1);
      }
    }
    return fact.bindingCounts.get(owner + "\0" + name) ?? 0;
  }

  // The class `self` stands for: that of the enclosing method, also from inside its local functions.
  function selfClassKey(fact, owner) {
    for (let key = owner; key; key = fact.definition.get(key)?.owner) {
      const context = fact.definition.get(key);
      if (!context) return null;
      if (context.kind === "method") return fact.definition.get(context.owner)?.kind === "class" ? context.owner : null;
      if (context.kind !== "function") return null;
    }
    return null;
  }

  // The class of a receiver name: self/cls, an annotated parameter, or a typed local.
  function receiverClass(fact, owner, head, depth) {
    if (head === "super()") return undefined;
    if (head === "self" || head === "cls") {
      const classKey = selfClassKey(fact, owner);
      return classKey ? { fact, declaration: fact.definition.get(classKey) } : undefined;
    }
    for (let key = owner; key; key = fact.definition.get(key)?.owner) {
      const definition = fact.definition.get(key);
      if (!definition || definition.kind === "class") return undefined;
      const parameter = definition.paramList?.find(item => item.name === head);
      if (parameter) {
        // Reassigned in the body: the annotation no longer proves the type.
        if (!parameter.type || bindingCount(fact, key, head) !== 1) return undefined;
        return classFromAnnotation(fact, definition.owner, parameter.type, depth);
      }
      const bound = fact.scope.get(key)?.get(head);
      if (!bound) continue;
      const entry = bound.assignment;
      if (!entry || key !== owner) return undefined;
      if (entry.annotation) return classFromAnnotation(fact, key, entry.annotation, depth);
      return entry.factory ? classOfCall(fact, key, entry.factory, depth) : undefined;
    }
    return undefined;
  }

  // The class of `self.<name>` on a project class, then its bases (cap 12, cycle guard).
  function attributeClass(cls, name, depth, seen = new Set()) {
    const { fact, declaration } = cls;
    const id = fact.file + "\0" + declaration.key;
    if (seen.has(id) || seen.size >= 12) return undefined;
    seen.add(id);
    const row = (fact.classes ?? []).find(entry => entry.key === declaration.key);
    if (row?.attrs && name in row.attrs) {
      const found = row.attrs[name];
      if (!found) return undefined;
      if (found.type) return classFromAnnotation(fact, declaration.key, found.type, depth);
      return found.factory ? classOfCall(fact, declaration.key, found.factory, depth) : undefined;
    }
    for (const base of row?.bases ?? []) {
      const resolved = resolve(fact, declaration.owner, base.replace(/\[.*\]$/s, ""), true, depth + 1); // Base[T] is Base
      if (isClass(resolved)) {
        const found = attributeClass(resolved, name, depth, seen);
        if (found) return found;
      }
    }
    return undefined;
  }

  function resolve(fact, owner, expression, hideSelf = false, depth = 0) {
    if (!expression || depth > 12) return undefined;
    // Chained call: the method on the class the inner call yields (constructor or `-> Cls`), inherited methods included.
    const chained = /^(.+)\(\)\.(\w+)$/.exec(expression);
    if (chained && chained[1] !== "super") {
      const cls = classOfCall(fact, owner, chained[1], depth);
      return cls ? findMethod(cls, chained[2], false, depth) : undefined;
    }
    const [head, ...tail] = expression.split(".");
    // Ported from CodeBoarding (MIT) © CodeBoarding contributors — static_analyzer/engine/edge_builder.py, call_graph_builder.py @ 2fbae6b7
    // (inherited methods, constructor-typed locals, super()).
    if (!hideSelf && tail.length === 1) {
      const classKey = selfClassKey(fact, owner);
      if (classKey && (head === "self" || head === "cls" || head === "super()")) {
        const own = { fact, declaration: fact.definition.get(classKey) };
        const found = findMethod(own, tail[0], head === "super()", depth);
        if (found) return found;
      } else if (!classKey && (head === "self" || head === "cls" || head === "super()")) {
        // not inside a method: fall through to normal lookup
      } else if (head !== "self" && head !== "cls" && head !== "super()") {
        const local = lookup(fact, owner, head);
        const entry = local?.assignment;
        if (entry && entry.owner === owner && owner) {
          const cls = resolve(local.fact, entry.owner, entry.factory, true, depth + 1);
          if (cls?.symbol && cls.declaration?.kind === "class") {
            const found = findMethod(cls, tail[0], false, depth);
            if (found) return found;
          }
        }
      }
    }
    if (!hideSelf && tail.length >= 1 && head !== "super()") {
      // Receiver typed by an annotation: p.m(), self.a.m(), self.a.b.m(), x.m() with x = f() / x: Cls.
      let cls = receiverClass(fact, owner, head, depth);
      for (let index = 0; cls && index < tail.length - 1; index++) cls = attributeClass(cls, tail[index], depth);
      const found = cls && findMethod(cls, tail[tail.length - 1], false, depth);
      if (found) return found;
    }
    const value = lookup(fact, owner, head);
    if (value?.imported) {
      const { imported } = value;
      const module = importPath(imported, fact);
      if (module === null) return undefined;
      const parts = [module, ...(imported.name ? [imported.name] : []), ...tail].filter(Boolean);
      if (!imported.name && !imported.alias_explicit && imported.module.includes(".")) {
        parts[0] = imported.module.split(".")[0];
      }
      const dotted = parts.join(".");
      if (dotted === "fastapi.FastAPI" || dotted === "fastapi.APIRouter") return { framework: dotted };
      for (let count = parts.length; count > 0; count--) {
        const target = modules.get(parts.slice(0, count).join("."));
        if (!target) continue;
        const remaining = parts.slice(count);
        if (!remaining.length) return { module: target };
        return resolve(target, "", remaining.join("."), true, depth + 1);
      }
      return undefined;
    }
    if (value?.symbol && tail.length === 1 && value.declaration.kind === "class") {
      return fact.scope.get(value.declaration.key)?.get(tail[0]);
    }
    return tail.length ? undefined : value;
  }

  function anchor(fact, owner, expression) {
    const located = resolve(fact, owner, expression);
    const entry = located?.assignment;
    if (!entry) return undefined;
    const framework = resolve(located.fact, entry.owner, entry.factory)?.framework;
    if (!framework || entry.prefix === null) return undefined;
    return { ...entry, fact: located.fact, framework,
      id: located.fact.file + "\0" + entry.owner + "\0" + entry.name };
  }

  let unresolvedCalls = 0;
  const mounts = new Map();
  const decorated = [];
  for (const fact of facts) {
    if (fact.error) continue;
    for (const entry of fact.imports) {
      if (entry.runtime) {
        const [binding, member] = entry.runtime.split(".");
        const location = lookup(fact, entry.owner, binding);
        if (entry.runtime === "__import__") {
          if (location) continue;
        } else {
          const imported = location?.imported;
          if (imported?.module !== "importlib" || imported.level ||
              (member ? imported.name !== null : imported.name !== "import_module")) continue;
        }
      }
      const module = importPath(entry, fact);
      const target = module !== null && (modules.get([module, entry.name].filter(Boolean).join(".")) || modules.get(module));
      if (target && target.file !== fact.file) {
        add({ kind: "import", source: fileId(fact.file), target: fileId(target.file), file: fact.file, line: entry.line });
      } else if (!target) {
        recordUnresolvedImport(graph.coverage, fact.file, entry.line, entry.module ?? "<dynamic>", entry.level);
      }
    }
    for (const call of fact.calls) {
      const target = resolve(fact, call.owner, call.callee)?.symbol;
      if (target) {
        add({ kind: "call", source: call.owner ? symbolId(fact.file, call.owner) : fileId(fact.file),
          target: target.id, file: fact.file, line: call.line });
      } else unresolvedCalls++;
    }
    for (const entry of fact.registrations) {
      const receiver = anchor(fact, entry.owner, entry.receiver);
      const router = anchor(fact, entry.owner, entry.router);
      if (receiver && router?.framework === "fastapi.APIRouter" && entry.prefix !== null) {
        if (!mounts.has(router.id)) mounts.set(router.id, []);
        mounts.get(router.id).push({ receiver, file: fact.file, line: entry.line, owner: entry.owner, prefix: entry.prefix });
      }
    }
    for (const entry of fact.routes) {
      if (!HTTP_METHOD.test(entry.method ?? "")) continue;
      const router = anchor(fact, entry.owner, entry.receiver);
      if (router) decorated.push({ router, fact, route: entry });
    }
  }

  function mountPaths(router) {
    const locations = [];
    const pending = [{ router, prefix: "", chain: [], visited: new Set() }];
    let work = 0;
    while (pending.length && locations.length < 100 && work++ < 5000) {
      const current = pending.pop();
      if (current.router.framework === "fastapi.FastAPI") {
        locations.push({ ...current, app: current.router });
        continue;
      }
      if (current.visited.has(current.router.id) || current.visited.size >= 8) continue;
      const visited = new Set(current.visited).add(current.router.id);
      for (const mount of (mounts.get(current.router.id) || []).slice(0, 100)) {
        pending.push({ router: mount.receiver, prefix: mount.prefix + current.router.prefix + current.prefix,
          chain: [...current.chain, mount], visited });
      }
    }
    if (pending.length) graph.coverage.truncated = true;
    return locations;
  }

  const endpoints = [];
  // Details for data journeys. They stay off the graph edges and nodes: the graph is stored and compared.
  const api = { endpoints: [], models: [], aliases: [], symbols: [], classes: [], calls: [], instantiations: [] };
  for (const fact of facts) {
    if (fact.error) continue;
    for (const model of fact.models ?? []) api.models.push({ file: fact.file, ...model });
    for (const alias of fact.aliases ?? []) api.aliases.push({ file: fact.file, ...alias });
    for (const symbol of fact.symbols) {
      if (symbol.kind === "class") continue;
      api.symbols.push({ file: fact.file, key: symbol.key, label: symbol.label, kind: symbol.kind, line: symbol.line,
        startLine: symbol.startLine, endLine: symbol.endLine, parameters: symbol.parameters, returns: symbol.returns,
        paramList: symbol.paramList ?? [] });
    }
    for (const row of fact.classes ?? []) api.classes.push({ file: fact.file, ...row });
  }
  // Calls on a parameter (param.method(...)) and constructor calls of known classes: the evidence for port bridges.
  const classLabels = new Set(api.classes.map(row => row.label));
  const sites = new Map();
  for (const fact of facts) {
    if (fact.error) continue;
    for (const call of fact.calls) {
      const parts = call.callee.split(".");
      const owner = call.owner && fact.definition.get(call.owner);
      if (parts.length === 2 && owner?.paramList?.some(param => param.name === parts[0]) && api.calls.length < 20000) {
        api.calls.push({ file: fact.file, owner: call.owner, callee: call.callee, line: call.line });
      }
      const label = parts.at(-1);
      if (classLabels.has(label)) {
        const key = label + "\0" + fact.file;
        if (!sites.has(key) && api.instantiations.length < 5000) {
          sites.set(key, true);
          api.instantiations.push({ label, file: fact.file, line: call.line });
        }
      }
    }
  }
  const mounted = new Map();
  routes: for (const { router, fact, route } of decorated) {
    if (!mounted.has(router.id)) mounted.set(router.id, mountPaths(router));
    for (const location of mounted.get(router.id)) {
      if (endpoints.length >= LIMIT_ENDPOINTS) {
        graph.coverage.truncated = true;
        break routes;
      }
      const mount = location.chain[0];
      const endpoint = {
        method: route.method, route: location.prefix + route.path || "/",
        target: symbolId(fact.file, route.key), targetFile: fact.file,
        targetLine: fact.definition.get(route.key).line, decoratorLine: route.line,
        registrationFile: mount?.file ?? fact.file,
        registrationLine: mount?.line ?? route.line,
      };
      if (location.chain.length > 1) {
        endpoint.registrations = location.chain.map(item => ({ file: item.file, line: item.line }));
      }
      if (!endpoint.route.startsWith("/")) continue;
      endpoints.push(endpoint);
      api.endpoints.push({ method: route.method, route: endpoint.route, file: fact.file, line: endpoint.targetLine,
        decoratorLine: route.line, key: route.key, function: fact.definition.get(route.key).label,
        responseModel: route.responseModel ?? null, statusCode: route.statusCode ?? null,
        operationId: route.operationId ?? null, responseKeys: route.responseKeys ?? [],
        params: route.params ?? [], returns: route.returns ?? null });
      const registration = mount ?? location.app;
      const registerFile = mount?.file ?? location.app.fact.file;
      add({ kind: "route", source: registration.owner ? symbolId(registerFile, registration.owner) : fileId(registerFile),
        ...endpoint, file: endpoint.registrationFile, line: endpoint.registrationLine,
        description: `${endpoint.method} ${endpoint.route} · FastAPI route declaration` });
      const appDirectory = path.posix.dirname(location.app.fact.file);
      if (appDirectory !== ".") {
        const topLevel = table.get(packageId(appDirectory.split("/")[0]));
        if (topLevel && topLevel.label !== "FastAPI backend") {
          Object.assign(topLevel, { label: "FastAPI backend", file: location.app.fact.file, line: location.app.line,
            description: "FastAPI application and supporting Python modules." });
        }
      }
    }
  }
  return { endpoints, unresolvedCalls, api };
}

function manifestPattern(pattern) {
  if (typeof pattern !== "string" || pattern.startsWith("!") || !/^[\w./*-]+$/.test(pattern)) return undefined;
  return new RegExp("^" + pattern.replace(/^\.\//, "").replace(/\/$/, "").split("/").map(part =>
    part === "**" ? ".*" : part.replace(/\./g, "\\.").replace(/\*/g, "[^/]*")).join("/") + "$");
}

function lineAt(text, index) {
  return index < 0 ? 1 : text.slice(0, index).split(/\r\n|\n|\r/).length;
}

async function workspaces(root, files, graph, table, add, hash) {
  const readManifest = async (file) => {
    const bytes = await source(root, file, 128 * 1024);
    if (!bytes) return undefined;
    try {
      return { json: JSON.parse(bytes.toString("utf8")), text: bytes.toString("utf8") };
    } catch {
      return undefined;
    }
  };
  const registry = new Map();
  const rootFile = files.includes("package.json") && await readManifest("package.json");
  const declared = rootFile?.json?.workspaces;
  const patterns = (Array.isArray(declared) ? declared : declared?.packages);
  if (!Array.isArray(patterns)) return registry;
  const globs = patterns.map(manifestPattern).filter(Boolean);
  if (!globs.length) return registry;
  hash.update(JSON.stringify(["package.json", rootFile.text]));
  const candidates = [];
  const duplicates = new Set();
  const seen = new Set();
  for (const file of files.filter(file => file.endsWith("/package.json")).slice(0, LIMIT_FILES)) {
    const directory = path.posix.dirname(file);
    if (!globs.some(glob => glob.test(directory))) continue;
    const manifest = await readManifest(file);
    const name = manifest?.json?.name;
    if (typeof name !== "string" || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]{1,100}$/i.test(name)) continue;
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
    candidates.push({ file, directory, name, ...manifest });
  }

  const collapsed = new Set();
  for (const candidate of candidates) {
    const { file, directory, name, text } = candidate;
    if (duplicates.has(name)) continue;
    const id = group(graph.nodes, table, directory);
    const node = table.get(id);
    let parent = node.parent;
    while (parent) {
      collapsed.add(parent);
      parent = table.get(parent)?.parent;
    }
    Object.assign(node, { label: name, parent: undefined, file, line: lineAt(text, text.indexOf('"name"')),
      description: "npm workspace package declared in the repository manifest." });
    registry.set(name, { id, ...candidate });
    hash.update(JSON.stringify([file, text]));
  }

  // Package roots are promoted so the overview contains architectural units.
  // Hide only directory shells emptied by promotion.
  let dirty = true;
  while (dirty) {
    dirty = false;
    const parents = new Set(graph.nodes.map(node => node.parent));
    graph.nodes = graph.nodes.filter(node => {
      if (collapsed.has(node.id) && !parents.has(node.id) && !node.file) {
        table.delete(node.id);
        dirty = true;
        return false;
      }
      return true;
    });
  }

  for (const item of registry.values()) {
    const { dependencies, peerDependencies, optionalDependencies } = item.json;
    for (const name of Object.keys({ ...dependencies, ...peerDependencies, ...optionalDependencies })) {
      const target = registry.get(name);
      if (!target || target.id === item.id) continue;
      add({ kind: "dependency", source: item.id, target: target.id, file: item.file,
        line: lineAt(item.text, item.text.indexOf(JSON.stringify(name))),
        description: "Declares an npm workspace dependency." });
    }
  }
  return registry;
}

function scriptFacts(file, text, nodeLines) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports = [];
  const assignments = new Map();
  const requests = [];
  const bindings = new Map();
  const scopeBindings = new Map();
  const clientTypes = new Map();
  const reexports = new Map();
  const line = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;

  function recordBinding(node) {
    if (!node.name || !ts.isIdentifier(node.name)) return;
    const name = node.name.text;
    bindings.set(name, (bindings.get(name) || 0) + 1);
    let declaration = node;
    while (ts.isBindingElement(declaration) || ts.isBindingPattern(declaration)) declaration = declaration.parent;
    const functionScope = ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) && !(declaration.parent.flags & ts.NodeFlags.BlockScoped);
    let scope = declaration.parent;
    while (scope && !(ts.isSourceFile(scope) || ts.isFunctionLike(scope) || !functionScope &&
      (ts.isBlock(scope) || ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope) ||
        ts.isCatchClause(scope) || ts.isCaseBlock(scope)))) scope = scope.parent;
    if (!scopeBindings.has(scope)) scopeBindings.set(scope, new Map());
    const names = scopeBindings.get(scope);
    names.set(name, names.has(name) ? null : node);
  }

  function clientParameterType(node, name) {
    for (let scope = node.parent; scope; scope = scope.parent) {
      const names = scopeBindings.get(scope);
      if (!names?.has(name)) continue;
      const binding = names.get(name);
      const type = binding && ts.isParameter(binding) && binding.type;
      return type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName.text : undefined;
    }
  }

  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const module = node.moduleSpecifier.text;
      const position = line(node.moduleSpecifier);
      const names = new Map();
      const types = new Map();
      const clause = node.importClause;
      if (!clause?.isTypeOnly && clause?.name) names.set(clause.name.text, "default");
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const item of clause.namedBindings.elements) {
          const original = item.propertyName?.text ?? item.name.text;
          types.set(item.name.text, original);
          if (!clause.isTypeOnly && !item.isTypeOnly) names.set(item.name.text, original);
        }
      }
      imports.push({ module, line: position, names, types });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      imports.push({ module: node.moduleSpecifier.text, line: line(node.moduleSpecifier), names: new Map() });
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const item of node.exportClause.elements) {
          reexports.set(item.name.text, { module: node.moduleSpecifier.text, name: item.propertyName?.text ?? item.name.text });
        }
      }
    } else if (ts.isTypeAliasDeclaration(node) && ts.isTypeReferenceNode(node.type) &&
        node.type.typeName.getText(source) === "ReturnType" && ts.getModifiers(node)?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)) {
      const [argument] = node.type.typeArguments ?? [];
      if (argument && ts.isTypeQueryNode(argument) && ts.isIdentifier(argument.exprName)) {
        clientTypes.set(node.name.text, argument.exprName.text);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const returns = node.body.statements.filter(ts.isReturnStatement);
      const value = returns.length === 1 && returns[0].expression;
      if (value && ts.isCallExpression(value) && ts.isIdentifier(value.expression)) {
        assignments.set(node.name.text, { factory: value.expression.text, wrapper: true });
      }
    } else if (ts.isVariableStatement(node)) {
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
      const exported = ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
      for (const declaration of node.declarationList.declarations) {
        const value = declaration.initializer;
        if (isConst && ts.isIdentifier(declaration.name) && value && ts.isCallExpression(value) &&
            ts.isIdentifier(value.expression)) {
          assignments.set(declaration.name.text, { factory: value.expression.text, exported });
        }
      }
    }
  }

  const visit = (node, owner) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
      const name = node.name?.getText(source) ?? node.parent?.name?.getText(source);
      const candidates = nodeLines.get(line(node)) || [];
      owner = (candidates.find(candidate => candidate.label === name) ??
        (name ? undefined : candidates.find(candidate => candidate.label === "default export")))?.id ?? owner;
    }
    if (ts.isBindingElement(node) || ts.isParameter(node) || ts.isVariableDeclaration(node) ||
        ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isImportClause(node) ||
        ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) {
      recordBinding(node);
    }
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      const requestPath = literal(node.arguments[0]);
      if (requestPath?.startsWith("/") && !requestPath.startsWith("//")) {
        if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && HTTP_METHOD.test(target.name.text)) {
          const client = target.expression.text;
          requests.push({ owner, line: line(node), method: target.name.text, route: requestPath, client, node });
        } else if (ts.isIdentifier(target) && target.text === "fetch") {
          const config = node.arguments[1];
          let method = !config ? "GET" : undefined;
          if (config && ts.isObjectLiteralExpression(config) && config.properties.every(ts.isPropertyAssignment)) {
            const keys = config.properties.filter(item => item.name?.getText(source).replace(/^["']|["']$/g, "") === "method");
            if (!keys.length) method = "GET";
            else if (keys.length === 1) method = literal(keys[0].initializer)?.toUpperCase();
          }
          if (method && HTTP_METHOD.test(method)) requests.push({ owner, line: line(node), method, route: requestPath });
        }
      }
    }
    ts.forEachChild(node, child => visit(child, owner));
  };
  visit(source, fileId(file));
  return { imports, assignments, clientTypes, reexports, requests: requests.flatMap(({ node, ...request }) => {
    const clientType = request.client && clientParameterType(node, request.client);
    const unshadowed = request.client ? bindings.get(request.client) === 1 : !bindings.has("fetch");
    return clientType || unshadowed ? [{ ...request, clientType }] : [];
  }) };
}

// Imported names that nothing in the same file reads. Conservative: a name counts as used
// if it appears anywhere else in the file, including type positions and JSX tags.
function unusedScriptImports(file, source) {
  const declared = [];
  const used = new Set();
  let jsx = false;
  const walk = node => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause || !ts.isStringLiteralLike(node.moduleSpecifier)) return;
      const entry = (name) => declared.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        name, module: node.moduleSpecifier.text });
      if (clause.name) entry(clause.name.text);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) entry(clause.namedBindings.name.text);
      else if (clause.namedBindings) for (const item of clause.namedBindings.elements) entry(item.name.text);
      return;
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) jsx = true;
    if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) used.add(node.text);
    ts.forEachChild(node, walk);
  };
  walk(source);
  // The classic JSX runtime reads React without naming it.
  return declared.filter(item => !used.has(item.name) && !(jsx && item.name === "React"));
}

// Names each import statement takes from a module: [{file, line, name}], line as in the import edge
// (the module specifier's line). A default import is recorded under its local name.
function scriptImportedNames(file, source) {
  const out = [];
  for (const node of source.statements) {
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      // A barrel re-export takes the named symbols (or all of them with `export *`) from the other file.
      const at = source.getLineAndCharacterOfPosition(node.moduleSpecifier.getStart(source)).line + 1;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const item of node.exportClause.elements) out.push({ file, line: at, name: item.propertyName?.text ?? item.name.text });
      } else if (!node.exportClause) out.push({ file, line: at, name: "*" });
      continue;
    }
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier) || !node.importClause) continue;
    const line = source.getLineAndCharacterOfPosition(node.moduleSpecifier.getStart(source)).line + 1;
    const clause = node.importClause;
    if (clause.name) out.push({ file, line, name: "default" });
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const item of clause.namedBindings.elements) out.push({ file, line, name: item.propertyName?.text ?? item.name.text });
    }
  }
  return out;
}

// Identifiers a script file reads (anything but a declaration's own name or a property name), string literals that
// look like a name (lookup tables, `getattr`-style access), and the name its default export carries when it has one.
// Names only, no source text.
const NAME_LIKE = /^[A-Za-z_$][\w$]*$/;
function scriptReferences(file, source) {
  const names = new Set();
  let defaultExport = null;
  const decorated = [];
  const declares = (parent, node) => parent.name === node && (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) ||
    ts.isVariableDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isParameter(parent));
  const walk = node => {
    if (ts.isImportDeclaration(node)) return;
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name &&
      node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) defaultExport = node.name.text;
    if (ts.isExportAssignment(node) && !node.isExportEquals && ts.isIdentifier(node.expression)) defaultExport = node.expression.text;
    if (ts.ts_decorated?.(node) ?? (ts.canHaveDecorators?.(node) && ts.getDecorators(node)?.length)) {
      decorated.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    if (ts.isIdentifier(node) && !declares(node.parent, node)) names.add(node.text); // property-access names count too
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.length <= 200 && NAME_LIKE.test(node.text)) names.add(node.text);
    ts.forEachChild(node, walk);
  };
  walk(source);
  return { names: [...names].sort(), defaultExport, decorated };
}

// The three script collectors over one parse of the file.
function scriptFileFacts(file, text, parse = (name, body) => ts.createSourceFile(name, body, ts.ScriptTarget.Latest, true)) {
  const source = parse(file, text);
  return { unusedImports: unusedScriptImports(file, source), importedNames: scriptImportedNames(file, source),
    references: scriptReferences(file, source) };
}

function normalizeRoute(route) {
  return route.split(/[?#]/)[0];
}

function routeIndex(endpoints) {
  const exact = new Map();
  const templates = new Map();
  for (const endpoint of endpoints) {
    const key = endpoint.method + " " + endpoint.route;
    if (!exact.has(key)) exact.set(key, []);
    exact.get(key).push(endpoint);
    if (!endpoint.route.includes("{")) continue;
    const segments = endpoint.route.split("/");
    const structural = endpoint.method + ":" + segments.length;
    if (!templates.has(structural)) templates.set(structural, []);
    templates.get(structural).push({ endpoint, segments });
  }
  return (request) => {
    const requested = normalizeRoute(request.route);
    const matches = exact.get(request.method + " " + requested);
    if (matches) return matches;
    const client = requested.split("/");
    const comparable = templates.get(request.method + ":" + client.length) || [];
    return comparable.filter(({ segments }) => segments.every((segment, index) =>
      segment === client[index] || (/^\{[\w-]+\}$/.test(segment) && Boolean(client[index]))))
      .map(({ endpoint }) => endpoint);
  };
}

async function connectClients(root, graph, workspace, endpoints, add) {
  if (!workspace.size && !endpoints.length) return 0;
  const lines = new Map();
  for (const node of graph.nodes) {
    if (!node.file || !JS_SOURCE.test(node.file)) continue;
    if (!lines.has(node.file)) lines.set(node.file, new Map());
    const positions = lines.get(node.file);
    if (node.kind === "file") continue;
    if (!positions.has(node.line)) positions.set(node.line, []);
    positions.get(node.line).push(node);
  }
  const facts = new Map();
  let total = 0;
  for (const [file, positions] of lines) {
    if (total > LIMIT_SOURCE_BYTES) break;
    const text = await source(root, file);
    if (!text) continue;
    total += text.length;
    facts.set(file, scriptFacts(file, text.toString("utf8"), positions));
  }

  function resolveLocal(file, specifier) {
    const pkg = workspace.get(specifier);
    const exports = pkg?.json.exports;
    const entry = typeof exports === "string" ? exports : exports?.["."] ?? pkg?.json.types ?? pkg?.json.main ?? "./index";
    const absolute = specifier.startsWith(".") ? path.posix.join(path.posix.dirname(file), specifier) :
      pkg && typeof entry === "string" && entry.startsWith("./") ? path.posix.join(pkg.directory, entry) : undefined;
    if (!absolute || (pkg && !absolute.startsWith(pkg.directory + "/"))) return undefined;
    const stem = absolute.replace(/\.(?:[cm]?js|jsx)$/i, "");
    for (const option of [absolute, stem + ".ts", stem + ".tsx", stem + ".js", stem + ".jsx",
      stem + ".mts", stem + ".cts", stem + "/index.ts", stem + "/index.tsx", stem + "/index.js"]) {
      if (facts.has(option)) return option;
    }
    return undefined;
  }

  const recognizedFactory = (record, name) => record.imports.some(item => {
    const original = item.names.get(name);
    return (item.module === "openapi-fetch" && ["default", "createClient"].includes(original)) ||
      (/(?:^|\/)api-client$/.test(item.module) && ["createApiClient", "createClient"].includes(original));
  });
  function isClientType(file, name, depth = 0) {
    if (!file || depth >= 8) return false;
    const record = facts.get(file);
    const factory = record.clientTypes.get(name);
    const innerFactory = record.assignments.get(factory)?.factory;
    if (factory) return recognizedFactory(record, factory) || Boolean(innerFactory && recognizedFactory(record, innerFactory));
    const exported = record.reexports.get(name);
    return Boolean(exported && isClientType(resolveLocal(file, exported.module), exported.name, depth + 1));
  }
  const isClient = (file, record, { client: name, clientType }) => {
    if (clientType) return record.imports.some(item => {
      const original = item.types?.get(clientType);
      return original && isClientType(resolveLocal(file, item.module), original);
    });
    const assignment = record.assignments.get(name);
    if (assignment && !assignment.wrapper && recognizedFactory(record, assignment.factory)) return true;
    return record.imports.some(item => {
      const original = item.names.get(name);
      const target = original && facts.get(resolveLocal(file, item.module));
      const declared = target && target.assignments.get(original);
      return declared?.exported && recognizedFactory(target, declared.factory);
    });
  };

  const endpointCandidates = routeIndex(endpoints);
  let matches = 0;
  for (const [file, record] of facts) {
    for (const item of record.imports) {
      const manifest = [...workspace.values()].find(candidate =>
        item.module === candidate.name || item.module.startsWith(candidate.name + "/"));
      if (manifest) add({ kind: "import", source: fileId(file), target: manifest.id, file, line: item.line,
        description: "Import refers to this npm workspace package." });
    }
    for (const request of record.requests) {
      if (request.client && !isClient(file, record, request)) continue;
      const candidates = endpointCandidates(request);
      if (candidates.length !== 1) continue;
      const endpoint = candidates[0];
      add({ kind: "http", source: request.owner, ...endpoint, file, line: request.line, confidence: "inferred",
        description: `${endpoint.method} ${endpoint.route} · Static method/path match. Runtime destination may differ.` });
      matches++;
    }
  }
  return matches;
}

async function augment(directory, input, pythonOptions = {}) {
  const root = await fs.realpath(directory);
  const graph = { ...input, nodes: input.nodes.map(node => ({ ...node })), edges: [...input.edges],
    warnings: [...input.warnings], coverage: { ...input.coverage, languages: [...input.coverage.languages],
      unresolvedImportSites: [...(input.coverage.unresolvedImportSites ?? [])],
      parseFailures: [...(input.coverage.parseFailures ?? [])] } };
  graph.sourceHashes = Object.assign(Object.create(null), input.sourceHashes);
  Object.defineProperty(graph, "pythonOptions", { value: pythonOptions });
  const table = new Map(graph.nodes.map(node => [node.id, node]));
  let newEdges = 0;
  const add = (edge) => {
    if (newEdges < LIMIT_EDGES) {
      graph.edges.push(edge);
      newEdges++;
    } else graph.coverage.truncated = true;
  };
  const { files, truncated } = await filesIn(root);
  if (truncated) graph.coverage.truncated = true;
  const hash = createHash("sha256").update(graph.sourceHash ?? "");
  const sources = [];
  let bytes = 0;
  let skipped = 0;
  let pythonCapped = false; // the file or byte limit cut the Python sources short
  for (const file of files.filter(file => /\.py$/i.test(file))) {
    if (sources.length >= LIMIT_FILES || bytes >= LIMIT_SOURCE_BYTES) {
      skipped++;
      pythonCapped = true;
      continue;
    }
    const contents = await source(root, file);
    if (!contents || bytes + contents.length > LIMIT_SOURCE_BYTES) {
      skipped++;
      pythonCapped ||= Boolean(contents);
      continue;
    }
    bytes += contents.length;
    sources.push([file, contents.toString("base64")]);
    graph.sourceHashes[file] = createHash("sha256").update(contents).digest("hex");
    hash.update(JSON.stringify([file, sources.at(-1)[1]]));
  }
  let endpoints = [];
  let pythonFacts = [];
  if (sources.length) {
    const { binary, configured } = await interpreter(root, pythonOptions, graph.warnings);
    let facts;
    try {
      if (binary) {
        const version = await pythonVersion(binary);
        if (!version) throw new Error("Python did not report a version.");
        const result = await pythonJson(binary, PYTHON_INSPECTOR, sources);
        if (!Array.isArray(result)) throw new Error("Python did not return a source analysis.");
        facts = result;
        graph.coverage.pythonVersion = version;
        const [major, minor] = version.split(".").map(Number);
        if (major < 3 || (major === 3 && minor < 10)) {
          graph.warnings.push(`Python ${version} is older than 3.10. Newer syntax may fail to parse.`);
        }
      }
    } catch {
      if (!configured) {
        graph.warnings.push("Python source analysis did not finish. The JavaScript and TypeScript map is still available.");
      }
    }
    if (configured && !facts) {
      graph.warnings.push(`Configured Python interpreter "${configured}" is unusable. Python source analysis was skipped.`);
    } else if (!binary) {
      graph.warnings.push("Python source analysis requires python3 with the standard library.");
    }
    if (facts) {
      pythonFacts = facts;
      const parsed = appendPython(facts, graph, table, add);
      endpoints = parsed.endpoints;
      Object.defineProperty(graph, "pythonApi", { value: parsed.api, enumerable: false });
      if (!graph.coverage.languages.includes("Python")) graph.coverage.languages.push("Python");
      graph.coverage.filesAnalyzed += facts.length;
      graph.coverage.unresolvedCalls += parsed.unresolvedCalls;
      graph.coverage.pythonFiles = facts.length;
      graph.coverage.fastApiRoutes = endpoints.length;
      const failed = facts.filter(fact => fact.error && !fact.truncated);
      const beyondBudget = facts.filter(fact => fact.truncated).length;
      if (failed.length) {
        graph.coverage.parseFailures.push(...failed.map(fact => fact.file));
        graph.coverage.incomplete = true;
        graph.warnings.push(`Python syntax could not be parsed in ${failed.length} file(s).`);
      }
      if (beyondBudget) {
        graph.coverage.truncated = true;
        graph.warnings.push(`Python analysis reached the fact limit for ${beyondBudget} file(s).`);
      }
      graph.warnings = graph.warnings.filter(warning => warning !== "No supported TypeScript or JavaScript source files found.");
    } else {
      graph.coverage.filesSkipped += sources.length;
      graph.coverage.truncated = true;
    }
  }
  if (skipped) {
    graph.coverage.filesSkipped += skipped;
    graph.coverage.truncated = true;
    graph.warnings.push(`Python analysis skipped ${skipped} source candidate(s) because of file access or size limits.`);
  }

  const unusedImports = [];
  const importedNames = [];
  const references = [];
  const defaultExports = [];
  for (const fact of pythonFacts) {
    // A file past the fact budget has no facts, but its names still count as references (tests use the code).
    if (fact.error && Array.isArray(fact.names)) references.push({ file: fact.file, names: fact.names, decorated: [] });
    if (fact.error) continue;
    const isInit = /(?:^|\/)__init__\.py$/.test(fact.file);
    const used = new Set(fact.used);
    for (const entry of isInit ? [] : fact.imports) {
      if (!entry.alias || entry.alias === "*" || entry.module === "__future__" || used.has(entry.alias)) continue;
      const module = ".".repeat(entry.level ?? 0) + (entry.module ?? "");
      unusedImports.push({ file: fact.file, line: entry.line, name: entry.alias, module });
    }
    references.push({ file: fact.file, names: [...new Set([...fact.used, ...(fact.attrs ?? []), ...(fact.literals ?? [])])].sort(),
      decorated: fact.decorated ?? [] });
    for (const entry of fact.imports) {
      if (entry.name && entry.name !== "*") importedNames.push({ file: fact.file, line: entry.line, name: entry.name });
    }
  }
  let scriptBytes = 0;
  let referencesIncomplete = pythonCapped;
  for (const node of graph.nodes) {
    if (node.kind !== "file" || !node.file || !JS_SOURCE.test(node.file)) continue;
    if (scriptBytes > LIMIT_SOURCE_BYTES) {
      referencesIncomplete = true; // names used only in the unread files are not seen
      continue;
    }
    const text = await source(root, node.file);
    if (!text) continue;
    scriptBytes += text.length;
    const collected = scriptFileFacts(node.file, text.toString("utf8"));
    unusedImports.push(...collected.unusedImports);
    importedNames.push(...collected.importedNames);
    const refs = collected.references;
    references.push({ file: node.file, names: refs.names, decorated: refs.decorated });
    if (refs.defaultExport) defaultExports.push({ file: node.file, name: refs.defaultExport });
  }
  graph.references = references;
  if (referencesIncomplete) graph.referencesIncomplete = true;
  graph.defaultExports = defaultExports;
  graph.importedNames = importedNames.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
  graph.unusedImports = unusedImports.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);

  const workspace = await workspaces(root, files, graph, table, add, hash);
  graph.coverage.workspacePackages = workspace.size;
  if (workspace.size) {
    graph.coverage.workspacePackageRoots = [...workspace.values()].map(({ name, directory }) => ({ name, directory }));
  }
  graph.coverage.httpMatches = await connectClients(root, graph, workspace, endpoints, add);
  graph.coverage.parseFailures.sort();
  graph.sourceHash = hash.digest("hex");
  return graph;
}

module.exports = { augment, interpreter, pythonJson, readSource, scriptFileFacts };
