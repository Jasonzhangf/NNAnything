import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  projectSyntaxSymbolTableResult,
  syntaxSymbolIdFor,
  validateSyntaxSymbolRequest,
  type SyntaxImportRecord,
  type SyntaxSymbolRecord,
  type SyntaxSymbolRequestError,
  type SyntaxSymbolTableResult,
} from "../../filters/syntax-symbol-table-policy.js";

const execFileAsync = promisify(execFile);

const PYTHON_AST_SCRIPT = `
import ast, json, sys
p = sys.argv[1]
src = open(p, "r", encoding="utf-8").read()
try:
    tree = ast.parse(src, filename=p)
except SyntaxError as e:
    print(json.dumps({"ok": False, "error": str(e)}))
    sys.exit(0)

symbols = []
imports = []

def visit(node, scope, owner):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            kind = "method" if owner is not None else "function"
            sl = getattr(child, "lineno", 1)
            sc = getattr(child, "col_offset", 0) + 1
            el = getattr(child, "end_lineno", sl) or sl
            ec = (getattr(child, "end_col_offset", sc) or sc) + 1
            symbols.append({
                "name": child.name,
                "kind": kind,
                "startLine": sl, "startCol": sc, "endLine": el, "endCol": ec,
                "lexicalScope": list(scope),
                "ownerType": owner,
                "visibility": "private" if child.name.startswith("_") else "public",
            })
            visit(child, scope + [child.name], owner)
        elif isinstance(child, ast.ClassDef):
            sl = getattr(child, "lineno", 1)
            sc = getattr(child, "col_offset", 0) + 1
            el = getattr(child, "end_lineno", sl) or sl
            ec = (getattr(child, "end_col_offset", sc) or sc) + 1
            symbols.append({
                "name": child.name,
                "kind": "class",
                "startLine": sl, "startCol": sc, "endLine": el, "endCol": ec,
                "lexicalScope": list(scope),
                "ownerType": owner,
                "visibility": "private" if child.name.startswith("_") else "public",
            })
            visit(child, scope + [child.name], child.name)
        elif isinstance(child, ast.Import):
            for alias in child.names:
                imports.append({
                    "rawSpecifier": alias.name,
                    "importedNames": [alias.asname or alias.name],
                    "line": getattr(child, "lineno", 1),
                })
        elif isinstance(child, ast.ImportFrom):
            mod = ("." * getattr(child, "level", 0)) + (child.module or "")
            imports.append({
                "rawSpecifier": mod,
                "importedNames": [a.asname or a.name for a in child.names],
                "line": getattr(child, "lineno", 1),
            })

visit(tree, [], None)
print(json.dumps({"ok": True, "symbols": symbols, "imports": imports}))
`;

export async function runPythonSymbolTable(
  rawRequest: Record<string, unknown>,
): Promise<{ status: "ok"; result: SyntaxSymbolTableResult } | SyntaxSymbolRequestError> {
  const validated = validateSyntaxSymbolRequest(rawRequest, "python");
  if (!validated.ok) return validated.error;
  const { request } = validated;

  let toolchain = "python3";
  try {
    const ver = await execFileAsync("python3", ["--version"]);
    toolchain = (ver.stdout || ver.stderr || "python3").trim();
  } catch {
    return {
      status: "rejected",
      reasonCode: "PYTHON3_UNAVAILABLE",
      message: "python3 is required for Python symbol-table extraction",
    };
  }

  const symbols: SyntaxSymbolRecord[] = [];
  const imports: SyntaxImportRecord[] = [];
  const scopeFilesFailed: { file: string; reason: string }[] = [];
  let parsedCount = 0;

  for (const relFile of request.files) {
    const absFile = path.join(request.repo, relFile);
    try {
      const { stdout } = await execFileAsync("python3", ["-c", PYTHON_AST_SCRIPT, absFile], {
        maxBuffer: 10 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout.trim());
      if (!parsed.ok) {
        scopeFilesFailed.push({ file: relFile, reason: parsed.error || "syntax_error" });
        continue;
      }
      parsedCount += 1;
      for (const s of parsed.symbols) {
        const declSpan = {
          startLine: s.startLine,
          startCol: s.startCol,
          endLine: s.endLine,
          endCol: s.endCol,
        };
        symbols.push({
          symbolId: syntaxSymbolIdFor(relFile, s.kind, s.lexicalScope, s.name, declSpan),
          name: s.name,
          kind: s.kind,
          file: relFile,
          declSpan,
          lexicalScope: s.lexicalScope,
          ownerType: s.ownerType,
          visibility: s.visibility,
          parseStatus: "complete",
        });
      }
      for (const imp of parsed.imports) {
        imports.push({
          file: relFile,
          rawSpecifier: imp.rawSpecifier,
          importedNames: imp.importedNames,
          line: imp.line,
        });
      }
    } catch (error) {
      scopeFilesFailed.push({
        file: relFile,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    status: "ok",
    result: projectSyntaxSymbolTableResult({
      request,
      parser: {
        backend: "python3_ast",
        toolchain,
        invocation: "python3 -c <ast.parse>",
        semanticBinding: false,
      },
      coverage: {
        scopeFilesDiscovered: request.files.length,
        scopeFilesParsed: parsedCount,
        scopeFilesFailed,
        skipped: [],
        partial: scopeFilesFailed.length > 0,
        partialReasons: scopeFilesFailed.length > 0 ? ["parse_failed"] : [],
        truncated: false,
        parserInvocations: request.files.length,
      },
      symbols,
      imports,
    }),
  };
}
