// Invoked by the Python AST adapter with the already-authorized source bytes.
// The interpreter produces syntax facts and never imports the inspected module.
export const PYTHON_SOURCE_FACTS = String.raw`
def observe(source, lines, tree):
    import bisect, io, token, tokenize

    tokens = list(tokenize.generate_tokens(io.StringIO(source, newline=None).readline))
    token_starts = [item.start for item in tokens]
    scopes = []
    occurrences = []
    imports = []
    gaps = []
    module_body = set(tree.body)

    def ordinary_declaration(node):
        if not isinstance(node, (ast.FunctionDef, ast.ClassDef)) or node.decorator_list or getattr(node, "type_params", []):
            return False
        if isinstance(node, ast.FunctionDef):
            args = node.args
            return not (args.defaults or any(args.kw_defaults) or node.returns
                        or any(arg.annotation for arg in ast.walk(args) if isinstance(arg, ast.arg)))
        return not node.bases and not node.keywords and all(
            isinstance(item, ast.Pass)
            or isinstance(item, ast.Expr) and isinstance(item.value, ast.Constant)
            or isinstance(item, ast.FunctionDef) and ordinary_declaration(item)
            for item in node.body
        )

    def ordinary_module_syntax(node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return ordinary_declaration(node)
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            return all(item.name != "*" for item in node.names)
        if isinstance(node, ast.Assign):
            return isinstance(node.value, ast.Constant) and all(isinstance(target, ast.Name) for target in node.targets)
        if isinstance(node, ast.Delete):
            return all(isinstance(target, ast.Name) for target in node.targets)
        return isinstance(node, ast.Pass) or isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)

    def point(line, column):
        prefix = lines[line - 1][:column]
        return {
            "line": line,
            "utf8ByteColumn": len(prefix.encode("utf-8")),
            "codePointColumn": column + 1,
            "utf16Column": len(prefix.encode("utf-16-le")) // 2 + 1,
        }

    def from_ast(line, byte_column):
        prefix = lines[line - 1].encode("utf-8")[:byte_column].decode("utf-8")
        return point(line, len(prefix))

    def node_span(node):
        return {
            "start": from_ast(node.lineno, node.col_offset),
            "end": from_ast(node.end_lineno, node.end_col_offset),
        }

    def token_span(item):
        return {"start": point(*item.start), "end": point(*item.end)}

    def token_sequence(items):
        start_line, start_col = items[0].start
        end_line, end_col = items[-1].end
        selected_lines = lines[start_line - 1:end_line].copy()
        selected_lines[-1] = selected_lines[-1][:end_col]
        selected_lines[0] = selected_lines[0][start_col:]
        return "".join(selected_lines), {"start": point(start_line, start_col), "end": point(end_line, end_col)}

    def tokens_for(node):
        span = node_span(node)
        start = span["start"]
        end = span["end"]
        begin = bisect.bisect_left(token_starts, (start["line"], start["codePointColumn"] - 1))
        stop = bisect.bisect_left(token_starts, (end["line"], end["codePointColumn"] - 1))
        return tokens[begin:stop]

    class Visitor(ast.NodeVisitor):
        scope = 0

        def gap(self, kind, node, names=None):
            gaps.append({"kind": kind, "scope": self.scope, "span": node_span(node),
                         **({} if names is None else {"names": names})})

        def name(self, kind, name, item):
            occurrences.append({
                "id": len(occurrences), "scope": self.scope, "kind": kind,
                "name": name, "spelling": item.string, "span": token_span(item),
            })
            return occurrences[-1]["id"]

        def enter(self, kind, name, span):
            parent = self.scope
            self.scope = len(scopes)
            scopes.append({"id": self.scope, "parent": parent, "kind": kind, "name": name, "span": span})
            return parent

        def visit_Name(self, node):
            span = node_span(node)
            spelling = lines[node.lineno - 1][span["start"]["codePointColumn"] - 1:span["end"]["codePointColumn"] - 1]
            occurrences.append({
                "id": len(occurrences), "scope": self.scope,
                "kind": {"Load": "read", "Store": "assignment", "Del": "delete"}[type(node.ctx).__name__],
                "name": node.id, "spelling": spelling, "span": span,
            })

        def visit_header(self, nodes):
            for node in nodes:
                if node is not None:
                    self.visit(node)

        def visit_function(self, node):
            header = tokens_for(node)
            name = next(item for idx, item in enumerate(header)
                        if item.type == token.NAME and idx > 0 and header[idx - 1].string == "def")
            ref = self.name("function", node.name, name)
            occurrences[ref]["ordinaryDeclarationShape"] = ordinary_declaration(node)
            self.visit_header(node.decorator_list)
            type_params = getattr(node, "type_params", [])
            generic = bool(type_params)
            synchronous = isinstance(node, ast.FunctionDef)
            defaults = [*node.args.defaults, *node.args.kw_defaults]
            if synchronous and not generic:
                self.visit_header(defaults)
            args = [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs, node.args.vararg, node.args.kwarg]
            annotations = [node.returns, *[arg.annotation for arg in args if arg is not None]]
            for annotation in annotations:
                if annotation is not None:
                    self.visit_annotation(annotation)
            if generic:
                self.gap("type_parameter_scope_unadmitted", node, [item.name for item in type_params])
            kind = "unadmitted" if generic else "function" if synchronous else "async_function"
            previous = self.enter(kind, node.name, node_span(node))
            if not synchronous or generic:
                self.visit_header([*defaults, *type_params])
            for arg in args:
                if arg is not None:
                    self.name("parameter", arg.arg, tokens_for(arg)[0])
            self.visit_header(node.body)
            self.scope = previous

        visit_FunctionDef = visit_function
        visit_AsyncFunctionDef = visit_function

        def visit_ClassDef(self, node):
            header = tokens_for(node)
            name = next(item for idx, item in enumerate(header)
                        if item.type == token.NAME and idx > 0 and header[idx - 1].string == "class")
            ref = self.name("class", node.name, name)
            occurrences[ref]["ordinaryDeclarationShape"] = ordinary_declaration(node)
            self.visit_header(node.decorator_list)
            self.gap("class_scope_unadmitted", node)
            type_params = getattr(node, "type_params", [])
            if type_params:
                self.gap("type_parameter_scope_unadmitted", node, [item.name for item in type_params])
            previous = self.enter("unadmitted", node.name, node_span(node))
            self.visit_header([*type_params, *node.bases, *node.keywords, *node.body])
            self.scope = previous

        def visit_unadmitted_scope(self, node):
            self.gap("expression_scope_unadmitted", node)
            previous = self.enter("unadmitted", type(node).__name__, node_span(node))
            self.generic_visit(node)
            self.scope = previous

        visit_Lambda = visit_unadmitted_scope
        visit_ListComp = visit_unadmitted_scope
        visit_SetComp = visit_unadmitted_scope
        visit_DictComp = visit_unadmitted_scope
        visit_GeneratorExp = visit_unadmitted_scope

        def visit_annotation(self, node):
            self.gap("annotation_scope_unadmitted", node)
            previous = self.enter("unadmitted", type(node).__name__, node_span(node))
            self.visit(node)
            self.scope = previous

        def visit_AnnAssign(self, node):
            self.visit_header([node.target, node.value])
            self.visit_annotation(node.annotation)

        def visit_TypeAlias(self, node):
            self.gap("type_alias_unadmitted", node, [node.name.id, *[item.name for item in node.type_params]])
            previous = self.enter("unadmitted", node.name.id, node_span(node))
            self.visit_header([*node.type_params, node.value])
            self.scope = previous

        def visit_import(self, node):
            from_import = isinstance(node, ast.ImportFrom)
            if from_import:
                clause = tokens_for(node)
                import_index = next(index for index, item in enumerate(clause) if item.string == "import")
                from_spelling, from_span = token_sequence(clause[1:import_index])
            for alias in node.names:
                items = tokens_for(alias)
                bound = alias.asname or (alias.name if from_import else alias.name.split(".")[0])
                as_index = next((idx for idx, item in enumerate(items) if item.string == "as"), len(items))
                imported_spelling, imported_span = token_sequence(items[:as_index])
                local_token = items[-1] if alias.asname is not None else items[0]
                occurrence = None
                if bound == "*":
                    self.gap("wildcard_import", node)
                else:
                    occurrence = self.name("import", bound, local_token)
                imports.append({
                    "scope": self.scope, "module": (node.module or "") if from_import else alias.name,
                    "level": node.level if from_import else 0,
                    "importedName": alias.name, "localName": bound, "alias": alias.asname,
                    "moduleSpelling": from_spelling if from_import else imported_spelling,
                    "moduleSpan": from_span if from_import else imported_span,
                    "importedSpelling": imported_spelling,
                    "importedSpan": imported_span,
                    "localSpelling": local_token.string, "occurrence": occurrence,
                    "span": node_span(alias), "fromImport": from_import,
                    "directModule": node in module_body, "aliasCount": len(node.names),
                })

        visit_Import = visit_import
        visit_ImportFrom = visit_import

        def visit_Global(self, node):
            self.gap("global_directive_unadmitted", node, node.names)

        def visit_Nonlocal(self, node):
            self.gap("nonlocal_directive_unadmitted", node, node.names)

        def visit_Match(self, node):
            names = set()
            for case in node.cases:
                for pattern in ast.walk(case.pattern):
                    if isinstance(pattern, (ast.MatchAs, ast.MatchStar)) and pattern.name is not None:
                        names.add(pattern.name)
                    if isinstance(pattern, ast.MatchMapping) and pattern.rest is not None:
                        names.add(pattern.rest)
            if names:
                self.gap("pattern_binding_unadmitted", node, sorted(names))
            self.generic_visit(node)

        def visit_ExceptHandler(self, node):
            if node.name is not None:
                self.gap("exception_binding_unadmitted", node, [node.name])
            self.generic_visit(node)

    scopes.append({
        "id": 0, "parent": None, "kind": "module", "name": None,
        "span": {"start": point(1, 0), "end": point(len(lines), len(lines[-1]))},
    })
    Visitor().visit(tree)
    return {"scopes": scopes, "occurrences": occurrences, "imports": imports, "gaps": gaps,
            "ordinaryModuleShape": all(ordinary_module_syntax(node) for node in tree.body)}
`;

export type PythonPoint = {
  readonly line: number;
  readonly utf8ByteColumn: number;
  readonly codePointColumn: number;
  readonly utf16Column: number;
};
export type PythonSourceSpan = { readonly start: PythonPoint; readonly end: PythonPoint };
export type PythonOccurrence = {
  readonly id: number;
  readonly scope: number;
  readonly kind: "read" | "assignment" | "delete" | "function" | "parameter" | "class" | "import";
  readonly name: string;
  readonly spelling: string;
  readonly span: PythonSourceSpan;
  readonly ordinaryDeclarationShape?: boolean;
};
export type PythonSyntaxFacts = {
  readonly ordinaryModuleShape: boolean;
  readonly scopes: readonly {
    readonly id: number;
    readonly parent: number | null;
    readonly kind: "module" | "function" | "async_function" | "unadmitted";
    readonly name: string | null;
    readonly span: PythonSourceSpan;
  }[];
  readonly occurrences: readonly PythonOccurrence[];
  readonly imports: readonly {
    readonly scope: number;
    readonly module: string;
    readonly level: number;
    readonly importedName: string;
    readonly localName: string;
    readonly alias: string | null;
    readonly importedSpelling: string;
    readonly importedSpan: PythonSourceSpan;
    readonly moduleSpelling: string;
    readonly moduleSpan: PythonSourceSpan;
    readonly localSpelling: string;
    readonly occurrence: number | null;
    readonly span: PythonSourceSpan;
    readonly fromImport: boolean;
    readonly directModule: boolean;
    readonly aliasCount: number;
  }[];
  readonly gaps: readonly {
    readonly kind: string; readonly scope: number; readonly span: PythonSourceSpan; readonly names?: readonly string[];
  }[];
};
