import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PythonOccurrence, PythonSourceSpan } from "./python-source-facts.js";

const execFileAsync = promisify(execFile);

type CallSite = {
  readonly span: PythonSourceSpan;
  readonly callee: { readonly name: string; readonly span: PythonSourceSpan } | null;
  readonly supportedShape: boolean;
  readonly positionalArguments: number;
};
type BodyGap = { readonly reason: string; readonly span: PythonSourceSpan; readonly site: CallSite | null };
type CallBody = {
  readonly positionalParameters: number | null;
  readonly signatureVerified: boolean;
  readonly declarationVerified: boolean;
  readonly site: CallSite | null;
  readonly gap: BodyGap | null;
  readonly unreachable: readonly PythonSourceSpan[];
};

const inspect = String.raw`
import ast, base64, io, json, symtable, sys, tokenize

job = json.load(sys.stdin)
raw = base64.b64decode(job["source"])
encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
with io.TextIOWrapper(io.BytesIO(raw), encoding=encoding) as stream:
    source = stream.read()
lines = source.split("\n")
tree = ast.parse(source, filename=job["file"])
root = symtable.symtable(source, job["file"], "exec")
words = list(tokenize.generate_tokens(io.StringIO(source).readline))

def point(line, byte_column):
    prefix = lines[line - 1].encode("utf-8")[:byte_column].decode("utf-8")
    return {"line": line, "utf8ByteColumn": byte_column, "codePointColumn": len(prefix) + 1,
            "utf16Column": len(prefix.encode("utf-16-le")) // 2 + 1}

def token_point(p):
    line, col = p
    return point(line, len(lines[line - 1][:col].encode("utf-8")))

def span(node):
    return {"start": point(node.lineno, node.col_offset), "end": point(node.end_lineno, node.end_col_offset)}

def header(node):
    return (type(node) is ast.FunctionDef and not node.decorator_list and not getattr(node, "type_params", [])
            and node.returns is None and not node.args.defaults and not any(node.args.kw_defaults)
            and not any(isinstance(arg, ast.arg) and arg.annotation is not None for arg in ast.walk(node.args)))

def module_shape(node):
    if header(node):
        return True
    if type(node) is ast.ClassDef:
        return (not node.decorator_list and not node.bases and not node.keywords and not getattr(node, "type_params", [])
                and all(type(stmt) is ast.Pass or header(stmt)
                        or type(stmt) is ast.Expr and type(stmt.value) is ast.Constant for stmt in node.body))
    if type(node) in (ast.Import, ast.ImportFrom):
        return all(alias.name != "*" for alias in node.names)
    if type(node) is ast.Assign:
        return type(node.value) is ast.Constant and all(type(target) is ast.Name for target in node.targets)
    if type(node) is ast.Delete:
        return all(type(target) is ast.Name for target in node.targets)
    return type(node) is ast.Pass or type(node) is ast.Expr and type(node.value) is ast.Constant

def binds(node, name):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return node.name == name
    if type(node) in (ast.Import, ast.ImportFrom):
        return any((alias.asname or (alias.name.split(".")[0] if type(node) is ast.Import else alias.name)) == name
                   for alias in node.names)
    if type(node) in (ast.Assign, ast.Delete):
        return any(type(target) is ast.Name and target.id == name for target in node.targets)
    return False

claim = job["declaration"]
selected = []
for node in tree.body:
    if not header(node) or node.name != claim["name"]:
        continue
    start = (node.lineno, point(node.lineno, node.col_offset)["codePointColumn"] - 1)
    head = [word for word in words if word.type == tokenize.NAME and word.start >= start][:2]
    if (len(head) == 2 and head[0].string == "def" and head[1].string == claim["spelling"]
            and {"start": token_point(head[1].start), "end": token_point(head[1].end)} == claim["span"]):
        selected.append(node)

result = {"positionalParameters": None, "signatureVerified": False, "declarationVerified": False,
          "site": None, "gap": None, "unreachable": []}

def done():
    print(json.dumps(result))
    sys.exit(0)

if len(selected) != 1 or any(not module_shape(stmt) or binds(stmt, claim["name"])
                            for stmt in tree.body if stmt is not selected[0]):
    done()
owner = selected[0]
blocks = [child for child in root.get_children() if child.get_type() == "function"
          and child.get_name() == owner.name and child.get_lineno() == owner.lineno]
if len(blocks) != 1:
    done()
result["declarationVerified"] = True
args = owner.args
if args.vararg or args.kwarg or args.kwonlyargs:
    done()
parameters = [*args.posonlyargs, *args.args]
result["signatureVerified"] = True
result["positionalParameters"] = len(parameters)
initialized = {arg.arg for arg in parameters}
constant_types = (type(None), bool, int, float, str)
block = blocks[0]

def simple(expr):
    return ((type(expr) is ast.Name and isinstance(expr.ctx, ast.Load))
            or (type(expr) is ast.Constant and type(expr.value) in constant_types))

def call_site(node, supported):
    func = node.func
    return {"span": span(node), "callee": {"name": func.id, "span": span(func)} if type(func) is ast.Name else None,
            "supportedShape": supported, "positionalArguments": len(node.args)}

def stop(reason, node, site=None):
    result["gap"] = {"reason": reason, "span": span(node), "site": site}
    done()

for offset, stmt in enumerate(owner.body):
    if type(stmt) is ast.Pass:
        continue
    returning = type(stmt) is ast.Return
    assignment = type(stmt) is ast.Assign and len(stmt.targets) == 1 and type(stmt.targets[0]) is ast.Name
    if not returning and not assignment:
        calls = sorted((node for node in ast.walk(stmt) if type(node) is ast.Call),
                       key=lambda node: (node.lineno, node.col_offset))
        stop("unsupported_call_shape", stmt, call_site(calls[0], False) if calls else None)
    value = stmt.value
    if type(value) is ast.Call:
        supported = type(value.func) is ast.Name and not value.keywords and all(simple(arg) for arg in value.args)
        site = call_site(value, supported)
        if not supported:
            stop("unsupported_call_shape", value, site)
        if assignment and stmt.targets[0].id in initialized:
            stop("unsupported_rebinding", stmt.targets[0], site)
        if block.lookup(value.func.id).is_local() and value.func.id not in initialized:
            stop("callee_read_unproven", value.func, site)
        for arg in value.args:
            if type(arg) is ast.Name and arg.id not in initialized:
                stop("name_read_unproven", arg, site)
        if result["site"] is not None:
            stop("unsupported_multiple_calls", value, site)
        result["site"] = site
    elif value is not None:
        if not simple(value):
            calls = sorted((node for node in ast.walk(value) if type(node) is ast.Call),
                           key=lambda node: (node.lineno, node.col_offset))
            stop("unsupported_call_shape", value, call_site(calls[0], False) if calls else None)
        if type(value) is ast.Name and value.id not in initialized:
            stop("name_read_unproven", value)
    if returning:
        result["unreachable"] = [span(node) for later in owner.body[offset+1:] for node in ast.walk(later)
                                 if type(node) is ast.Call]
        break
    if assignment:
        if stmt.targets[0].id in initialized:
            stop("unsupported_rebinding", stmt.targets[0])
        initialized.add(stmt.targets[0].id)

done()
`;

export async function observePythonCallBody(file: string, source: Buffer, declaration: PythonOccurrence): Promise<CallBody> {
  const child = execFileAsync("python3", ["-I", "-B", "-c", inspect], { maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  child.child.stdin?.on("error", () => {
    // execFile reports process failure.
  });
  child.child.stdin?.end(JSON.stringify({ file, source: source.toString("base64"), declaration }));
  const { stdout } = await child;
  return JSON.parse(stdout);
}
