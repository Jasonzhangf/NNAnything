import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PythonOccurrence, PythonSyntaxFacts } from "./python-source-facts.js";

const execFileAsync = promisify(execFile);

// The interpreter only reconstructs positions, scope and syntax from retained bytes.
const script = String.raw`
import ast, base64, io, json, sys, tokenize, unicodedata

job = json.load(sys.stdin)

def parse(encoded, file):
    raw = base64.b64decode(encoded)
    encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
    with io.TextIOWrapper(io.BytesIO(raw), encoding=encoding, newline="") as stream:
        lines = stream.readlines()
    source = "".join(lines)
    tree = ast.parse(source, filename=file)
    compile(tree, file, "exec", dont_inherit=True)
    words = [token for token in tokenize.generate_tokens(io.StringIO(source, newline=None).readline)
             if token.type == tokenize.NAME]
    return lines, tree, words

def point(lines, position):
    line, col = position
    prefix = lines[line - 1][:col]
    return {"line": line, "codePointColumn": col + 1, "utf8ByteColumn": len(prefix.encode("utf-8")),
            "utf16Column": len(prefix.encode("utf-16-le")) // 2 + 1}

def span(lines, token):
    return {"start": point(lines, token.start), "end": point(lines, token.end)}

def first_char(lines, node):
    text = lines[node.lineno - 1]
    return node.lineno, len(text.encode("utf-8")[:node.col_offset].decode("utf-8"))

def within(lines, words, node):
    start = first_char(lines, node)
    end_text = lines[node.end_lineno - 1]
    end = node.end_lineno, len(end_text.encode("utf-8")[:node.end_col_offset].decode("utf-8"))
    return [word for word in words if start <= word.start < end]

def supported_header(node):
    if node.decorator_list or getattr(node, "type_params", []):
        return False
    if isinstance(node, ast.FunctionDef):
        args = node.args
        return not (args.defaults or any(args.kw_defaults) or node.returns
                    or any(arg.annotation is not None for arg in ast.walk(args) if isinstance(arg, ast.arg)))
    return not node.bases and not node.keywords

def functions_or_classes(node):
    return isinstance(node, (ast.FunctionDef, ast.ClassDef, ast.AsyncFunctionDef))

def competing_module_binder(node, name):
    if functions_or_classes(node):
        if node.name == name:
            return True
        # An ordinary function body runs only when called. Headers and class bodies can
        # affect module state while a declaration is created.
        fields = [*node.decorator_list, *getattr(node, "type_params", [])]
        fields.extend([*node.bases, *node.keywords, *node.body] if isinstance(node, ast.ClassDef) else [node.args, node.returns])
        return any(competing_module_binder(field, name) for field in fields if field is not None)
    if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, (ast.Store, ast.Del)):
        return True
    if isinstance(node, ast.alias) and (node.asname or node.name.split(".")[0]) in (name, "*"):
        return True
    if isinstance(node, (ast.Global, ast.Nonlocal)) and name in node.names:
        return True
    if isinstance(node, (ast.MatchAs, ast.MatchStar, ast.ExceptHandler)) and node.name == name:
        return True
    if isinstance(node, ast.MatchMapping) and node.rest == name:
        return True
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ("exec", "eval", "globals", "locals"):
        return True
    return any(competing_module_binder(child, name) for child in ast.iter_child_nodes(node))

def importer_failure():
    import_lines, importer, import_words = parse(job["importer"]["source"], job["importer"]["file"])
    imported = job["import"]
    binder = job["binder"]
    anchor = job["anchor"]
    reference_tokens = [word for word in import_words if span(import_lines, word) == anchor["span"]]
    if len(reference_tokens) != 1 or reference_tokens[0].string != anchor["spelling"]:
        return "ALIAS_REFERENCE_UNCONFIRMED"
    load = [node for node in ast.walk(importer) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)
            and node.id == binder["name"] and first_char(import_lines, node) == reference_tokens[0].start]
    if len(load) != 1:
        return "ALIAS_REFERENCE_UNCONFIRMED"
    legal = []
    for node in importer.body:
        if not isinstance(node, ast.ImportFrom) or node.level != 0 or not node.module or "." in node.module or len(node.names) != 1:
            continue
        alias = node.names[0]
        if (alias.asname or alias.name) != binder["name"] or alias.name == "*":
            continue
        tokens = within(import_lines, import_words, node)
        local, module = tokens[-1], tokens[1]
        imported_token = tokens[3]
        if node.module == imported["module"] and alias.name == imported["importedName"] and (
                local.string == binder["spelling"] and span(import_lines, local) == binder["span"] and
                module.string == imported["moduleSpelling"] and span(import_lines, module) == imported["moduleSpan"] and
                imported_token.string == imported["importedSpelling"] and span(import_lines, imported_token) == imported["importedSpan"]):
            legal.append(node)
    if len(legal) != 1 or any(competing_module_binder(node, binder["name"]) for node in importer.body if node is not legal[0]):
        return "LOCAL_IMPORT_UNCONFIRMED"
    load_node = load[0]
    statements = [statement for statement in importer.body if any(node is load_node for node in ast.walk(statement))]
    if len(statements) != 1:
        return "ALIAS_REFERENCE_UNCONFIRMED"
    statement = statements[0]
    deferred = isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(
        node is load_node for body in statement.body for node in ast.walk(body)
    )
    if not deferred and first_char(import_lines, load_node) < first_char(import_lines, legal[0]):
        return "ALIAS_REFERENCE_PRECEDES_IMPORT"
    if deferred and any(
        eager_module_call(node) for node in importer.body[:importer.body.index(legal[0])]
    ):
        return "ALIAS_REFERENCE_ORDER_UNCONFIRMED"
    return None

def eager_module_call(node):
    if functions_or_classes(node):
        if node.decorator_list or isinstance(node, ast.ClassDef) and (node.bases or node.keywords):
            return True
        fields = [*node.decorator_list, *getattr(node, "type_params", [])]
        fields.extend([*node.bases, *node.keywords, *node.body] if isinstance(node, ast.ClassDef) else [node.args, node.returns])
        return any(eager_module_call(field) for field in fields if field is not None)
    return isinstance(node, ast.Call) or any(eager_module_call(child) for child in ast.iter_child_nodes(node))

def plain_declaration(node):
    if not isinstance(node, (ast.FunctionDef, ast.ClassDef)) or not supported_header(node):
        return False
    return not isinstance(node, ast.ClassDef) or all(
        isinstance(item, ast.Pass)
        or isinstance(item, ast.FunctionDef) and supported_header(item)
        or isinstance(item, ast.Expr) and isinstance(item.value, ast.Constant)
        for item in node.body
    )

def ordinary_module_statement(node):
    if functions_or_classes(node):
        return plain_declaration(node)
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        return all(alias.name != "*" for alias in node.names)
    if isinstance(node, ast.Assign):
        return isinstance(node.value, ast.Constant) and all(isinstance(target, ast.Name) for target in node.targets)
    if isinstance(node, ast.Delete):
        return all(isinstance(target, ast.Name) for target in node.targets)
    return isinstance(node, ast.Pass) or isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)

def target_failure():
    imported = job["import"]
    lines, target, target_words = parse(job["target"]["source"], job["target"]["file"])
    candidate = job["candidate"]
    if candidate["name"] != imported["importedName"] or job["target"]["file"] != imported["module"] + ".py":
        return "ALIAS_TARGET_UNCONFIRMED"
    kind = {"function": ast.FunctionDef, "class": ast.ClassDef}.get(candidate["kind"])
    if kind is None:
        return "ALIAS_TARGET_UNCONFIRMED"
    selected = []
    for node in target.body:
        if isinstance(node, kind) and node.name == candidate["name"] and plain_declaration(node):
            words = within(lines, target_words, node)
            token = words[1]
            if token.string == candidate["spelling"] and unicodedata.normalize("NFKC", token.string) == node.name and span(lines, token) == candidate["span"]:
                selected.append(node)
    if len(selected) != 1 or any(
        competing_module_binder(node, candidate["name"]) or not ordinary_module_statement(node)
        for node in target.body if node is not selected[0]
    ):
        return "ALIAS_TARGET_UNCONFIRMED"
    return None

failure = importer_failure() if job["phase"] == "importer" else target_failure()
print(json.dumps({"accepted":failure is None,"reason":failure}))
`;

type FrozenSource = { file: string; source: Buffer };
type AliasProof = { accepted: boolean; reason: string | null };
export async function verifyPythonStaticAlias(input: ({
  phase: "importer";
  importer: FrozenSource;
  import: PythonSyntaxFacts["imports"][number];
  anchor: PythonOccurrence;
  binder: PythonOccurrence;
} | {
  phase: "target";
  target: FrozenSource;
  import: PythonSyntaxFacts["imports"][number];
  candidate: PythonOccurrence;
})): Promise<AliasProof> {
  const child = execFileAsync("python3", ["-I", "-B", "-c", script], { maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  child.child.stdin?.on("error", () => {
    // execFile reports child errors and bounded execution failures.
  });
  child.child.stdin?.end(JSON.stringify(input.phase === "importer"
    ? { ...input, importer: { ...input.importer, source: input.importer.source.toString("base64") } }
    : { ...input, target: { ...input.target, source: input.target.source.toString("base64") } }));
  const { stdout } = await child;
  return JSON.parse(stdout);
}
