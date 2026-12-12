import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const compilerTimeoutMs = 30_000;
const compilerOutputBytes = 24 * 1024 * 1024;

function observations(file, source) {
  const result = { declarations: [], calls: [], gaps: [] };
  const starts = [0];
  const bytes = Buffer.from(source);
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 10) starts.push(index + 1);
  }
  function position(offset) {
    if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) return undefined;
    let line = 0;
    while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
    return { line: line + 1, column: [...bytes.subarray(starts[line], offset).toString()].length + 1 };
  }
  function gap(code, offset, detail) {
    result.gaps.push({ file, code, ...position(offset), ...(detail ? { detail } : {}) });
  }
  return { result, position, gap };
}

async function compilerAst(command, args, source, cwd) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd, timeout: compilerTimeoutMs, maxBuffer: compilerOutputBytes,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr.trim() || String(error.message)).slice(0, 512), { cause: error }));
      else {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("Compiler did not return a JSON AST"));
        }
      }
    });
    child.stdin.on("error", () => { /* Process exit determines the compiler outcome. */ });
    child.stdin.end(source);
  });
}

async function observeUnit(input, route) {
  const { file, source, names } = input;
  const observation = observations(file, source);
  const blocked = route.outsideSlice.exec(source);
  if (blocked) {
    observation.gap(route.sliceGap, Buffer.byteLength(source.slice(0, blocked.index)));
    return observation.result;
  }
  const temporary = await mkdtemp(join(tmpdir(), "nn-code-audit-compiler-"));
  try {
    if (route.overlay) {
      // Restrict Clang's source filesystem separately from the lexical slice checks.
      await writeFile(join(temporary, route.overlay), JSON.stringify({ version: 0, fallthrough: false, roots: [] }));
    }
    const ast = await compilerAst(route.command, route.args, source, temporary);
    route.observe(ast, new Set(names), observation);
    const byPosition = (a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
    observation.result.calls.sort(byPosition);
    observation.result.gaps.sort(byPosition);
  } catch (error) {
    observation.gap(route.compilerGap, undefined, error.message);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return observation.result;
}

function countDeclarations(declarations, nameFor) {
  const counts = new Map();
  for (const declaration of declarations) {
    const name = nameFor(declaration);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

function cppDirectReference(call) {
  let node = call.inner?.[0];
  while (node?.kind === "ParenExpr" ||
    (node?.kind === "ImplicitCastExpr" && node.castKind === "FunctionToPointerDecay")) {
    node = node.inner?.[0];
  }
  return node?.kind === "DeclRefExpr" && node.referencedDecl?.kind === "FunctionDecl" ? node : undefined;
}

function observeCppAst(ast, names, { result, position, gap }) {
  if (ast.kind !== "TranslationUnitDecl" || !Array.isArray(ast.inner)) {
    gap("CPP_AST_FORMAT_UNASSESSED");
    return;
  }
  const topLevel = ast.inner.filter(node => !node.isImplicit &&
    Number.isInteger(node.loc?.offset ?? node.range?.begin?.offset));
  const functions = topLevel.filter(node => node.kind === "FunctionDecl" && node.name);
  const counts = countDeclarations(functions, node => node.name);
  const definitions = functions.filter(node => node.inner?.some(child => child.kind === "CompoundStmt"));
  const byId = new Map(definitions.filter(node => counts.get(node.name) === 1).map(node => [node.id, node]));
  for (const node of definitions) {
    const at = position(node.loc.offset);
    if (at && counts.get(node.name) === 1) result.declarations.push({ symbol: node.name, ...at });
  }

  const direct = new Set();
  const outsideCallShape = new Set(["CXXMemberCallExpr", "CXXOperatorCallExpr", "CXXConstructExpr",
    "CXXNewExpr", "CXXDeleteExpr", "GCCAsmStmt", "MSAsmStmt", "UserDefinedLiteral"]);
  const nodes = topLevel.map(node => ({ node, caller: undefined, top: true }));
  while (nodes.length > 0) {
    const { node, caller, top } = nodes.pop();
    const offset = node.range?.begin?.offset ?? node.loc?.offset;
    if (top && !["FunctionDecl", "VarDecl"].includes(node.kind)) {
      gap("CPP_TOP_LEVEL_DECLARATION_UNASSESSED", offset, node.kind);
    }
    if (node.kind === "CallExpr") {
      const reference = cppDirectReference(node);
      const callee = byId.get(reference?.referencedDecl.id);
      if (!callee || node.range?.begin?.offset === undefined) {
        gap("CPP_CALL_BINDING_UNASSESSED", offset);
      } else {
        direct.add(reference);
        const at = position(reference.range?.begin?.offset);
        if (names.has(callee.name)) {
          if (caller && at) result.calls.push({ caller, callee: callee.name, ...at });
          else gap("CPP_PROTECTED_CALLER_UNASSESSED", offset, callee.name);
        }
      }
    } else if (outsideCallShape.has(node.kind)) {
      gap("CPP_CALL_SHAPE_UNASSESSED", offset, node.kind);
    } else if (node.kind === "DeclRefExpr" && node.referencedDecl?.kind === "FunctionDecl" &&
      names.has(node.referencedDecl.name) && !direct.has(node)) {
      gap("CPP_PROTECTED_REFERENCE_ESCAPE", offset, node.referencedDecl.name);
    }
    for (const child of node.inner ?? []) {
      const closedFunctionBody = top && node.kind === "FunctionDecl" && child.kind === "CompoundStmt";
      const separateScope = node.kind === "LambdaExpr" || (node.kind.endsWith("Decl") && node.kind !== "VarDecl");
      const owner = closedFunctionBody ? byId.get(node.id)?.name : separateScope ? undefined : caller;
      nodes.push({ node: child, caller: owner, top: false });
    }
  }
}

const swiftName = node => node.name?.base_name?.name;

function observeSwiftAst(ast, names, { result, position, gap }) {
  if (ast._kind !== "source_file" || !Array.isArray(ast.items)) {
    gap("SWIFT_AST_FORMAT_UNASSESSED");
    return;
  }
  const functions = ast.items.filter(node => node._kind === "func_decl" && swiftName(node));
  const counts = countDeclarations(functions, swiftName);
  const byUsr = new Map(functions.filter(node => node.usr && node.body &&
    counts.get(swiftName(node)) === 1).map(node => [node.usr, node]));
  for (const node of byUsr.values()) {
    const at = position(node.range?.start);
    if (at) result.declarations.push({ symbol: swiftName(node), ...at });
  }

  const direct = new Set();
  const nodes = ast.items.map(node => ({ node, caller: undefined, top: true }));
  while (nodes.length > 0) {
    const { node, caller, top } = nodes.pop();
    const kind = node._kind ?? "";
    const offset = node.range?.start;
    if (top && !node.implicit && !["func_decl", "var_decl", "pattern_binding_decl"].includes(kind)) {
      gap("SWIFT_TOP_LEVEL_DECLARATION_UNASSESSED", offset, kind);
    }
    if (kind === "call_expr") {
      const reference = node.fn;
      const callee = byUsr.get(reference?.decl?.decl_usr);
      if (reference?._kind !== "declref_expr" || !callee) {
        gap("SWIFT_CALL_BINDING_UNASSESSED", offset);
      } else {
        direct.add(reference);
        const symbol = swiftName(callee);
        const at = position(reference.range?.start);
        if (names.has(symbol)) {
          if (caller && at) result.calls.push({ caller, callee: symbol, ...at });
          else gap("SWIFT_PROTECTED_CALLER_UNASSESSED", offset, symbol);
        }
      }
    } else if (kind.endsWith("call_expr")) {
      gap("SWIFT_CALL_SHAPE_UNASSESSED", offset, kind);
    } else if (kind === "declref_expr" && names.has(node.decl?.base_name) && !direct.has(node)) {
      gap("SWIFT_PROTECTED_REFERENCE_ESCAPE", offset, node.decl.base_name);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "original_init" && node.processed_init) continue;
      const closedFunctionBody = top && kind === "func_decl" && key === "body";
      const separateScope = (kind.endsWith("_decl") && kind !== "pattern_binding_decl") ||
        kind === "closure_expr" || kind === "autoclosure_expr";
      const owner = closedFunctionBody
        ? (byUsr.has(node.usr) ? swiftName(node) : undefined)
        : separateScope ? undefined : caller;
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child === "object") nodes.push({ node: child, caller: owner, top: false });
      }
    }
  }
}

function clangRoute(command, language, standard, extraArgs = []) {
  const overlay = "isolated-sources.json";
  return {
    command,
    overlay,
    args: ["-fsyntax-only", "-std=" + standard, "-fno-modules", "-nostdinc", ...extraArgs,
      "-ivfsoverlay", overlay, "-Xclang", "-ast-dump=json", "-x", language, "-"],
    outsideSlice: /#|%:|\?\?[=/]|\\|\b(?:_Pragma|__pragma)\b/u,
    sliceGap: "CPP_PREPROCESSOR_UNASSESSED",
    compilerGap: "CPP_COMPILER_AST_UNAVAILABLE",
    observe: observeCppAst,
  };
}

const routes = {
  c: clangRoute("clang", "c", "c17"),
  cpp: clangRoute("clang++", "c++", "c++17", ["-nostdinc++"]),
  swift: {
    command: "swiftc",
    args: ["-dump-ast", "-Xfrontend", "-dump-ast-format", "-Xfrontend", "json",
      "-parse-as-library", "-module-name", "NnCodeAudit", "-module-cache-path", ".", "-"],
    outsideSlice: /[#@]|\b(?:import|macro)\b/u,
    sliceGap: "SWIFT_MODULE_OR_MACRO_UNASSESSED",
    compilerGap: "SWIFT_COMPILER_AST_UNAVAILABLE",
    observe: observeSwiftAst,
  },
};

export const observeC = input => observeUnit(input, routes.c);
export const observeCpp = input => observeUnit(input, routes.cpp);
export const observeSwift = input => observeUnit(input, routes.swift);
