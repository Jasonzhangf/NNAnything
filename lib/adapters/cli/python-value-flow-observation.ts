import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ObservedPythonSource } from "./python-symbol-observation.js";

const execFileAsync = promisify(execFile);

type EffectPosition = readonly [line: number, byteColumn: number, endLine: number, endByteColumn: number];
type LocalEffect = {
  readonly position: EffectPosition;
  readonly name: string;
  readonly statement: number;
  readonly kind: "read" | "constant_write" | "copy_write";
};

// Inspect the already retained bytes with CPython. Do not execute the module.
const inspect = String.raw`
import ast, io, json, symtable, sys, tokenize

file, line, column = sys.argv[1:]
raw = sys.stdin.buffer.read()
encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
with io.TextIOWrapper(io.BytesIO(raw), encoding=encoding) as reader:
    source = reader.read()
tree = ast.parse(source, filename=file)
scope = symtable.symtable(source, file, "exec")

def position(node):
    return [node.lineno, node.col_offset, node.end_lineno, node.end_col_offset]

def fail(reason, node=None):
    print(json.dumps({"reason": reason, "position": None if node is None else position(node)}))
    sys.exit(0)

owners = [node for node in tree.body if type(node) is ast.FunctionDef
          and (node.lineno, node.col_offset) == (int(line), int(column))]
if len(owners) != 1:
    fail("value_region_unadmitted")
owner = owners[0]
args = owner.args
if (args.posonlyargs or args.args or args.kwonlyargs or args.vararg or args.kwarg
        or owner.decorator_list or getattr(owner, "type_params", []) or owner.returns):
    fail("value_function_header_unadmitted", owner)
blocks = [child for child in scope.get_children() if child.get_name() == owner.name
          and child.get_lineno() == owner.lineno and child.get_type() == "function"]
if len(blocks) != 1:
    fail("value_scope_unresolved", owner)
block = blocks[0]
initialized = set()
events = []
constant_types = (type(None), bool, int, float, complex, str, bytes, type(Ellipsis))

def effect(node, statement, kind):
    symbol = block.lookup(node.id)
    if not symbol.is_local() or not symbol.is_assigned() or symbol.is_declared_global():
        fail("value_binding_unproven", node)
    events.append({"position": position(node), "name": node.id, "statement": statement, "kind": kind})

def observe_read(value, statement):
    if type(value) is ast.Constant and type(value.value) in constant_types:
        return
    if type(value) is not ast.Name or not isinstance(value.ctx, ast.Load):
        fail("value_expression_unadmitted", value)
    if value.id not in initialized:
        fail("value_read_uninitialized", value)
    effect(value, statement, "read")

for index, stmt in enumerate(owner.body):
    if type(stmt) is ast.Pass:
        continue
    if type(stmt) is ast.Expr:
        observe_read(stmt.value, index)
        continue
    if type(stmt) is ast.Return and index == len(owner.body) - 1:
        if stmt.value is not None:
            observe_read(stmt.value, index)
        continue
    if type(stmt) is not ast.Assign or len(stmt.targets) != 1 or type(stmt.targets[0]) is not ast.Name:
        fail("value_statement_unadmitted", stmt)
    observe_read(stmt.value, index)
    target = stmt.targets[0]
    effect(target, index, "constant_write" if type(stmt.value) is ast.Constant else "copy_write")
    initialized.add(target.id)

print(json.dumps({"events": events}))
`;

export async function observePythonLocalEffects(source: ObservedPythonSource, retained: Buffer, scope: number): Promise<
  { events: readonly LocalEffect[] } | { reason: string; position: EffectPosition | null }
> {
  const owner = source.facts.scopes[scope];
  if (owner?.parent !== 0 || owner.kind !== "function") return { reason: "value_region_unadmitted", position: null };
  const { line, utf8ByteColumn } = owner.span.start;
  const subprocess = execFileAsync("python3", ["-I", "-B", "-c", inspect, source.file, String(line), String(utf8ByteColumn)],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  subprocess.child.stdin?.on("error", () => {
    // The child process error is propagated by execFile.
  });
  subprocess.child.stdin?.end(retained);
  const { stdout } = await subprocess;
  return JSON.parse(stdout);
}
