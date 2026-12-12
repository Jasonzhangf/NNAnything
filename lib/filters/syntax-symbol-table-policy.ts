// Shared syntax-only symbol-table policy for Python and C++ adapters.
// Owns request validation, exact symbol/file filtering, and result projection.

export const SYNTAX_SYMBOL_RESULT_SCHEMA = "nnanything.cli-symbols.result.v1";

export type SyntaxLanguage = "python" | "cpp";

export type SyntaxSymbolKind =
  | "function"
  | "method"
  | "class"
  | "struct"
  | "namespace"
  | "module";

export type SyntaxVisibility = "public" | "private";

export type SyntaxSpan = Readonly<{
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}>;

export type SyntaxSymbolRecord = Readonly<{
  symbolId: string;
  name: string;
  kind: SyntaxSymbolKind;
  file: string;
  declSpan: SyntaxSpan;
  lexicalScope: readonly string[];
  ownerType: string | null;
  visibility: SyntaxVisibility;
  parseStatus: "complete" | "partial_syntax_error";
}>;

export type SyntaxImportRecord = Readonly<{
  file: string;
  rawSpecifier: string;
  importedNames: readonly string[];
  line: number;
}>;

export type SyntaxParserRecord = Readonly<{
  backend: "python3_ast" | "clang_ast_json";
  toolchain: string;
  invocation: string;
  semanticBinding: false;
}>;

export type SyntaxCoverageRecord = Readonly<{
  scopeFilesDiscovered: number;
  scopeFilesParsed: number;
  scopeFilesFailed: readonly Readonly<{ file: string; reason: string }>[];
  skipped: readonly Readonly<{ file: string; reason: string }>[];
  partial: boolean;
  partialReasons: readonly string[];
  truncated: boolean;
  parserInvocations: number;
}>;

export type SyntaxSymbolTableRequest = Readonly<{
  repo: string;
  language: SyntaxLanguage;
  scope: readonly string[];
  files: readonly string[];
  symbol: string | null;
  file: string | null;
}>;

export type SyntaxSymbolTableResult = Readonly<{
  schema: typeof SYNTAX_SYMBOL_RESULT_SCHEMA;
  language: SyntaxLanguage;
  status: "ok";
  query: Readonly<{
    repo: string;
    scope: readonly string[];
    symbol: string | null;
    file: string | null;
  }>;
  parser: SyntaxParserRecord;
  coverage: SyntaxCoverageRecord;
  symbols: readonly SyntaxSymbolRecord[];
  imports: readonly SyntaxImportRecord[];
}>;

export type SyntaxSymbolRequestError = Readonly<{
  status: "rejected";
  reasonCode: string;
  message: string;
}>;

export function syntaxSymbolIdFor(
  file: string,
  kind: SyntaxSymbolKind,
  lexicalScope: readonly string[],
  name: string,
  span: SyntaxSpan,
): string {
  const scopePart = lexicalScope.length > 0 ? `${lexicalScope.join("::")}::` : "";
  return `${file}#${kind}:${scopePart}${name}@${span.startLine}:${span.startCol}`;
}

export function validateSyntaxSymbolRequest(
  raw: Record<string, unknown>,
  expectedLanguage: SyntaxLanguage,
): { ok: true; request: SyntaxSymbolTableRequest } | { ok: false; error: SyntaxSymbolRequestError } {
  if (raw.language !== expectedLanguage) {
    return {
      ok: false,
      error: { status: "rejected", reasonCode: "INVALID_LANGUAGE", message: `expected ${expectedLanguage}` },
    };
  }
  if (typeof raw.repo !== "string" || raw.repo.length === 0) {
    return {
      ok: false,
      error: { status: "rejected", reasonCode: "MISSING_REPO", message: "repo is required" },
    };
  }
  const scope = Array.isArray(raw.scope) ? raw.scope.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
  const files = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === "string" && f.length > 0) : [];
  if (scope.length === 0) {
    return {
      ok: false,
      error: { status: "rejected", reasonCode: "MISSING_SCOPE", message: "scope is required" },
    };
  }
  const symbol = typeof raw.symbol === "string" && raw.symbol.length > 0 ? raw.symbol : null;
  const file = typeof raw.file === "string" && raw.file.length > 0 ? raw.file : null;
  return {
    ok: true,
    request: { repo: raw.repo, language: expectedLanguage, scope, files, symbol, file },
  };
}

export function projectSyntaxSymbolTableResult(input: {
  request: SyntaxSymbolTableRequest;
  parser: SyntaxParserRecord;
  coverage: SyntaxCoverageRecord;
  symbols: readonly SyntaxSymbolRecord[];
  imports: readonly SyntaxImportRecord[];
}): SyntaxSymbolTableResult {
  const { request } = input;
  const filteredSymbols = input.symbols.filter(
    (s) =>
      (request.file === null || s.file === request.file) &&
      (request.symbol === null || s.name === request.symbol),
  );
  const filteredImports = input.imports.filter(
    (imp) => request.file === null || imp.file === request.file,
  );
  return {
    schema: SYNTAX_SYMBOL_RESULT_SCHEMA,
    language: request.language,
    status: "ok",
    query: {
      repo: request.repo,
      scope: request.scope,
      symbol: request.symbol,
      file: request.file,
    },
    parser: input.parser,
    coverage: input.coverage,
    symbols: filteredSymbols,
    imports: filteredImports,
  };
}
