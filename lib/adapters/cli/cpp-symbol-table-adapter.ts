import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import {
  projectSyntaxSymbolTableResult,
  syntaxSymbolIdFor,
  validateSyntaxSymbolRequest,
  type SyntaxImportRecord,
  type SyntaxSymbolKind,
  type SyntaxSymbolRecord,
  type SyntaxSymbolRequestError,
  type SyntaxSymbolTableResult,
} from "../../filters/syntax-symbol-table-policy.js";

const execFileAsync = promisify(execFile);

interface ClangAstNode {
  readonly kind?: string;
  readonly name?: string;
  readonly tagUsed?: string;
  readonly loc?: {
    readonly file?: string;
    readonly line?: number;
    readonly col?: number;
    readonly spellingLoc?: { readonly file?: string };
    readonly expansionLoc?: { readonly file?: string };
  };
  readonly range?: {
    readonly begin?: { readonly line?: number; readonly col?: number };
    readonly end?: { readonly line?: number; readonly col?: number };
  };
  readonly inner?: readonly ClangAstNode[];
}

function runClangAstJsonStdin(source: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      "clang++",
      ["-x", "c++", "-std=c++20", "-fsyntax-only", "-Xclang", "-ast-dump=json", "-"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      const stdout = Buffer.concat(chunks).toString("utf8");
      if (stdout.trim().startsWith("{")) {
        resolvePromise(stdout);
      } else {
        const stderr = Buffer.concat(errChunks).toString("utf8");
        rejectPromise(new Error(`clang++ exited with ${code}: ${stderr.slice(0, 400)}`));
      }
    });
    child.stdin.end(source);
  });
}

function collectClangSymbols(
  node: ClangAstNode,
  relFile: string,
  scope: readonly string[],
  owner: string | null,
  out: SyntaxSymbolRecord[],
  inTargetFile: boolean,
): boolean {
  const nodeFile = node.loc?.file;
  const macroOrHeaderFile = node.loc?.expansionLoc?.file ?? node.loc?.spellingLoc?.file;
  let active = inTargetFile;
  if (nodeFile !== undefined) {
    active = nodeFile === "<stdin>";
  } else if (macroOrHeaderFile !== undefined) {
    active = false;
  }
  const line = node.loc?.line ?? node.range?.begin?.line ?? 1;
  const col = node.loc?.col ?? node.range?.begin?.col ?? 1;
  const endLine = node.range?.end?.line ?? line;
  const endCol = node.range?.end?.col ?? col;

  let nextScope = scope;
  let nextOwner = owner;

  if (active && typeof node.name === "string" && node.name.length > 0) {
    let kind: SyntaxSymbolKind | null = null;
    if (node.kind === "NamespaceDecl") kind = "namespace";
    else if (node.kind === "CXXRecordDecl") kind = node.tagUsed === "struct" ? "struct" : "class";
    else if (node.kind === "CXXMethodDecl") kind = "method";
    else if (node.kind === "FunctionDecl") kind = "function";

    if (kind !== null) {
      const declSpan = { startLine: line, startCol: col, endLine, endCol };
      out.push({
        symbolId: syntaxSymbolIdFor(relFile, kind, scope, node.name, declSpan),
        name: node.name,
        kind,
        file: relFile,
        declSpan,
        lexicalScope: [...scope],
        ownerType: owner,
        visibility: "public",
        parseStatus: "complete",
      });
      if (kind === "namespace" || kind === "class" || kind === "struct") {
        nextScope = [...scope, node.name];
        if (kind === "class" || kind === "struct") nextOwner = node.name;
      }
    }
  }

  let childActive = active;
  for (const child of node.inner ?? []) {
    childActive = collectClangSymbols(
      child,
      relFile,
      nextScope,
      nextOwner,
      out,
      childActive,
    );
  }
  return active;
}

export async function runCppSymbolTable(
  rawRequest: Record<string, unknown>,
): Promise<{ status: "ok"; result: SyntaxSymbolTableResult } | SyntaxSymbolRequestError> {
  const validated = validateSyntaxSymbolRequest(rawRequest, "cpp");
  if (!validated.ok) return validated.error;
  const { request } = validated;

  let toolchain = "clang++";
  try {
    const ver = await execFileAsync("clang++", ["--version"]);
    toolchain = (ver.stdout.split("\n")[0] || "clang++").trim();
  } catch {
    return {
      status: "rejected",
      reasonCode: "CLANG_UNAVAILABLE",
      message: "clang++ is required for C++ symbol-table extraction",
    };
  }

  const symbols: SyntaxSymbolRecord[] = [];
  const imports: SyntaxImportRecord[] = [];
  const scopeFilesFailed: { file: string; reason: string }[] = [];
  let parsedCount = 0;

  for (const relFile of request.files) {
    const absFile = path.resolve(request.repo, relFile);
    try {
      const src = await readFile(absFile, "utf8");
      const lines = src.split(/\r?\n/);
      lines.forEach((lineText, idx) => {
        const m = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/.exec(lineText);
        if (m) {
          imports.push({
            file: relFile,
            rawSpecifier: m[1]!,
            importedNames: [],
            line: idx + 1,
          });
        }
      });

      const maskedSrc = src.replace(/^(\s*#\s*include\b.*)$/gm, "// $1");
      const stdout = await runClangAstJsonStdin(maskedSrc);
      const ast = JSON.parse(stdout) as ClangAstNode;
      parsedCount += 1;
      collectClangSymbols(ast, relFile, [], null, symbols, false);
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
        backend: "clang_ast_json",
        toolchain,
        invocation: "clang++ -x c++ -std=c++20 -fsyntax-only -Xclang -ast-dump=json",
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
