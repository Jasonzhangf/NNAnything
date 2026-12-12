"""Read only the supplied Python source and report its supported direct edges."""

import ast
import json
import symtable
import sys
from collections import Counter


OPAQUE_NODES = {
    ast.Import: "AUDIT_IMPORT_SCOPE_UNRESOLVED",
    ast.ImportFrom: "AUDIT_IMPORT_SCOPE_UNRESOLVED",
}
SCOPE_NODES = (
    ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda,
    ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp,
)
DYNAMIC_NAMES = frozenset({"exec", "eval", "globals", "locals", "vars", "__import__"})
NAMED_BINDINGS = {
    kind: field for name, field in (
        ("ExceptHandler", "name"), ("MatchAs", "name"), ("MatchStar", "name"), ("MatchMapping", "rest"),
    ) if (kind := getattr(ast, name, None)) is not None
}


def observe(file, source, names):
    lines = source.splitlines()
    result = {"declarations": [], "calls": [], "gaps": []}

    def at(node):
        return {
            "line": node.lineno,
            "column": len(lines[node.lineno - 1].encode()[:node.col_offset].decode()) + 1,
        }

    def gap(node, code):
        result["gaps"].append({"file": file, **at(node), "code": code})

    try:
        tree = ast.parse(source, filename=file)
        compile(tree, file, "exec", dont_inherit=True)
        symbols = symtable.symtable(source, file, "exec")
    except (SyntaxError, ValueError) as error:
        result["gaps"].append({
            "file": file, "code": "AUDIT_SOURCE_PARSE_FAILED",
            "line": getattr(error, "lineno", None) or 1,
            "column": getattr(error, "offset", None) or 1,
            "detail": str(error),
        })
        return result

    nodes = list(ast.walk(tree))
    parents = {child: node for node in nodes for child in ast.iter_child_nodes(node)}
    named = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
    counts = Counter(node.name for node in named)
    tables = {(table.get_name(), table.get_lineno()): table for table in symbols.get_children()}
    definitions = {
        node.name: node for node in named
        if isinstance(node, ast.FunctionDef) and counts[node.name] == 1 and not node.decorator_list
        and not any(isinstance(part, (ast.Yield, ast.YieldFrom)) for part in ast.walk(node))
        and (node.name, node.lineno) in tables
    }
    result["declarations"] = [{"symbol": name, **at(node)} for name, node in definitions.items()]
    tracked = names | definitions.keys()
    changed = set()
    dynamic_binding = False

    for node in nodes:
        syntax_gap = OPAQUE_NODES.get(type(node))
        if syntax_gap:
            gap(node, syntax_gap)
        if isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names):
            dynamic_binding = True
        if isinstance(node, ast.Name):
            if node.id in DYNAMIC_NAMES:
                dynamic_binding = True
                gap(node, "AUDIT_DYNAMIC_BINDING_UNRESOLVED")
            if node.id in tracked and isinstance(node.ctx, (ast.Store, ast.Del)):
                changed.add(node.id)
                gap(node, "AUDIT_BINDING_REASSIGNED")
        binding_field = NAMED_BINDINGS.get(type(node))
        if binding_field and (name := getattr(node, binding_field, None)) in tracked:
            changed.add(name)
            gap(node, "AUDIT_BINDING_REASSIGNED")
        if isinstance(node, ast.alias) and (name := node.asname or node.name.split(".")[0]) in tracked:
            changed.add(name)
            gap(node, "AUDIT_BINDING_REASSIGNED")
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.name in tracked and node is not definitions.get(node.name):
                changed.add(node.name)
                gap(node, "AUDIT_BINDING_UNRESOLVED")
            if node.decorator_list:
                gap(node, "AUDIT_DYNAMIC_EXECUTION_UNRESOLVED")

    def caller_scope(node):
        child = node
        parent = parents.get(node)
        while parent is not None and not isinstance(parent, SCOPE_NODES):
            child, parent = parent, parents.get(parent)
        if isinstance(parent, ast.FunctionDef) and definitions.get(parent.name) is parent and child in parent.body:
            return parent

    def direct_callee(node, owner):
        if not isinstance(node, ast.Name) or node.id not in definitions or node.id in changed or dynamic_binding:
            return None
        if owner is not None:
            table = tables[(owner.name, owner.lineno)]
            if node.id not in table.get_identifiers() or not table.lookup(node.id).is_global():
                return None
        return node.id

    for node in nodes:
        if isinstance(node, ast.Call):
            owner = caller_scope(node)
            callee = direct_callee(node.func, owner)
            if callee is None:
                gap(node.func, "AUDIT_CALL_TARGET_UNRESOLVED")
            elif callee in names:
                if owner:
                    result["calls"].append({"caller": owner.name, "callee": callee, **at(node.func)})
                else:
                    gap(node.func, "AUDIT_CALLER_SCOPE_UNRESOLVED")
        if isinstance(node, ast.Name) and node.id in names and isinstance(node.ctx, ast.Load):
            parent = parents.get(node)
            if not isinstance(parent, ast.Call) or parent.func is not node:
                gap(node, "AUDIT_REFERENCE_UNRESOLVED")
    return result


request = json.load(sys.stdin)
print(json.dumps(observe(request["file"], request["source"], set(request["names"]))))
