import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PythonOccurrence, PythonSourceSpan } from "./python-source-facts.js";
import type { ObservedPythonSource } from "./python-symbol-observation.js";

const execFileAsync = promisify(execFile);

// This interpreter receives retained bytes and only the claims selected for verification.
const verifyScript = String.raw`
import ast, base64, bisect, io, json, keyword, symtable, sys, tokenize, unicodedata

job = json.load(sys.stdin)
name = job["name"]
if job["operation"] == "name":
    result = unicodedata.normalize("NFKC", name) if name.isidentifier() and not keyword.iskeyword(name) else None
    print(json.dumps(result))
    sys.exit(0)

raw = base64.b64decode(job["source"])
encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
with io.TextIOWrapper(io.BytesIO(raw), encoding=encoding) as reader:
    source = reader.read()
tree = ast.parse(source, filename=job["file"])
compile(tree, job["file"], "exec", dont_inherit=True)
root = symtable.symtable(source, job["file"], "exec")
lines = source.split("\n")
tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
token_starts = [token.start for token in tokens]
token_at = {token.start: token for token in tokens if token.type == tokenize.NAME}
census = []
gaps = []
anchors = []
comprehensions = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

def coordinates(line, column):
    prefix = lines[line - 1][:column]
    return {"line": line, "utf8ByteColumn": len(prefix.encode("utf-8")), "codePointColumn": column + 1,
            "utf16Column": len(prefix.encode("utf-16-le")) // 2 + 1}

def ast_start(node):
    prefix = lines[node.lineno - 1].encode("utf-8")[:node.col_offset].decode("utf-8")
    return (node.lineno, len(prefix))

def inside(node, position):
    end_line = node.end_lineno
    end_column = len(lines[end_line - 1].encode("utf-8")[:node.end_col_offset].decode("utf-8"))
    return ast_start(node) <= position < (end_line, end_column)

def names_in(node):
    index = bisect.bisect_left(token_starts, ast_start(node))
    while index < len(tokens) and inside(node, tokens[index].start):
        if tokens[index].type == tokenize.NAME:
            yield tokens[index]
        index += 1

def symbol(table):
    if table is None:
        return None
    try:
        return table.lookup(name)
    except KeyError:
        return None

def record(kind, bound, token, scope, table):
    if bound != name:
        return
    entry = symbol(table)
    if token is None or unicodedata.normalize("NFKC", token.string) != name or entry is None:
        gaps.append(("binder_identity_unresolved", scope))
        return
    allowed = {"parameter": entry.is_parameter, "import": entry.is_imported,
               "assignment": entry.is_assigned, "function": entry.is_namespace, "class": entry.is_namespace}
    if not allowed[kind]() or table is not root and not entry.is_local():
        gaps.append(("binder_role_unresolved", scope))
        return
    census.append({"scope": scope, "kind": kind, "name": name, "spelling": token.string,
                   "span": {"start": coordinates(*token.start), "end": coordinates(*token.end)}})

def unsupported(nodes, scope, reason):
    for expression in nodes:
        if expression is None:
            continue
        for node in ast.walk(expression):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store) and node.id == name:
                gaps.append((reason, scope))
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name:
                gaps.append((reason, scope))
            elif isinstance(node, ast.arg) and node.arg == name:
                gaps.append((reason, scope))
            elif isinstance(node, ast.alias) and (node.asname or node.name.split(".")[0]) in (name, "*"):
                gaps.append((reason, scope))
            elif isinstance(node, (ast.MatchAs, ast.MatchStar, ast.ExceptHandler)) and node.name == name:
                gaps.append((reason, scope))
            elif isinstance(node, ast.MatchMapping) and node.rest == name:
                gaps.append((reason, scope))
            elif type(node).__name__ in ("TypeVar", "ParamSpec", "TypeVarTuple") and node.name == name:
                gaps.append((reason, scope))
            elif isinstance(node, (ast.Global, ast.Nonlocal)) and name in node.names:
                gaps.append((reason, scope))

def visit(node, scope, table):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        if node.name == name:
            keyword = "class" if isinstance(node, ast.ClassDef) else "def"
            words = names_in(node)
            first = next(words, None)
            if first is not None and first.string == "async":
                first = next(words, None)
            record("class" if keyword == "class" else "function", node.name,
                   next(words, None) if first is not None and first.string == keyword else None, scope, table)
        for expr in node.decorator_list:
            visit(expr, scope, table)
        if isinstance(node, ast.ClassDef):
            unsupported([*node.bases, *node.keywords, *node.body, *getattr(node, "type_params", [])],
                        scope, "class_region_unadmitted")
            return
        args = node.args
        params = [*args.posonlyargs, *args.args, *args.kwonlyargs]
        params += [param for param in [args.vararg, args.kwarg] if param is not None]
        defaults = [*args.defaults, *args.kw_defaults]
        annotations = [node.returns, *(param.annotation for param in params)]
        type_params = getattr(node, "type_params", [])
        if type_params:
            unsupported([*defaults, *annotations, *params, *type_params, *node.body], scope, "generic_region_unadmitted")
            return
        if isinstance(node, ast.AsyncFunctionDef):
            unsupported([*defaults, *annotations, *params, *node.body], scope, "async_region_unadmitted")
            return
        for expr in defaults:
            if expr is not None:
                visit(expr, scope, table)
        unsupported(annotations, scope, "annotation_region_unadmitted")
        children = [] if table is None else [
            child for child in table.get_children()
            if child.get_type() == "function" and child.get_name() == node.name and child.get_lineno() == node.lineno
        ]
        nested = [*scope, [node.name, node.lineno]]
        if len(children) != 1:
            unsupported([*params, *node.body], nested, "scope_mapping_unresolved")
            return
        child = children[0]
        for param in params:
            record("parameter", param.arg, token_at.get(ast_start(param)), nested, child)
        for statement in node.body:
            visit(statement, nested, child)
        return

    if type(node).__name__ == "TypeAlias":
        unsupported([node], scope, "type_alias_unadmitted")
        return
    if isinstance(node, (ast.Lambda, *comprehensions, ast.AnnAssign)):
        if isinstance(node, ast.AnnAssign):
            visit(node.target, scope, table)
            if node.value is not None:
                visit(node.value, scope, table)
            unsupported([node.annotation], scope, "annotation_region_unadmitted")
        else:
            unsupported([node], scope, "expression_region_unadmitted")
        return
    if isinstance(node, (ast.Global, ast.Nonlocal)) and name in node.names:
        gaps.append(("directive_unadmitted", scope))
    elif isinstance(node, (ast.MatchAs, ast.MatchStar, ast.ExceptHandler)) and node.name == name:
        gaps.append(("capture_unadmitted", scope))
    elif isinstance(node, ast.MatchMapping) and node.rest == name:
        gaps.append(("capture_unadmitted", scope))
    elif isinstance(node, (ast.Import, ast.ImportFrom)):
        for alias in node.names:
            if alias.name == "*":
                gaps.append(("wildcard_import", scope))
                continue
            bound = alias.asname or alias.name.split(".")[0]
            if bound == name:
                identifiers = list(names_in(alias))
                token = (identifiers[-1] if alias.asname else identifiers[0]) if identifiers else None
                record("import", bound, token, scope, table)
        return
    elif isinstance(node, ast.Name) and node.id == name:
        token = token_at.get(ast_start(node))
        if isinstance(node.ctx, ast.Store):
            record("assignment", node.id, token, scope, table)
        elif job["operation"] == "binding" and isinstance(node.ctx, ast.Load) and token is not None:
            if token.end[0] == node.end_lineno and coordinates(*token.end)["utf8ByteColumn"] == node.end_col_offset:
                span = {"start": coordinates(*token.start), "end": coordinates(*token.end)}
                if span == job["anchor"]["span"] and token.string == job["anchor"]["spelling"]:
                    anchors.append((scope, table))
    for child in ast.iter_child_nodes(node):
        visit(child, scope, table)

visit(tree, [], root)
if job["operation"] == "census":
    accepted = [claim in census for claim in job["claims"]]
    complete = not gaps and all(accepted) and len(job["claims"]) == len(census) and all(
        datum in job["claims"] for datum in census)
    result = {"accepted": accepted, "complete": complete,
              "reason": None if complete else (gaps[0][0] if gaps else "census_mismatch")}
else:
    result = {"accepted": [False], "complete": False, "reason": "binding_anchor_or_scope_unresolved"}
    if len(anchors) == 1:
        scope, table = anchors[0]
        entry = symbol(table)
        target = None
        if entry is not None and entry.is_local() and not entry.is_declared_global():
            target = scope
        elif entry is not None and entry.is_global() and not entry.is_declared_global():
            target = []
        relevant_gap = any(path == scope[:len(path)] for _, path in gaps)
        if target is not None and not relevant_gap:
            possible = [item for item in census if item["scope"] == target]
            selected = len(possible) == 1 and possible[0] == job["claims"][0]
            result = {"accepted": [selected], "complete": selected,
                      "reason": None if selected else "selected_binder_unconfirmed"}
print(json.dumps(result))
`;

async function runPythonVerification<Result>(job: object): Promise<Result> {
  const subprocess = execFileAsync("python3", ["-I", "-B", "-c", verifyScript], {
    maxBuffer: 4 * 1024 * 1024, timeout: 10000,
  });
  subprocess.child.stdin?.on("error", () => {
    // The child error or exit status is reported by execFile.
  });
  subprocess.child.stdin?.end(JSON.stringify(job));
  const { stdout } = await subprocess;
  return JSON.parse(stdout);
}

export function normalizePythonQueryName(name: string) {
  return runPythonVerification<string | null>({ operation: "name", name });
}

function claim(source: ObservedPythonSource, occurrence: PythonOccurrence) {
  const scope: [string, number][] = [];
  let current = source.facts.scopes[occurrence.scope];
  while (current !== undefined && current.parent !== null) {
    scope.unshift([current.name ?? "", current.span.start.line]);
    current = source.facts.scopes[current.parent];
  }
  return { scope, kind: occurrence.kind, name: occurrence.name, spelling: occurrence.spelling, span: occurrence.span };
}

export function verifyPythonSymbols(
  source: ObservedPythonSource, bytes: Buffer, name: string, occurrences: readonly PythonOccurrence[],
  anchor?: { span: PythonSourceSpan; spelling: string },
) {
  return runPythonVerification<{ accepted: readonly boolean[]; complete: boolean; reason: string | null }>({
    operation: anchor ? "binding" : "census", name, file: source.file, source: bytes.toString("base64"),
    claims: occurrences.map(occurrence => claim(source, occurrence)), anchor,
  });
}
