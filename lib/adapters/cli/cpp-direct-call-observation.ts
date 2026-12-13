import {
  cppAnchorByte, cppSourceSpan, isCppSourceIdentifier, observeCppBytes, type CppAstNode, type CppDeclarationInventory,
  type CppFunctionObservation, type CppSourceSpan,
} from "./cpp-retained-observation.js";

type RetainedSource = { ast: CppAstNode; bytes: Buffer; inventory: CppDeclarationInventory };
type Position = { line: number; column: number };
type CalleeObservation = {
  name: string;
  token: CppSourceSpan;
  expression: CppSourceSpan;
  caller: CppFunctionObservation;
  sameNameDefinitions: number;
  sameNamePrototypes: number;
  locallyShadowed: boolean;
};

function functionNode(ast: CppAstNode, candidate: CppFunctionObservation) {
  return ast.inner?.find(node => node.kind === "FunctionDecl" && node.loc?.offset === candidate.nameSpan.startByte);
}

function bareCallee(bytes: Buffer, call: CppAstNode) {
  let leaf = call.inner?.[0];
  while (leaf?.kind === "ImplicitCastExpr" && leaf.inner?.length === 1) leaf = leaf.inner[0];
  if (leaf?.kind !== "DeclRefExpr") return null;
  const token = cppSourceSpan(bytes, leaf.range?.begin, leaf.range?.end);
  const expression = cppSourceSpan(bytes, call.range?.begin, call.range?.end);
  if (!token || !expression) return null;
  const name = bytes.toString("utf8", token.startByte, token.endByte);
  return isCppSourceIdentifier(name) ? { name, token, expression, leaf } : null;
}

export function observeCppDirectCall({ ast, bytes, inventory }: RetainedSource, position: Position,
  witnessScope: "translation-unit" | "site" = "translation-unit") {
  const globals = inventory.candidates.filter(candidate => candidate.owner.length === 0);
  const definitions = globals.filter(candidate => candidate.hasBody === true);
  const offset = cppAnchorByte(bytes, position);
  const unbound = (reason: string) => ({ candidates: definitions, callee: null, reason, verify: null });
  if (offset === null) return unbound("CPP_CALL_ANCHOR_UNOBSERVED");
  const caller = definitions.find(candidate =>
    candidate.declarationSpan.startByte <= offset && offset < candidate.declarationSpan.endByte);
  if (!caller) return unbound("CPP_CALLER_OUTSIDE_SLICE");

  const span = (node: CppAstNode) => cppSourceSpan(bytes, node.range?.begin, node.range?.end);
  const contains = (location: CppSourceSpan | null) =>
    location !== null && location.startByte <= offset && offset < location.endByte;
  const callerNode = functionNode(ast, caller);
  const body = callerNode?.inner?.find(node => node.kind === "CompoundStmt");
  if (!callerNode || !body || !contains(span(body))) return unbound("CPP_CALLER_OUTSIDE_SLICE");

  const matches: { name: string; token: CppSourceSpan; expression: CppSourceSpan; leaf: CppAstNode; scopes: CppAstNode[] }[] = [];
  function find(node: CppAstNode, scopes: CppAstNode[]) {
    if (node.kind === "LambdaExpr" || node.kind === "CXXRecordDecl" || !contains(span(node))) return;
    const currentScopes = ["CompoundStmt", "IfStmt", "SwitchStmt", "WhileStmt", "ForStmt", "CXXForRangeStmt", "CXXCatchStmt"].includes(node.kind ?? "")
      ? [...scopes, node] : scopes;
    const callee = node.kind === "CallExpr" ? bareCallee(bytes, node) : null;
    if (callee && contains(callee.token)) matches.push({ ...callee, scopes: currentScopes });
    for (const child of node.inner ?? []) find(child, currentScopes);
  }
  find(body, []);
  if (matches.length !== 1) return unbound(matches.length ? "CPP_CALL_ANCHOR_AMBIGUOUS" : "CPP_ANCHOR_NOT_BARE_CALLEE");
  const { name, token, expression, leaf, scopes } = matches[0]!;
  const sameNameDefinitions = definitions.filter(candidate => candidate.name === name).length;
  const sameNamePrototypes = globals.filter(candidate => candidate.name === name && candidate.hasBody === false).length;
  function declarationStatements(scope: CppAstNode) {
    const statements = scope.inner ?? [];
    switch (scope.kind) {
      case "CompoundStmt": return statements;
      case "IfStmt":
      case "SwitchStmt":
      case "WhileStmt": return statements.slice(0, Number(scope.hasInit === true) + Number(scope.hasVar === true));
      case "ForStmt": return statements.slice(0, 2);
      case "CXXCatchStmt": return statements.slice(0, 1);
      case "CXXForRangeStmt": {
        const body = statements.at(-1);
        return body && contains(span(body)) ? [...statements.slice(0, 1), ...statements.slice(-2, -1)] : statements.slice(0, 1);
      }
      default: return [];
    }
  }
  const sameNameObject = (declaration: CppAstNode) => declaration.kind === "VarDecl" && declaration.name === name
    && (declaration.loc?.offset ?? Infinity) < token.startByte;
  const locallyShadowed = (callerNode.inner ?? []).some(node => node.kind === "ParmVarDecl" && node.name === name)
    || scopes.some(scope => declarationStatements(scope).some(statement => sameNameObject(statement)
      || (statement.kind === "DeclStmt" && (statement.inner ?? []).some(sameNameObject))));
  const callee: CalleeObservation = { name, token, expression, caller, sameNameDefinitions, sameNamePrototypes, locallyShadowed };
  const reason = locallyShadowed ? "CPP_CALL_INDIRECT_OR_UNVERIFIED"
    : sameNameDefinitions > 1 ? "CPP_CALL_OVERLOAD_UNRESOLVED"
    : sameNameDefinitions === 0 ? "CPP_CALL_DEFINITION_UNOBSERVED"
    : sameNamePrototypes > 0 || globals.filter(item => item.name === caller.name).length !== 1 ? "CPP_CALL_REDECLARATION_UNRESOLVED"
    : witnessScope === "translation-unit" && !inventory.closed ? inventory.boundaries[0] ?? "CPP_CALL_SCOPE_UNVERIFIED" : null;
  return {
    candidates: definitions,
    callee,
    reason,
    verify(candidate: CppFunctionObservation): string | null {
      if (reason !== null) return reason;
      if (leaf.referencedDecl?.kind !== "FunctionDecl") return "CPP_CALL_INDIRECT_OR_UNVERIFIED";
      const selected = functionNode(ast, candidate);
      return candidate.name === name && selected?.id && selected.id === leaf.referencedDecl.id
        ? null : "CPP_CALL_TARGET_PROPOSAL_UNVERIFIED";
    },
  };
}

type CppCallBatchRequest = {
  source: string;
  symbol: string;
  sites: Position[];
  anchor: { line: number | null; column: number | null; foreign: boolean };
};

function observesAddressUse(bytes: Buffer, ast: CppAstNode, position: Position) {
  const offset = cppAnchorByte(bytes, position);
  if (offset === null) return false;
  function visit(node: CppAstNode): boolean {
    if (node.kind === "UnaryOperator" && node.opcode === "&") {
      const leaf = node.inner?.[0];
      const span = leaf && cppSourceSpan(bytes, leaf.range?.begin, leaf.range?.end);
      if (leaf?.kind === "DeclRefExpr" && leaf.referencedDecl?.kind === "FunctionDecl" && span?.startByte === offset) {
        return true;
      }
    }
    return node.inner?.some(visit) ?? false;
  }
  return visit(ast);
}

export async function observeCppCallSites({ source, symbol, sites, anchor }: CppCallBatchRequest) {
  const bytes = Buffer.from(source, "utf8");
  const observed = await observeCppBytes(bytes, "direct-call");
  const compiler = observed.compiler;
  const context = observed.status === "observed" && compiler?.target && compiler.version ? {
    contract: "nnanything.nn-code.cpp.calls.v1", executable: compiler.executable, compilerVersion: compiler.version,
    arguments: compiler.arguments, target: compiler.target,
  } : null;
  const result = sites.map(site => {
    const gap = (code: string) => ({ ...site, state: "blocking_gap", kind: "cpp_call_unverified", code });
    if (observed.status !== "observed") return gap(observed.reason);
    if (!context) return gap("CPP_COMPILER_CONTEXT_UNOBSERVED");
    if (anchor.foreign) return gap("CPP_CALL_FOREIGN_ANCHOR_UNVERIFIED");
    const definitions = observed.inventory.candidates.filter(item => item.name === symbol && item.hasBody && !item.owner.length);
    const selected = anchor.line === null ? definitions : definitions.filter(item =>
      item.nameSpan.startLine === anchor.line && (anchor.column === null || item.nameSpan.startColumn === anchor.column));
    if (anchor.line !== null && selected.length !== 1) return gap("CPP_CALL_DECLARATION_ANCHOR_UNVERIFIED");
    const tokenIsDeclaration = observed.inventory.candidates.some(item => item.name === symbol
      && item.nameSpan.startLine === site.line && item.nameSpan.startColumn === site.column);
    if (tokenIsDeclaration || observesAddressUse(bytes, observed.ast, site)) {
      return { ...site, state: "verified_non_match", kind: tokenIsDeclaration ? "callee_declaration_anchor" : "non_call_reference" };
    }
    const call = observeCppDirectCall({ ...observed, bytes }, site, "site");
    if (call.reason || !call.callee || call.callee.name !== symbol || call.callee.token.startColumn !== site.column) {
      return gap(call.reason ?? "CPP_CALL_SITE_UNVERIFIED");
    }
    const candidate = selected.length === 1 ? selected[0] : undefined;
    if (!candidate || !call.verify) return gap("CPP_CALL_TARGET_UNVERIFIED");
    const error = call.verify(candidate);
    if (error) return gap(error);
    return { ...site, state: "verified_match", kind: "call_edge", caller: call.callee.caller.name,
      span: call.callee.token, callerSpan: call.callee.caller.nameSpan, declarationSpan: candidate.nameSpan };
  });
  return { context, sites: result };
}

const inspectedBodyNodes = new Set([
  "BinaryOperator", "BreakStmt", "CharacterLiteral", "CompoundAssignOperator", "CompoundStmt", "ConditionalOperator",
  "ContinueStmt", "CXXBoolLiteralExpr", "CXXNullPtrLiteralExpr",
  "DeclRefExpr", "DeclStmt", "DoStmt", "FloatingLiteral", "ForStmt", "IfStmt", "ImplicitCastExpr", "IntegerLiteral", "NullStmt",
  "ParenExpr", "ReturnStmt", "StringLiteral", "UnaryOperator", "VarDecl", "WhileStmt",
]);

const simpleTypeWords = new Set([
  "const", "volatile", "signed", "unsigned", "short", "long", "int", "char", "bool", "float", "double", "void",
  "wchar_t", "char8_t", "char16_t", "char32_t",
]);

function fullyObservedDeclarator(type: CppAstNode["type"]) {
  if (!type?.qualType) return false;
  const isSimple = (spelling: string) => {
    // Clang may omit an evaluated expression in an array or nested declarator from inner.
    const pointer = /^(.*?)\s*\(\*\s*(?:const|volatile)?\s*\)\([\w\s, &*]*\)$/u.exec(spelling);
    const words = (pointer?.[1] ?? spelling).replace(/[&*]/gu, " ").trim().split(/\s+/u);
    return words.every(word => simpleTypeWords.has(word));
  };
  return isSimple(type.qualType) && (type.desugaredQualType === undefined || isSimple(type.desugaredQualType));
}

export function cppReferenceDeclaratorBarriers({ ast, bytes }: RetainedSource, declaration: CppFunctionObservation) {
  const node = functionNode(ast, declaration);
  const children = node?.inner ?? [];
  const body = children.find(child => child.kind === "CompoundStmt");
  const signature = body ? cppSourceSpan(bytes, node?.range?.begin, body.range?.begin) : declaration.declarationSpan;
  const barriers: { kind: string; location: CppSourceSpan | null }[] = [];
  const token = declaration.nameSpan;
  const prefix = bytes.toString("utf8", declaration.declarationSpan.startByte, token.startByte);
  const signatureEnd = body?.range?.begin?.offset ?? declaration.declarationSpan.endByte;
  const parameters = children.filter(child => child.kind === "ParmVarDecl");
  let cursor = token.endByte;
  let separator: RegExp = /^\s*\(\s*$/u;
  let structureKnown = node !== undefined && /^[\w\s*&]+$/u.test(prefix);
  for (const parameter of parameters) {
    const span = cppSourceSpan(bytes, parameter.range?.begin, parameter.range?.end);
    const spelling = span ? bytes.toString("utf8", span.startByte, span.endByte) : "";
    if (!span || /[=\[\]]/u.test(spelling) || !fullyObservedDeclarator(parameter.type) || parameter.inner?.length) {
      barriers.push({ kind: "opaque_parameter", location: span });
    }
    if (!span || span.startByte < cursor || span.endByte > signatureEnd
      || !separator.test(bytes.toString("utf8", cursor, span.startByte))) structureKnown = false;
    if (span) cursor = span.endByte;
    separator = /^\s*,\s*$/u;
  }
  const suffix = bytes.toString("utf8", cursor, signatureEnd);
  const simpleEnding = parameters.length > 0 ? /^\s*\)\s*(?:noexcept\s*)?$/u : /^\s*\(\s*(?:void\s*)?\)\s*(?:noexcept\s*)?$/u;
  if (!structureKnown || !simpleEnding.test(suffix)) barriers.push({ kind: "opaque_function_declarator", location: signature });
  return barriers;
}

export function scanCppDirectCallBody({ ast, bytes }: RetainedSource, target: CppFunctionObservation,
  scope: "body" | "source-references" = "body") {
  const sites: { name: string; token: CppSourceSpan; expression: CppSourceSpan }[] = [];
  const barriers: { kind: string; location: CppSourceSpan | null }[] = [];
  const children = functionNode(ast, target)?.inner ?? [];
  const body = children.find(child => child.kind === "CompoundStmt");
  if (!body) {
    barriers.push({ kind: "body_unobserved", location: target.declarationSpan });
    return { sites, barriers };
  }
  function census(node: CppAstNode) {
    if (node.kind === "VarDecl" && !fullyObservedDeclarator(node.type)) {
      barriers.push({ kind: "opaque_declarator", location: cppSourceSpan(bytes, node.range?.begin, node.range?.end) });
    }
    if (node.kind === "CallExpr") {
      const callee = bareCallee(bytes, node);
      if (callee) {
        const { name, token, expression } = callee;
        sites.push({ name, token, expression });
      } else {
        barriers.push({ kind: "callee_not_bare", location: cppSourceSpan(bytes, node.range?.begin, node.range?.end) });
      }
    } else if (!node.kind || (!inspectedBodyNodes.has(node.kind) && !(scope === "source-references" && node.kind === "ConstantExpr"))) {
      barriers.push({ kind: node.kind ?? "unclassified", location: cppSourceSpan(bytes, node.range?.begin, node.range?.end) });
      return;
    }
    for (const child of node.inner ?? []) census(child);
  }
  census(body);
  sites.sort((left, right) => left.token.startByte - right.token.startByte);
  return { sites, barriers };
}
